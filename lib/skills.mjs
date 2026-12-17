// Shared helpers: harness paths, skill discovery, Claude plugin discovery.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseSkillFile } from './frontmatter.mjs';

export const HOME = process.env.ASH_HOME || os.homedir();

export const HARNESS_DIRS = {
  agents: path.join(HOME, '.agents/skills'),
  claude: path.join(HOME, '.claude/skills'),
  antigravity: path.join(HOME, '.gemini/antigravity/skills'),
  codex: path.join(HOME, '.codex/skills'),
};

// Never modified by sync, never counted as "stale".
export const PROTECTED_NAMES = new Set([
  'por-board', 'carl', 'rdp-consumer', // Item 105 self-updating real dirs
  'synced',                             // ~/.claude/skills/synced (cloud-managed)
  '.system',                            // ~/.codex/skills/.system (Codex built-ins)
  'superpowers',                        // ~/.agents/skills/superpowers -> ~/.codex/superpowers/skills (Codex plugin)
  'computer-use',                       // Orca alias symlink -> orca-computer-use
]);
export const isProtected = (name) => PROTECTED_NAMES.has(name) || name.startsWith('orca-') || name === 'orchestration';

export function lstatSafe(p) { try { return fs.lstatSync(p); } catch { return null; } }
export function statSafe(p) { try { return fs.statSync(p); } catch { return null; } }

export function readSkill(skillMd) {
  const text = fs.readFileSync(skillMd, 'utf8');
  try {
    const { data } = parseSkillFile(text, skillMd);
    return { ok: true, data, text };
  } catch (e) {
    return { ok: false, error: e.message, data: {}, text };
  }
}

export const isModelVisible = (data) => data['disable-model-invocation'] !== true;

// Enumerate top-level entries of a skills dir with classification.
export function listSkillDir(dir) {
  const out = { dir, exists: !!statSafe(dir), entries: [] };
  if (!out.exists) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith('.') && name !== '.system') continue;
    const p = path.join(dir, name);
    const l = lstatSafe(p);
    const s = statSafe(p);
    const e = { name, path: p, kind: l.isSymbolicLink() ? 'symlink' : l.isDirectory() ? 'dir' : 'file' };
    if (e.kind === 'symlink') { e.target = fs.readlinkSync(p); e.dangling = !s; }
    if (s && s.isDirectory()) {
      const skillMd = path.join(p, 'SKILL.md');
      if (statSafe(skillMd)) {
        const r = readSkill(skillMd);
        e.skill = { ok: r.ok, name: r.data.name ?? null, modelVisible: isModelVisible(r.data), error: r.error };
      } else {
        // container of nested skills (e.g. superpowers symlink, synced buckets, .system)
        const nested = [];
        const walk = (d, depth) => {
          if (depth > 2) return;
          for (const n of fs.readdirSync(d)) {
            const q = path.join(d, n);
            if (!statSafe(q)?.isDirectory()) continue;
            const sm = path.join(q, 'SKILL.md');
            if (statSafe(sm)) {
              const r = readSkill(sm);
              nested.push({ name: r.data.name || n, modelVisible: isModelVisible(r.data) });
            } else walk(q, depth + 1);
          }
        };
        walk(p, 1);
        e.nested = nested;
      }
    }
    out.entries.push(e);
  }
  return out;
}

export function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

// Claude config dirs on this host: ~/.claude plus Orca per-profile homes.
export function claudeConfigDirs(extraGlobs = []) {
  const dirs = [path.join(HOME, '.claude')];
  for (const g of extraGlobs) {
    const expanded = g.replace(/^\$HOME|^~/, HOME);
    const star = expanded.indexOf('*');
    if (star === -1) { if (statSafe(expanded)) dirs.push(expanded); continue; }
    const base = expanded.slice(0, expanded.lastIndexOf('/', star));
    const rest = expanded.slice(expanded.lastIndexOf('/', star) + 1);
    const [seg, ...tail] = rest.split('/');
    const re = new RegExp('^' + seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    if (!statSafe(base)) continue;
    for (const n of fs.readdirSync(base).sort()) {
      if (!re.test(n)) continue;
      const cand = path.join(base, n, ...tail);
      if (statSafe(path.join(cand, 'settings.json'))) dirs.push(cand);
    }
  }
  return dirs;
}

// Skills contributed by enabled Claude plugins (user scope).
export function enabledPluginSkills(configDir) {
  const settings = readJson(path.join(configDir, 'settings.json'), {});
  const enabled = Object.entries(settings.enabledPlugins || {}).filter(([, v]) => v === true).map(([k]) => k);
  const installed = readJson(path.join(configDir, 'plugins/installed_plugins.json'), { plugins: {} }).plugins || {};
  const result = [];
  for (const id of enabled) {
    const entries = (installed[id] || []).filter((e) => e.scope === 'user');
    const entry = entries[entries.length - 1];
    const plugin = { id, installPath: entry?.installPath || null, version: entry?.version || null, skills: [] };
    if (plugin.installPath && statSafe(plugin.installPath)) {
      const manifest = readJson(path.join(plugin.installPath, '.claude-plugin/plugin.json'), {});
      const declared = manifest.skills ? [].concat(manifest.skills) : ['./skills'];
      for (const rel of declared) {
      const sdir = path.join(plugin.installPath, rel);
      if (statSafe(sdir)) {
        for (const n of fs.readdirSync(sdir).sort()) {
          const sm = path.join(sdir, n, 'SKILL.md');
          if (!statSafe(sm)) continue;
          const r = readSkill(sm);
          plugin.skills.push({ name: `${id.split('@')[0]}:${r.data.name || n}`, modelVisible: isModelVisible(r.data) });
        }
      }
      }
    }
    result.push(plugin);
  }
  return { enabled, plugins: result };
}
