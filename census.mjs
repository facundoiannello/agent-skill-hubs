#!/usr/bin/env node
// Skill census for one host: counts across the 4 harness skill dirs, Claude
// enabled plugins, and the model-visible skill set per harness.
//
//   node census.mjs [--json] [--out reports/census-<label>.json] [--label before]
//                   [--claude-config-globs '$HOME/Library/Application Support/orca/claude-profiles/*/home']
//                   (default: that path on macOS, $HOME/.orca/claude-profiles/*/home on Linux)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HARNESS_DIRS, listSkillDir, claudeConfigDirs, enabledPluginSkills, HOME } from './lib/skills.mjs';

const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf(k); return i === -1 ? d : args[i + 1]; };
const label = opt('--label', 'now');
const out = opt('--out');
const ORCA_PROFILES = process.platform === 'darwin' ? '$HOME/Library/Application Support/orca/claude-profiles/*/home' : '$HOME/.orca/claude-profiles/*/home';
const globs = opt('--claude-config-globs', ORCA_PROFILES).split(',').filter(Boolean);

export function census(extraGlobs = globs) {
  const dirs = {};
  for (const [k, d] of Object.entries(HARNESS_DIRS)) {
    const l = listSkillDir(d);
    const e = l.entries;
    const topSkills = e.filter((x) => x.skill);
    const nestedSkills = e.flatMap((x) => (x.nested || []).map((n) => ({ ...n, via: x.name })));
    dirs[k] = {
      dir: d.replace(HOME, '~'),
      exists: l.exists,
      entries: e.length,
      realDirs: e.filter((x) => x.kind === 'dir').length,
      symlinks: e.filter((x) => x.kind === 'symlink').length,
      danglingSymlinks: e.filter((x) => x.dangling).map((x) => x.name),
      skills: topSkills.length,
      modelVisible: topSkills.filter((x) => x.skill.modelVisible).length,
      zeroToken: topSkills.filter((x) => !x.skill.modelVisible).map((x) => x.name),
      nestedContainers: Object.fromEntries(e.filter((x) => x.nested).map((x) => [x.name, x.nested.length])),
      nestedModelVisible: nestedSkills.filter((n) => n.modelVisible).length,
      invalidFrontmatter: topSkills.filter((x) => !x.skill.ok).map((x) => `${x.name}: ${x.skill.error}`),
      names: e.map((x) => x.name),
    };
  }

  const claudeConfigs = claudeConfigDirs(extraGlobs).map((cd) => {
    const p = enabledPluginSkills(cd);
    return {
      configDir: cd.replace(HOME, '~'),
      enabledPlugins: p.enabled,
      pluginSkills: p.plugins.map((x) => ({ id: x.id, version: x.version, skills: x.skills.length, modelVisible: x.skills.filter((s) => s.modelVisible).length })),
      _plugins: p.plugins,
    };
  });

  // Effective model-visible skills for Claude Code (~/.claude config): user skills dir + synced + enabled plugin skills.
  const claudeDir = listSkillDir(HARNESS_DIRS.claude);
  // Claude Code loads ~/.claude/skills/<name>/SKILL.md (one level) plus the cloud-managed synced/ buckets;
  // other nested containers (e.g. a stale superpowers clone) are not loaded.
  const names = new Set();
  const synced = new Set();
  for (const e of claudeDir.entries) {
    if (e.skill?.modelVisible) names.add(e.skill.name || e.name);
    if (e.name === 'synced') for (const n of e.nested || []) if (n.modelVisible) synced.add(`synced:${n.name}`);
  }
  for (const s of synced) names.add(s);
  const primary = claudeConfigs[0];
  for (const p of primary._plugins) for (const s of p.skills) if (s.modelVisible) names.add(s.name);
  const userSkillsOnly = claudeDir.entries.filter((e) => e.skill?.modelVisible).length;

  // Codex: ~/.agents/skills (+ nested superpowers) + ~/.codex/skills (+ .system)
  const a = dirs.agents, c = dirs.codex, g = dirs.antigravity;
  const result = {
    label,
    host: (process.env.ASH_HOST_LABEL || 'mac-dev'),
    takenAt: new Date().toISOString(),
    dirs,
    claudePlugins: claudeConfigs.map(({ _plugins, ...rest }) => rest),
    modelVisible: {
      canonicalStore_agentsSkills: a.modelVisible,
      claudeCode_userSkills: userSkillsOnly,
      claudeCode_pluginSkills: primary._plugins.reduce((n, p) => n + p.skills.filter((s) => s.modelVisible).length, 0),
      claudeCode_syncedCloudSkills_untouched: synced.size,
      claudeCode_effectiveTotal: names.size,
      codex_total: a.modelVisible + a.nestedModelVisible + c.modelVisible + c.nestedModelVisible, // ~/.agents/skills (+superpowers) + ~/.codex/skills (+.system)
      antigravity_total: a.modelVisible + a.nestedModelVisible + g.modelVisible, // ~/.agents/skills (+superpowers) + ~/.gemini/antigravity/skills
    },
  };
  return result;
}

// --probe: ask the real harnesses what they expose (authoritative, slower).
//   Codex:  `codex debug prompt-input` -> the model-visible "Available skills" catalog.
//   Claude: `claude -p` init event -> `skills` (user-invocable skills incl. built-ins; Claude does not expose
//           its model-visible list, so modelVisible above stays the frontmatter-based count).
function probe() {
  const out = {};
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ash-probe-'));
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('ORCA_AGENT_HOOK')) delete env[k];
  try {
    const raw = execFileSync('codex', ['debug', 'prompt-input', 'hi'], { cwd: tmp, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 120000, maxBuffer: 64 << 20 });
    const text = JSON.stringify(JSON.parse(raw));
    const sect = text.slice(text.indexOf('### Available skills'));
    const names = [...sect.matchAll(/\\n- ([a-z0-9:_-]+): /g)].map((m) => m[1]).filter((n) => !n.startsWith('mcp__') && n !== 'message_user');
    out.codex = { modelVisibleSkills: names.length, names };
  } catch (e) { out.codex = { error: e.message.split('\n')[0] }; }
  try {
    const raw = execFileSync('claude', ['-p', 'Reply OK', '--model', 'haiku', '--tools', '', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config'],
      { cwd: tmp, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 180000, maxBuffer: 64 << 20 });
    const init = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'system' && e.subtype === 'init');
    out.claude = { invocableSkills: init.skills.length, plugins: init.plugins.filter((p) => p.path !== 'builtin').map((p) => p.source), names: init.skills };
  } catch (e) { out.claude = { error: e.message.split('\n')[0] }; }
  fs.rmSync(tmp, { recursive: true, force: true });
  return out;
}

const res = census();
if (args.includes('--probe')) res.probe = probe();
if (out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(res, null, 2) + '\n');
}
if (args.includes('--json')) console.log(JSON.stringify(res, null, 2));
else {
  console.log(`census[${label}] ${res.takenAt}`);
  for (const [k, d] of Object.entries(res.dirs)) {
    console.log(`  ${k.padEnd(12)} ${d.dir.padEnd(32)} entries=${d.entries} realDirs=${d.realDirs} symlinks=${d.symlinks} dangling=${d.danglingSymlinks.length} skills=${d.skills} modelVisible=${d.modelVisible} nested=${JSON.stringify(d.nestedContainers)}`);
  }
  for (const c of res.claudePlugins) console.log(`  plugins ${c.configDir}: enabled=${c.enabledPlugins.length} [${c.enabledPlugins.join(', ')}]`);
  console.log('  modelVisible:', JSON.stringify(res.modelVisible));
  if (res.probe) console.log(`  probe: codex modelVisibleSkills=${res.probe.codex?.modelVisibleSkills ?? res.probe.codex?.error} | claude invocableSkills=${res.probe.claude?.invocableSkills ?? res.probe.claude?.error} plugins=${(res.probe.claude?.plugins || []).join(',')}`);
}
