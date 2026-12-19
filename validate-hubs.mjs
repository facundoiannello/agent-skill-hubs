#!/usr/bin/env node
// Tier 1 validator (free, <2s). Node built-ins only.
//
//   node validate-hubs.mjs --profile mac-dev            # validate the build in dist/<profile>
//   node validate-hubs.mjs --profile mac-dev --live     # validate the installed host state too
//   [--json reports/validate.json]
//
// Exit code 0 = every check passed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseSkillFile, splitFrontmatter } from './lib/frontmatter.mjs';
import { HOME, HARNESS_DIRS, isProtected, listSkillDir, lstatSafe, statSafe, readJson, claudeConfigDirs, enabledPluginSkills } from './lib/skills.mjs';
import { loadRuleTemplate, orcaRootsForPlatform } from './lib/global-rules.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf(k); return i === -1 ? d : args[i + 1]; };
const profileName = opt('--profile', 'mac-dev');
const live = args.includes('--live');
const distRoot = path.resolve(opt('--dist', path.join(ROOT, 'dist', profileName)));
const profile = readJson(path.join(ROOT, `profiles/${profileName}.json`));
const deps = readJson(path.join(ROOT, 'profiles/_deprecations.json')).groups;
const expand = (p) => p.replace(/^\$HOME/, HOME).replace(/^~/, HOME);

const PLACEHOLDER = /\{\{[a-z][a-z0-9_]*\}\}/g;
// Documented literal template variables in upstream standards docs (not unrendered build placeholders)
const DOC_PLACEHOLDER_ALLOWLIST = new Set(['{{rollback_sha}}']);
function findUnrenderedPlaceholders(filePath, text) {
  const m = text.match(PLACEHOLDER);
  if (!m) return [];
  const inStandards = filePath.includes(`${path.sep}standards${path.sep}`);
  return [...new Set(m)].filter((tok) => !(inStandards && DOC_PLACEHOLDER_ALLOWLIST.has(tok)));
}
const checks = [];
function check(id, title, fn) {
  const t0 = Date.now();
  let problems = [], info = '';
  try { const r = fn(); problems = r.problems || []; info = r.info || ''; }
  catch (e) { problems = [`exception: ${e.message}`]; }
  checks.push({ id, title, pass: problems.length === 0, problems, info, ms: Date.now() - t0 });
}

function walk(dir, { followLinks = false } = {}) {
  const out = [];
  if (!statSafe(dir)) return out;
  for (const n of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, n);
    const l = lstatSafe(p);
    if (l.isSymbolicLink() && !followLinks) continue;
    const s = statSafe(p);
    if (!s) continue;
    if (s.isDirectory()) out.push(...walk(p, { followLinks }));
    else out.push(p);
  }
  return out;
}
const isText = (f) => /\.(md|mdx|txt|json|ya?ml|js|mjs|cjs|sh|py|css|html|toml)$/i.test(f);
const rel = (p) => p.replace(HOME, '~');

function names(groups) { return [...new Set(groups.flatMap((g) => deps[g] || []))]; }

// ---------------- build checks (dist) ----------------
function buildChecks(root, label) {
  const skillsRoot = path.join(root, 'skills');
  const build = readJson(path.join(root, 'BUILD.json'));
  const entries = build.entries;
  const hubDirs = entries.map((e) => (e.scope === 'repo' ? path.join(root, 'repo-scoped', e.name) : path.join(skillsRoot, e.name)));
  const allFiles = hubDirs.flatMap((d) => walk(d));

  check(`${label}:frontmatter`, 'Top-level SKILL.md frontmatter is valid YAML with name == dir and description <= 1024 chars', () => {
    const problems = [];
    for (const d of hubDirs) {
      const f = path.join(d, 'SKILL.md');
      try {
        const { data, hasFrontmatter } = parseSkillFile(fs.readFileSync(f, 'utf8'), f);
        if (!hasFrontmatter) problems.push(`${rel(f)}: no frontmatter`);
        if (data.name !== path.basename(d)) problems.push(`${rel(f)}: name "${data.name}" != dir "${path.basename(d)}"`);
        if (!data.description || typeof data.description !== 'string') problems.push(`${rel(f)}: missing description`);
        else if (data.description.length > 1024) problems.push(`${rel(f)}: description ${data.description.length} chars > 1024`);
      } catch (e) { problems.push(`${rel(f)}: ${e.message}`); }
    }
    return { problems, info: `${hubDirs.length} entries` };
  });

  check(`${label}:placeholders`, 'Zero unrendered {{placeholder}} tokens (regex \\{\\{[a-z][a-z0-9_]*\\}\\}, JSX-safe) and zero <SKILL_BASE_DIR>', () => {
    const problems = [];
    let scanned = 0;
    for (const f of allFiles.filter(isText)) {
      scanned++;
      const t = fs.readFileSync(f, 'utf8');
      const m = findUnrenderedPlaceholders(f, t);
      if (m.length) problems.push(`${rel(f)}: ${m.join(' ')}`);
      if (t.includes('<SKILL_BASE_DIR>')) problems.push(`${rel(f)}: <SKILL_BASE_DIR>`);
    }
    return { problems, info: `${scanned} text files scanned` };
  });

  check(`${label}:no-nested-skill-frontmatter`, 'No spoke SKILL.md carries frontmatter (Codex recursively registers nested SKILL.md files that have it)', () => {
    const problems = [];
    let n = 0;
    for (const f of allFiles.filter((f) => path.basename(f) === 'SKILL.md')) {
      const depth = path.relative(root, f).split(path.sep).length;
      const isTop = hubDirs.some((d) => path.join(d, 'SKILL.md') === f);
      if (isTop) continue;
      n++;
      if (splitFrontmatter(fs.readFileSync(f, 'utf8')).hasFrontmatter) problems.push(`${rel(f)} (depth ${depth})`);
    }
    return { problems, info: `${n} nested SKILL.md files` };
  });

  check(`${label}:router-paths`, 'Every routing-table path in hub SKILL.md resolves on disk; hub SKILL.md < 80 lines', () => {
    const problems = [];
    let n = 0;
    for (const e of entries.filter((x) => x.kind === 'compiled')) {
      const d = e.scope === 'repo' ? path.join(root, 'repo-scoped', e.name) : path.join(skillsRoot, e.name);
      const t = fs.readFileSync(path.join(d, 'SKILL.md'), 'utf8');
      const lines = t.split('\n').length;
      if (lines >= 80) problems.push(`${e.name}/SKILL.md has ${lines} lines`);
      const rows = t.split('\n').filter((l) => l.startsWith('| ') && l.includes('`spokes/'));
      if (rows.length !== e.spokes.length) problems.push(`${e.name}: ${rows.length} routing rows for ${e.spokes.length} spokes`);
      for (const m of t.matchAll(/`(spokes\/[^`]+)`/g)) {
        n++;
        if (!statSafe(path.join(d, m[1]))) problems.push(`${e.name}: ${m[1]} missing`);
      }
      for (const s of e.spokes) if (!rows.some((r) => r.includes(`spokes/${s}/SKILL.md`))) problems.push(`${e.name}: spoke ${s} not routed`);
    }
    return { problems, info: `${n} router paths` };
  });

  check(`${label}:spoke-links`, 'Relative links inside spokes resolve (../<sibling>/..., [x](file.md), backticked references/ rules/ scripts/ paths)', () => {
    const problems = [];
    let n = 0;
    for (const f of allFiles.filter((f) => f.endsWith('.md') && f.includes(`${path.sep}spokes${path.sep}`) && path.basename(f) !== 'README.md')) { // README.md = upstream contributor docs, not agent-facing
      const t = fs.readFileSync(f, 'utf8').replace(/```[\s\S]*?```/g, '');
      const dir = path.dirname(f);
      const refs = new Set();
      for (const m of t.matchAll(/`(\.\.\/[a-z0-9-]+\/[A-Za-z0-9_./-]+\.md)`/g)) refs.add(m[1]);
      for (const m of t.matchAll(/\]\(((?!https?:|mailto:|#|\/)[^)\s#]+\.md)(#[^)]*)?\)/g)) refs.add(m[1]);
      for (const m of t.matchAll(/`((?:references|rules|scripts)\/[A-Za-z0-9_.-]+\.(?:md|sh|py|mjs|js))`/g)) refs.add(m[1]);
      for (const r of refs) {
        n++;
        // spoke-relative first, then hub-relative (some upstream docs cite paths from the skill root)
        const spokeDir = f.slice(0, f.indexOf(`${path.sep}spokes${path.sep}`)) + path.sep + 'spokes' + path.sep + f.split(`${path.sep}spokes${path.sep}`)[1].split(path.sep)[0];
        if (!statSafe(path.join(dir, r)) && !statSafe(path.join(spokeDir, r))) problems.push(`${rel(f)} -> ${r}`);
      }
    }
    return { problems, info: `${n} relative refs` };
  });

  check(`${label}:script-paths`, 'Every script path the hubs tell agents to run exists (impeccable $HOME scripts, dbt repo-scoped scripts) and shell scripts are executable', () => {
    const problems = [];
    let n = 0;
    for (const f of allFiles.filter((f) => f.endsWith('.md'))) {
      const t = fs.readFileSync(f, 'utf8');
      for (const m of t.matchAll(/"\$HOME\/\.agents\/skills\/([a-z0-9-]+)\/scripts"\/([A-Za-z0-9_.-]+)/g)) {
        n++;
        const p = path.join(skillsRoot, m[1], 'scripts', m[2]);
        const s = statSafe(p);
        if (!s) problems.push(`${rel(f)} -> ${m[1]}/scripts/${m[2]} missing`);
        else if (!path.extname(p) && !(s.mode & 0o111)) problems.push(`${p} not executable`);
      }
      for (const m of t.matchAll(/"\$\(git rev-parse --show-toplevel\)\/\.agents\/skills\/([a-z0-9-]+)\/spokes\/([a-z0-9-]+)"\/(scripts\/[A-Za-z0-9_.-]+)/g)) {
        n++;
        const p = path.join(root, 'repo-scoped', m[1], 'spokes', m[2], m[3]);
        const s = statSafe(p);
        if (!s) problems.push(`${rel(f)} -> ${m[1]}/spokes/${m[2]}/${m[3]} missing`);
        else if (p.endsWith('.sh') && !(s.mode & 0o111)) problems.push(`${p} not executable`);
      }
    }
    if (n === 0) problems.push('no script references found (expected impeccable + dbt)');
    return { problems, info: `${n} script refs` };
  });

  check(`${label}:collisions`, 'Zero filename collisions: unique entry names (case-insensitive), hub roots hold only SKILL.md/UPSTREAM.md/licenses/spokes (+ native impeccable files)', () => {
    const problems = [];
    const seen = new Map();
    for (const e of entries) {
      const k = e.name.toLowerCase();
      if (seen.has(k)) problems.push(`duplicate entry ${e.name}`);
      seen.set(k, e);
    }
    for (const e of entries.filter((x) => x.kind === 'compiled')) {
      const d = e.scope === 'repo' ? path.join(root, 'repo-scoped', e.name) : path.join(skillsRoot, e.name);
      const extra = fs.readdirSync(d).filter((n) => !['SKILL.md', 'UPSTREAM.md', 'licenses', 'spokes'].includes(n));
      if (extra.length) problems.push(`${e.name}: unexpected root files ${extra.join(', ')}`);
      const spokes = fs.readdirSync(path.join(d, 'spokes'));
      const lower = new Set(spokes.map((s) => s.toLowerCase()));
      if (lower.size !== spokes.length) problems.push(`${e.name}: case-insensitive spoke collision`);
    }
    return { problems, info: `${entries.length} entries` };
  });

  check(`${label}:aiforui-contract`, 'aiforui: 21 web spokes (no write-swift/animate-expo on non-iOS), RECIPES.md/CATALOG.md preserved per spoke, slash refs rewritten, agent-browser guardrail replaces raw Playwright/Chromium launch', () => {
    const problems = [];
    const d = path.join(skillsRoot, 'aiforui');
    if (!statSafe(d)) return { problems: ['aiforui not built'] };
    const spokes = fs.readdirSync(path.join(d, 'spokes')).sort();
    if (!profile.ios) {
      if (spokes.length !== 21) problems.push(`expected 21 spokes, got ${spokes.length}`);
      for (const x of ['write-swift', 'animate-expo']) if (spokes.includes(x)) problems.push(`${x} present on non-iOS host`);
    }
    const recipes = spokes.filter((s) => statSafe(path.join(d, 'spokes', s, 'RECIPES.md')));
    const catalogs = spokes.filter((s) => statSafe(path.join(d, 'spokes', s, 'CATALOG.md')));
    if (catalogs.length !== 2) problems.push(`CATALOG.md x${catalogs.length} (expected 2)`);
    if (recipes.length !== (profile.ios ? 3 : 2)) problems.push(`RECIPES.md x${recipes.length} (expected ${profile.ios ? 3 : 2}; animate-expo's copy only ships on iOS hosts)`);
    const shims = new Set(profile.shims || []);
    for (const f of walk(path.join(d, 'spokes')).filter((f) => f.endsWith('.md'))) {
      const t = fs.readFileSync(f, 'utf8');
      for (const s of spokes) if (new RegExp('`/' + s + '[`\\s]').test(t)) problems.push(`${rel(f)}: unrewritten /${s}`);
    }
    const fls = fs.readFileSync(path.join(d, 'spokes/fix-layout-shift/SKILL.md'), 'utf8');
    if (!fls.includes('Host guardrail (agent-skill-hubs): browser')) problems.push('fix-layout-shift: guardrail block missing');
    if (/launch Google Chrome with `chromium\.launch/.test(fls)) problems.push('fix-layout-shift: raw chromium.launch instruction still present');
    if (/Playwright harness in the project: run `npm i -D playwright-core`/.test(fls)) problems.push('fix-layout-shift: npm i -D playwright-core instruction still present');
    const hub = fs.readFileSync(path.join(d, 'SKILL.md'), 'utf8');
    if (!/impeccable/.test(hub) || !/agent-browser/.test(hub)) problems.push('hub SKILL.md lacks impeccable boundary or agent-browser guardrail');
    if (shims.has('prototype')) problems.push('/prototype shim configured');
    return { problems, info: `spokes=${spokes.length} RECIPES.md=${recipes.length} CATALOG.md=${catalogs.length}` };
  });

  check(`${label}:shims`, '0-token shims: disable-model-invocation: true + agents/openai.yaml allow_implicit_invocation: false, target spoke exists, never /prototype', () => {
    const problems = [];
    for (const e of entries.filter((x) => x.kind === 'shim')) {
      const d = path.join(skillsRoot, e.name);
      const { data } = parseSkillFile(fs.readFileSync(path.join(d, 'SKILL.md'), 'utf8'));
      if (data['disable-model-invocation'] !== true) problems.push(`${e.name}: not disable-model-invocation`);
      const y = statSafe(path.join(d, 'agents/openai.yaml')) ? fs.readFileSync(path.join(d, 'agents/openai.yaml'), 'utf8') : '';
      if (!/allow_implicit_invocation:\s*false/.test(y)) problems.push(`${e.name}: openai.yaml policy missing`);
      if (!statSafe(path.join(skillsRoot, e.target, 'SKILL.md'))) problems.push(`${e.name}: target ${e.target} missing`);
      if (e.name === 'prototype') problems.push('prototype shim exists');
    }
    return { problems, info: `${entries.filter((x) => x.kind === 'shim').length} shims` };
  });

  check(`${label}:profile-scope`, 'Profile scope: dbt never global, forbidden hubs absent, impeccable rendered with $HOME scripts path', () => {
    const problems = [];
    if (statSafe(path.join(skillsRoot, 'dbt'))) problems.push('dbt built as a global entry');
    for (const h of profile.forbiddenHubs || []) if (statSafe(path.join(skillsRoot, h)) || statSafe(path.join(root, 'repo-scoped', h))) problems.push(`forbidden hub ${h} built`);
    const imp = path.join(skillsRoot, 'impeccable/SKILL.md');
    if (statSafe(imp)) {
      const t = fs.readFileSync(imp, 'utf8');
      const v4 = statSafe(path.join(skillsRoot, 'impeccable/scripts/impeccable'));
      if (v4 && !t.includes('"$HOME/.agents/skills/impeccable/scripts"/impeccable')) problems.push('impeccable: engine launcher path not $HOME-absolute');
      if (!v4 && !t.includes('node "$HOME/.agents/skills/impeccable/scripts"/load-context.mjs')) problems.push('impeccable: load-context path not $HOME-absolute');
      if (/\.claude\/skills\/impeccable\/scripts/.test(t)) problems.push('impeccable: project-relative .claude/skills path present');
      for (const f of walk(path.join(skillsRoot, 'impeccable')).filter((x) => /\.(md|toml)$/.test(x))) {
        if (/(^|[^/])\.agents\/skills\/impeccable\/scripts/m.test(fs.readFileSync(f, 'utf8').replaceAll('"$HOME/.agents/skills/impeccable/scripts"', ''))) problems.push(`${rel(f)}: project-relative .agents/skills/impeccable/scripts path`);
      }
    }
    return { problems };
  });

  check(`${label}:browser-policy`, 'agent-browser skill & templates/browser-policy.md enforce Tier 0 HTTP -> Tier 1 Lightpanda -> Tier 2 single default Chrome session + tabs + 30s timeout', () => {
    const problems = [];
    const ab = path.join(skillsRoot, 'agent-browser/SKILL.md');
    if (!statSafe(ab)) return { problems: ['agent-browser/SKILL.md not built'] };
    const t = fs.readFileSync(ab, 'utf8');
    if (t.includes('<!--ash:')) problems.push('agent-browser/SKILL.md has unrendered <!--ash:...--> marker');
    for (const req of ['--engine lightpanda', 'tab new', 'tab close', 'batch', 'AGENT_BROWSER_IDLE_TIMEOUT_MS=30000', 'idleTimeout: "30s"', '--session']) {
      if (!t.includes(req)) problems.push(`agent-browser/SKILL.md missing "${req}"`);
    }
    const tpl = path.join(ROOT, 'templates/browser-policy.md');
    if (!statSafe(tpl)) problems.push('templates/browser-policy.md missing');
    else {
      const pt = fs.readFileSync(tpl, 'utf8');
      for (const req of ['<!-- BEGIN agent-skill-hubs:browser-policy -->', '<!-- END agent-skill-hubs:browser-policy -->', '--engine lightpanda', 'tab new', 'batch', 'AGENT_BROWSER_IDLE_TIMEOUT_MS=30000']) {
        if (!pt.includes(req)) problems.push(`templates/browser-policy.md missing "${req}"`);
      }
    }
    return { problems };
  });

  if ((profile.skillPacks || []).includes('repo-best-practices')) {
    check(`${label}:repo-best-practices`, 'repo-best-practices pack: all 5 rbp-* skills built (<100 lines, bundled standards resolve) & templates/rbp-routing.md concise and complete', () => {
      const problems = [];
      const expected = ['rbp-new-repo', 'rbp-ui', 'rbp-ci', 'rbp-alerts', 'rbp-agent-surface'];
      let stdRefs = 0;
      for (const name of expected) {
        const sm = path.join(skillsRoot, name, 'SKILL.md');
        if (!statSafe(sm)) { problems.push(`${name}/SKILL.md not built`); continue; }
        const t = fs.readFileSync(sm, 'utf8');
        const lines = t.split('\n').length;
        if (lines >= 100) problems.push(`${name}/SKILL.md has ${lines} lines (>= 100)`);
        for (const m of t.matchAll(/`(standards\/[A-Za-z0-9_.-]+\.md)`/g)) {
          stdRefs++;
          if (!statSafe(path.join(skillsRoot, name, m[1]))) problems.push(`${name}: referenced ${m[1]} missing`);
        }
      }
      try {
        const rule = loadRuleTemplate(ROOT, 'rbp-routing');
        const lines = rule.fullBlock.split('\n').length;
        if (lines > 10) problems.push(`templates/rbp-routing.md is ${lines} lines (expected <= 10)`);
        for (const name of expected) if (!rule.innerBody.includes(`\`${name}\``)) problems.push(`templates/rbp-routing.md missing \`${name}\``);
      } catch (e) {
        problems.push(e.message);
      }
      return { problems, info: `${expected.length} skills, ${stdRefs} bundled standards refs` };
    });
  }
}

// ---------------- live host checks ----------------
function liveChecks() {
  const manifestPath = path.join(HOME, '.agents/.hub-manifest.json');
  const manifest = readJson(manifestPath);
  const build = readJson(path.join(distRoot, 'BUILD.json'));
  const store = HARNESS_DIRS.agents;

  check('live:manifest', 'Hub manifest present; every managed entry installed and byte-identical to the build (no drift)', () => {
    const problems = [];
    if (!manifest) return { problems: [`${rel(manifestPath)} missing`] };
    let n = 0;
    for (const [name, m] of Object.entries(manifest.managed || {})) {
      const d = path.join(store, name);
      if (!statSafe(d)) { problems.push(`${name} missing from store`); continue; }
      for (const [f, h] of Object.entries(build.files).filter(([f]) => f.startsWith(`skills/${name}/`))) {
        n++;
        const p = path.join(store, f.slice('skills/'.length));
        if (!statSafe(p)) { problems.push(`${rel(p)} missing`); continue; }
        const got = (await_hash(p));
        if (got !== h) problems.push(`${rel(p)} drifted`);
      }
      void m;
    }
    return { problems, info: `${Object.keys(manifest.managed || {}).length} managed entries, ${n} files verified` };
  });

  check('live:frontmatter', 'Every skill in the canonical store has valid YAML frontmatter', () => {
    const problems = [];
    const l = listSkillDir(store);
    for (const e of l.entries) if (e.skill && !e.skill.ok) problems.push(`${e.name}: ${e.skill.error}`);
    return { problems, info: `${l.entries.filter((e) => e.skill).length} skills` };
  });

  check('live:placeholders', 'Zero unrendered {{placeholder}} tokens across managed entries in the live store', () => {
    const problems = [];
    let n = 0;
    for (const name of Object.keys(manifest?.managed || {})) {
      for (const f of walk(path.join(store, name)).filter(isText)) {
        n++;
        const m = findUnrenderedPlaceholders(f, fs.readFileSync(f, 'utf8'));
        if (m.length) problems.push(`${rel(f)}: ${m.join(' ')}`);
      }
    }
    return { problems, info: `${n} files` };
  });

  check('live:stale-dirs', 'Zero stale v1 / deprecated / duplicate dirs across ~/.agents, ~/.claude, Antigravity and Codex skill dirs', () => {
    const problems = [];
    const canonRemoved = names(profile.canonical.remove);
    const managed = new Set(Object.keys(manifest?.managed || {}));
    for (const n of canonRemoved) {
      if (managed.has(n)) continue;
      if (lstatSafe(path.join(store, n)) && !isProtected(n)) problems.push(`~/.agents/skills/${n} still present`);
    }
    for (const [h, cfg] of Object.entries(profile.harnesses || {})) {
      const dir = expand(cfg.dir);
      if (!statSafe(dir)) continue;
      for (const n of names(cfg.remove)) {
        const p = path.join(dir, n);
        const l = lstatSafe(p);
        if (!l || isProtected(n) && h !== 'claude') continue;
        if (managed.has(n) && l.isSymbolicLink()) continue;
        if (h === 'claude' && n === 'superpowers' && l.isSymbolicLink()) continue;
        problems.push(`${rel(p)} still present`);
      }
    }
    // duplicates: a harness dir must not shadow a canonical skill with its own real copy
    const canonNames = new Set(fs.readdirSync(store));
    for (const h of ['antigravity', 'codex']) {
      const dir = HARNESS_DIRS[h];
      if (!statSafe(dir)) continue;
      for (const n of fs.readdirSync(dir)) if (!n.startsWith('.') && canonNames.has(n)) problems.push(`${rel(path.join(dir, n))} duplicates ~/.agents/skills/${n}`);
    }
    const claudeDir = HARNESS_DIRS.claude;
    for (const n of fs.readdirSync(claudeDir)) {
      const p = path.join(claudeDir, n);
      if (n.startsWith('.') || n === 'synced' || !canonNames.has(n)) continue;
      if (!lstatSafe(p).isSymbolicLink()) problems.push(`${rel(p)} is a real-dir copy of ~/.agents/skills/${n} (should be a symlink)`);
    }
    return { problems };
  });

  check('live:claude-symlinks', 'Every managed hub/shim is symlinked into ~/.claude/skills as ../../.agents/skills/<name>; zero dangling symlinks', () => {
    const problems = [];
    const claudeDir = HARNESS_DIRS.claude;
    for (const n of Object.keys(manifest?.managed || {})) {
      const p = path.join(claudeDir, n);
      const l = lstatSafe(p);
      if (!l || !l.isSymbolicLink()) { problems.push(`${rel(p)} not a symlink`); continue; }
      const t = fs.readlinkSync(p);
      if (t !== `../../.agents/skills/${n}`) problems.push(`${rel(p)} -> ${t}`);
      if (!statSafe(path.join(p, 'SKILL.md'))) problems.push(`${rel(p)}/SKILL.md does not resolve`);
    }
    for (const n of fs.readdirSync(claudeDir)) {
      const p = path.join(claudeDir, n);
      if (lstatSafe(p).isSymbolicLink() && !statSafe(p)) problems.push(`${rel(p)} dangling`);
    }
    return { problems };
  });

  check('live:claude-plugins', 'Zero overlapping Claude plugins: impeccable@impeccable + frontend-design@claude-plugins-official disabled, superpowers enabled, no enabled plugin skill shadows a canonical skill', () => {
    const problems = [];
    const canon = new Set(fs.readdirSync(store));
    const dirs = claudeConfigDirs(profile.claudePlugins?.configDirGlobs || []);
    for (const cd of dirs) {
      const s = readJson(path.join(cd, 'settings.json'), {});
      const ep = s.enabledPlugins || {};
      for (const id of profile.claudePlugins?.disable || []) if (ep[id] === true) problems.push(`${rel(cd)}: ${id} still enabled`);
      for (const id of profile.claudePlugins?.mustStayEnabled || []) if (ep[id] !== true) problems.push(`${rel(cd)}: ${id} NOT enabled`);
      for (const p of enabledPluginSkills(cd).plugins) {
        for (const sk of p.skills) {
          const base = sk.name.split(':')[1];
          if (canon.has(base) && base !== p.id.split('@')[0]) problems.push(`${rel(cd)}: plugin skill ${sk.name} overlaps ~/.agents/skills/${base}`);
        }
      }
    }
    return { problems, info: `${dirs.length} Claude config dirs` };
  });

  check('live:scripts-any-cwd', 'impeccable scripts run from an unrelated cwd (v4: engine launcher `impeccable context` + `--help`; v3: load-context.mjs, live.mjs --help, pin.mjs without MODULE_NOT_FOUND)', () => {
    const problems = [];
    const scripts = path.join(store, 'impeccable/scripts');
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ash-cwd-'));
    const exec = (cmd, a, timeout = 20000) => {
      try { return { code: 0, out: execFileSync(cmd, a, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout }) }; }
      catch (e) { return { code: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` }; }
    };
    if (statSafe(path.join(scripts, 'impeccable'))) {
      // first run may download the pinned, checksum-verified engine into ~/.impeccable/bin/<version>/
      const ctx = exec(path.join(scripts, 'impeccable'), ['context'], 180000);
      if (ctx.code !== 0) problems.push(`impeccable context exit ${ctx.code}: ${ctx.out.slice(0, 200)}`);
      else if (!/RESOLVED_CONTEXT|PRODUCT\.md/.test(ctx.out)) problems.push(`impeccable context printed no context directives: ${ctx.out.slice(0, 200)}`);
      const help = exec(path.join(scripts, 'impeccable'), ['--help']);
      if (help.code !== 0 || !/Usage: impeccable/.test(help.out)) problems.push(`impeccable --help exit ${help.code}: ${help.out.slice(0, 200)}`);
      fs.rmSync(tmp, { recursive: true, force: true });
      return { problems, info: `engine launcher, cwd=${tmp}` };
    }
    const run = (file, a) => exec('node', [path.join(scripts, file), ...a]);
    const lc = run('load-context.mjs', []);
    if (lc.code !== 0) problems.push(`load-context.mjs exit ${lc.code}: ${lc.out.slice(0, 200)}`);
    else { try { JSON.parse(lc.out); } catch { problems.push('load-context.mjs did not print JSON'); } }
    for (const [file, a] of [['live.mjs', ['--help']], ['pin.mjs', ['--help']]]) {
      const r = run(file, a);
      if (/MODULE_NOT_FOUND|Cannot find module|ERR_MODULE_NOT_FOUND/.test(r.out)) problems.push(`${file}: ${r.out.slice(0, 200)}`);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    return { problems, info: `cwd=${tmp}` };
  });

  check('live:protected', 'Protected entries untouched: por-board (real dir), orca-*, orchestration, superpowers/computer-use symlinks, ~/.claude/skills/synced', () => {
    const problems = [];
    const before = manifest?.protectedSnapshot || {};
    for (const [p, sig] of Object.entries(before)) {
      const abs = expand(p);
      const l = lstatSafe(abs);
      if (!l) { problems.push(`${p} disappeared`); continue; }
      const now = l.isSymbolicLink() ? `link:${fs.readlinkSync(abs)}` : l.isDirectory() ? `dir:${fs.readdirSync(abs).length}` : 'file';
      if (now.split(':')[0] !== sig.split(':')[0]) problems.push(`${p} changed type ${sig} -> ${now}`);
    }
    if (!Object.keys(before).length) problems.push('no protected snapshot in manifest');
    return { problems, info: `${Object.keys(before).length} protected paths` };
  });

  check('live:scope', 'dbt has 0 global entries; mem0 repo-scoped (0 global); forbidden hubs/skills absent', () => {
    const problems = [];
    for (const n of ['dbt', ...deps['dbt-global'], ...deps['mem0-global']]) if (lstatSafe(path.join(store, n))) problems.push(`~/.agents/skills/${n} present`);
    for (const n of profile.forbiddenSkills || []) if (lstatSafe(path.join(store, n))) problems.push(`forbidden ${n} present`);
    return { problems };
  });

  check('live:skill-lock', '~/.agents/.skill-lock.json has no entries for replaced/removed skills (npx skills update cannot resurrect them)', () => {
    const problems = [];
    const lockf = readJson(path.join(HOME, '.agents/.skill-lock.json'), { skills: {} });
    const banned = new Set([...names(profile.canonical.remove), ...Object.keys(manifest?.managed || {})]);
    for (const k of Object.keys(lockf.skills || {})) if (banned.has(k)) problems.push(`lock entry ${k}`);
    return { problems, info: `${Object.keys(lockf.skills || {}).length} lock entries` };
  });

  check('live:frontmatter-patches', 'Profile frontmatter patches applied (0-token setup utilities) to every patch target installed on this host', () => {
    const problems = [];
    const absent = [];
    for (const [n, patch] of Object.entries(profile.frontmatterPatches || {})) {
      const f = path.join(store, n, 'SKILL.md');
      if (!statSafe(f)) { absent.push(n); continue; } // nothing installed, nothing to make 0-token
      const { data } = parseSkillFile(fs.readFileSync(f, 'utf8'));
      for (const [k, v] of Object.entries(patch)) if (data[k] !== v) problems.push(`${n}: ${k}=${data[k]}`);
    }
    return { problems, info: absent.length ? `not installed: ${absent.join(', ')}` : undefined };
  });

  if ((profile.globalRules || []).length) {
    check('live:global-rules', 'Global routing rules synced to Claude, Codex and Antigravity without breaking existing browser-policy markers', () => {
      const problems = [];
      const rules = profile.globalRules.map((name) => loadRuleTemplate(ROOT, name));
      const platform = process.env.ASH_PLATFORM || profile.os || process.platform;
      const targets = [
        path.join(HOME, '.claude/CLAUDE.md'),
        path.join(HOME, '.codex/AGENTS.md'),
        path.join(HOME, '.gemini/GEMINI.md'),
      ];
      for (const orcaRoot of orcaRootsForPlatform(HOME, platform)) {
        const agyMd = path.join(orcaRoot, 'antigravity-agy-chat/GEMINI.md');
        const l = lstatSafe(agyMd);
        if (l && !l.isSymbolicLink()) targets.push(agyMd);
      }
      for (const t of targets) {
        if (!statSafe(t)) { problems.push(`${rel(t)} missing`); continue; }
        const text = fs.readFileSync(t, 'utf8');
        for (const r of rules) {
          if (!text.includes(r.fullBlock)) problems.push(`${rel(t)} missing exact ${r.name} block`);
        }
        const hasBpBegin = text.includes('<!-- BEGIN agent-skill-hubs:browser-policy -->');
        const hasBpEnd = text.includes('<!-- END agent-skill-hubs:browser-policy -->');
        if (hasBpBegin !== hasBpEnd) problems.push(`${rel(t)} has unbalanced browser-policy markers`);
      }
      return { problems, info: `${rules.length} rule(s) across ${targets.length} file(s)` };
    });
  }
}

import crypto from 'node:crypto';
function await_hash(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

// ---------------- run ----------------
const t0 = Date.now();
if (!statSafe(path.join(distRoot, 'BUILD.json'))) { console.error(`no build at ${distRoot}; run build-hubs.mjs --profile ${profileName}`); process.exit(2); }
buildChecks(distRoot, 'build');
if (live) liveChecks();
const passed = checks.filter((c) => c.pass).length;
const report = { profile: profileName, live, at: new Date().toISOString(), passed, total: checks.length, ms: Date.now() - t0, checks };
const jsonOut = opt('--json');
if (jsonOut) { fs.mkdirSync(path.dirname(jsonOut), { recursive: true }); fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2) + '\n'); }
for (const c of checks) {
  console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.id.padEnd(34)} ${c.info ? `[${c.info}] ` : ''}${c.pass ? '' : `\n      - ${c.problems.slice(0, 12).join('\n      - ')}${c.problems.length > 12 ? `\n      … ${c.problems.length - 12} more` : ''}`}`);
}
console.log(`\nTier 1: ${passed}/${checks.length} checks passed (${report.ms} ms)`);
process.exit(passed === checks.length ? 0 : 1);
