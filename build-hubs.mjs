#!/usr/bin/env node
// Deterministic hub builder. Node built-ins + git only.
//
//   node build-hubs.mjs --profile mac-dev [--out dist] [--cache .cache/sources] [--offline]
//
// Output (dist/<profile>/):
//   skills/<name>/...                     global entries for ~/.agents/skills (hubs + shims)
//   repo-scoped/<hub>/...                 repo-scoped hubs (e.g. dbt -> <repo>/.agents/skills/dbt)
//   BUILD.json                            pinned SHAs + sha256 of every file + tree hash
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseSkillFile, splitFrontmatter, dumpFrontmatter } from './lib/frontmatter.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf(k); return i === -1 ? d : args[i + 1]; };
const flag = (k) => args.includes(k);

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const lock = readJson(path.join(ROOT, 'sources.lock.json'));

function die(msg) { console.error(`build-hubs: ${msg}`); process.exit(1); }
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// ---------- sources ----------
export function ensureSource(id, cacheDir, offline = false) {
  const src = lock.sources[id];
  if (!src) die(`unknown source ${id}`);
  const dir = path.join(cacheDir, id);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    if (offline) die(`source ${id} not cached and --offline given`);
    fs.mkdirSync(cacheDir, { recursive: true });
    execFileSync('git', ['clone', '--quiet', '--filter=blob:none', '--no-checkout', src.url, dir], { stdio: 'inherit' });
  }
  let have = true;
  try { git(dir, 'cat-file', '-e', `${src.sha}^{commit}`); } catch { have = false; }
  if (!have) {
    if (offline) die(`source ${id} lacks ${src.sha} and --offline given`);
    try { git(dir, 'fetch', '--quiet', '--filter=blob:none', 'origin', src.sha); }
    catch { git(dir, 'fetch', '--quiet', '--filter=blob:none', '--tags', 'origin'); }
  }
  git(dir, 'checkout', '--quiet', '--force', '--detach', src.sha);
  git(dir, 'clean', '-fdxq');
  const head = git(dir, 'rev-parse', 'HEAD');
  if (head !== src.sha) die(`source ${id}: HEAD ${head} != pinned ${src.sha}`);
  return dir;
}

// ---------- fs helpers ----------
function listFiles(dir, base = dir) {
  const out = [];
  for (const n of fs.readdirSync(dir).sort()) {
    if (n === '.git' || n === '.DS_Store') continue;
    const p = path.join(dir, n);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p));
  }
  return out;
}
function writeFile(p, content, mode) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  if (mode !== undefined) fs.chmodSync(p, mode);
}
const isText = (f) => /\.(md|mdx|txt|json|ya?ml|js|mjs|cjs|ts|tsx|jsx|sh|py|css|html|toml)$/i.test(f) || !path.extname(f);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const short = (sha) => sha.slice(0, 7);

// ---------- impeccable (native) ----------
// skill-v4.x: upstream builds SKILL.src.md per harness (provider blocks, rule markers, degraded
// references, Codex agent TOMLs) and commits each output. We take the harness-neutral `.agents`
// output at the pinned SHA and rewrite its one project-relative scripts path to the $HOME-absolute
// one, so the engine launcher runs from any cwd. Each rewrite rule must match (no silent drift).
function insertBoundary(text, cfg) {
  const { body } = splitFrontmatter(text);
  const data = parseSkillFile(text, 'impeccable/SKILL.md').data;
  data.description = cfg.description;
  const firstPara = body.indexOf('\n## ');
  const newBody = firstPara === -1 ? `${body}\n\n${cfg.boundary}` : `${body.slice(0, firstPara)}\n${cfg.boundary}${body.slice(firstPara)}`;
  return `${dumpFrontmatter(data)}\n${newBody}`; // keep upstream key order; only description changes
}

function renderImpeccablePrebuilt(cfg, srcDir, lk, out) {
  const skillDir = path.join(srcDir, lk.paths.prebuilt);
  if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) die(`impeccable: no prebuilt SKILL.md at ${lk.paths.prebuilt}`);
  const counts = Object.fromEntries(cfg.pathRewrites.map((r) => [r.from, 0]));
  for (const rel of listFiles(skillDir)) {
    const abs = path.join(skillDir, rel);
    const mode = fs.statSync(abs).mode & 0o777;
    let buf = fs.readFileSync(abs);
    if (cfg.rewriteExts.includes(path.extname(rel))) {
      let text = buf.toString('utf8');
      for (const r of cfg.pathRewrites) {
        const parts = text.split(r.from);
        counts[r.from] += parts.length - 1;
        text = parts.join(r.to);
      }
      if (rel === 'SKILL.md') text = insertBoundary(text, cfg);
      buf = Buffer.from(text);
    }
    writeFile(path.join(out, rel), buf, mode);
  }
  for (const [from, n] of Object.entries(counts)) if (!n) die(`impeccable: path rewrite ${from} matched nothing (upstream drift)`);
  return counts;
}

function renderImpeccable(profile, cacheDir, outRoot) {
  const cfg = readJson(path.join(ROOT, 'hubs/impeccable/render.json'));
  const srcDir = ensureSource(cfg.source, cacheDir, flag('--offline'));
  const lk = lock.sources[cfg.source];
  const out = path.join(outRoot, 'skills/impeccable');
  if (cfg.mode === 'prebuilt') {
    renderImpeccablePrebuilt(cfg, srcDir, lk, out);
    for (const f of cfg.copyRootFiles || []) writeFile(path.join(out, f), fs.readFileSync(path.join(srcDir, f)));
    writeFile(path.join(out, 'UPSTREAM.md'), `# impeccable (rendered by agent-skill-hubs)\n\nSource: ${lk.repo}@${lk.sha} (${lk.ref}), upstream-built \`${lk.paths.prebuilt}/\` output.\nProject-relative scripts paths rewritten to ${cfg.pathRewrites.map((r) => r.to).join(', ')} so the engine launcher runs from any cwd and every harness.\nDescription tightened and an ownership boundary added (impeccable vs aiforui); everything else is upstream.\n`);
    return { name: 'impeccable', kind: 'native', source: `${lk.repo}@${lk.sha}` };
  }
  // skill-v3.x: raw skill/ templates rendered with harness-neutral placeholders
  const skillDir = path.join(srcDir, lk.paths.skill);

  // {{command_hint}}: command-metadata.json grouped by SKILL_CATEGORIES / CATEGORY_ORDER (parsed, not executed)
  const meta = readJson(path.join(skillDir, 'scripts/command-metadata.json'));
  const catSrc = fs.readFileSync(path.join(srcDir, lk.paths.categories), 'utf8');
  const catBlock = catSrc.match(/export const SKILL_CATEGORIES = \{([\s\S]*?)\};/);
  const orderBlock = catSrc.match(/export const CATEGORY_ORDER = \[([^\]]*)\]/);
  if (!catBlock || !orderBlock) die('impeccable: could not parse SKILL_CATEGORIES/CATEGORY_ORDER');
  const cats = Object.fromEntries([...catBlock[1].matchAll(/^\s*([a-z-]+):\s*'([a-z]+)'/gm)].map((m) => [m[1], m[2]]));
  const order = [...orderBlock[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  const commands = Object.keys(meta);
  const commandHint = order.map((c) => commands.filter((n) => cats[n] === c).join('|')).filter(Boolean).join(' · ');
  const subCommands = ['adapt', 'animate', 'audit', 'bolder', 'clarify', 'colorize', 'critique', 'delight', 'distill', 'document', 'harden', 'layout', 'onboard', 'optimize', 'overdrive', 'polish', 'quieter', 'shape', 'typeset'];
  const ph = { ...cfg.placeholders, command_hint: commandHint, available_commands: subCommands.map((n) => `${cfg.placeholders.command_prefix}impeccable ${n}`).join(', ') };
  const render = (text, strict) => text.replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (m, k) => {
    if (k in ph) return ph[k];
    if (strict) die(`impeccable: unknown placeholder ${m}`);
    return m;
  });

  for (const rel of listFiles(skillDir)) {
    const abs = path.join(skillDir, rel);
    const mode = fs.statSync(abs).mode & 0o777;
    let buf = fs.readFileSync(abs);
    if (isText(rel)) {
      let text = render(buf.toString('utf8'), /\.md$/i.test(rel));
      if (rel === 'SKILL.md') text = insertBoundary(text, cfg);
      buf = Buffer.from(text);
    }
    writeFile(path.join(out, rel), buf, mode);
  }
  for (const f of cfg.copyRootFiles || []) writeFile(path.join(out, f), fs.readFileSync(path.join(srcDir, f)));
  writeFile(path.join(out, 'UPSTREAM.md'), `# impeccable (rendered by agent-skill-hubs)\n\nSource: ${lk.repo}@${lk.sha} (${lk.ref}), \`${lk.paths.skill}/\` raw templates.\nRendered with harness-neutral placeholders; scripts resolve via ${cfg.placeholders.scripts_path} from any cwd.\nDescription tightened and an ownership boundary added (impeccable vs aiforui); everything else is upstream.\n`);
  return { name: 'impeccable', kind: 'native', source: `${lk.repo}@${lk.sha}` };
}

// ---------- compiled hubs ----------
// Upstream occasionally links `./x.md` from a file whose target lives in a subfolder (e.g. REFERENCE.md -> rules/x.md).
// Rewrite a broken relative .md link only when exactly one file in the spoke has that basename.
function repairSpokeLinks(spokeDir) {
  const files = listFiles(spokeDir);
  const byBase = new Map();
  for (const f of files) byBase.set(path.basename(f), [...(byBase.get(path.basename(f)) || []), f]);
  for (const f of files.filter((x) => x.endsWith('.md') && path.basename(x) !== 'README.md')) {
    const abs = path.join(spokeDir, f);
    const text = fs.readFileSync(abs, 'utf8');
    const fixed = text.replace(/\]\(((?!https?:|mailto:|#|\/)[^)\s#]+\.md)(#[^)]*)?\)/g, (m, target, hash = '') => {
      if (fs.existsSync(path.join(path.dirname(abs), target))) return m;
      const cands = byBase.get(path.basename(target)) || [];
      if (cands.length !== 1) return m;
      return `](${path.relative(path.dirname(f), cands[0])}${hash})`;
    });
    if (fixed !== text) fs.writeFileSync(abs, fixed);
  }
}

function spokePreamble(hub, spoke, data, srcLabel) {
  const desc = (data.description || '').replace(/\s+/g, ' ').trim();
  const extras = Object.entries(data).filter(([k]) => !['name', 'description', 'metadata', 'license'].includes(k));
  const lines = [
    `<!-- ${hub} hub spoke "${spoke}" | ${srcLabel} | upstream frontmatter removed so harnesses do not register spokes as separate skills -->`,
    `**${hub} → ${spoke}.** ${desc}`,
  ];
  if (extras.length) lines.push(`Upstream skill settings: ${extras.map(([k, v]) => `\`${k}: ${Array.isArray(v) ? v.join(', ') : v}\``).join('; ')}.`);
  lines.push(`Sibling skills named in this file are spokes of the same hub at \`../<name>/SKILL.md\`, not separate skills.`, '');
  return lines.join('\n');
}

function rewriteSlashRefs(text, current, siblings, excluded) {
  const names = [...siblings, ...excluded].sort((a, b) => b.length - a.length);
  for (const n of names) {
    const esc = n.replace(/[-]/g, '\\-');
    text = text.replace(new RegExp('`/' + esc + '(?=[`\\s])', 'g'), () => {
      if (n === current) return '`' + n;
      if (excluded.includes(n)) return '`' + n + ' (not installed on this host)';
      return '`../' + n + '/SKILL.md';
    });
  }
  // `../X/SKILL.md (not installed on this host)` forms produce a stray backtick order; normalise
  text = text.replace(/`([a-z-]+) \(not installed on this host\)`/g, '`$1` (not installed on this host)');
  return text;
}

function compileHub(hubName, profile, cacheDir, outRoot, { scope = 'global' } = {}) {
  const cfg = readJson(path.join(ROOT, `hubs/${hubName}/hub.json`));
  const iosHost = !!profile.ios;
  const excluded = iosHost ? [] : (cfg.iosOnly || []);
  const out = scope === 'repo' ? path.join(outRoot, 'repo-scoped', hubName) : path.join(outRoot, 'skills', hubName);
  const usedSources = new Set();

  // Resolve spoke -> source dir
  const spokes = {};
  if (cfg.spokes) {
    for (const [name, s] of Object.entries(cfg.spokes)) {
      const dir = ensureSource(s.source, cacheDir, flag('--offline'));
      usedSources.add(s.source);
      spokes[name] = { dir: path.join(dir, s.path), source: s.source, path: s.path };
    }
  } else {
    const dir = ensureSource(cfg.source, cacheDir, flag('--offline'));
    usedSources.add(cfg.source);
    for (const root of [].concat(cfg.spokeRoot)) {
      for (const n of fs.readdirSync(path.join(dir, root)).sort()) {
        if (!fs.existsSync(path.join(dir, root, n, 'SKILL.md'))) continue;
        if (spokes[n]) die(`${hubName}: duplicate spoke name ${n}`);
        spokes[n] = { dir: path.join(dir, root, n), source: cfg.source, path: `${root}/${n}` };
      }
    }
  }
  for (const e of excluded) delete spokes[e];
  const names = Object.keys(spokes).sort();
  const routed = cfg.routes.map((r) => r[0]).filter((n) => !excluded.includes(n));
  const missing = names.filter((n) => !routed.includes(n));
  const unknown = routed.filter((n) => !names.includes(n));
  if (missing.length || unknown.length) die(`${hubName}: routes/spokes mismatch missing=${missing} unknown=${unknown}`);

  const guardReason = profile.browserGuardrailReason || '';
  const patchesApplied = [];
  for (const name of names) {
    const s = spokes[name];
    const lk = lock.sources[s.source];
    const srcLabel = `${lk.repo}@${short(lk.sha)} ${s.path}`;
    for (const rel of listFiles(s.dir)) {
      const abs = path.join(s.dir, rel);
      const mode = fs.statSync(abs).mode & 0o777;
      let buf = fs.readFileSync(abs);
      if (/\.md$/i.test(rel)) {
        let text = buf.toString('utf8');
        if (rel === 'SKILL.md') {
          const { data, body } = parseSkillFile(text, `${hubName}/${name}/SKILL.md`);
          let b = body.replace(/^\n+/, '');
          if (cfg.spokeGuardrails?.[name]) b = `${cfg.spokeGuardrails[name].replace('<!--ash:guardrail-reason-->', guardReason)}\n${b}`;
          text = `${spokePreamble(hubName, name, data, srcLabel)}\n${b}`;
        }
        if (cfg.slashRewrite) text = rewriteSlashRefs(text, name, names, cfg.iosOnly ? excluded : []);
        if (cfg.skillBaseDirRewrite && text.includes('<SKILL_BASE_DIR>')) {
          const base = (scope === 'repo' ? cfg.skillBaseDir : cfg.globalSkillBaseDir).replace('<spoke>', name);
          text = text.replace(/\*\*Important:\*\* Replace `<SKILL_BASE_DIR>`[^\n]*\n/g, `**Note (agent-skill-hubs):** script paths here are pre-resolved for the ${scope === 'repo' ? 'repo-scoped' : 'global'} ${hubName} hub.\n`);
          text = text.replace(/\*\*Replace `<SKILL_BASE_DIR>` with this skill's actual base directory\*\*[^\n]*/g, `**Script paths here are pre-resolved for the ${hubName} hub.**`);
          text = text.split('<SKILL_BASE_DIR>').join(base);
        }
        for (const p of cfg.patches || []) {
          if (p.spoke !== name || p.file !== rel) continue;
          const count = text.split(p.find).length - 1;
          if (count !== 1) die(`${hubName}: patch for ${name}/${rel} matched ${count}x (upstream drift?)`);
          text = text.replace(p.find, p.replace);
          patchesApplied.push(`${name}/${rel}`);
        }
        buf = Buffer.from(text);
      }
      writeFile(path.join(out, 'spokes', name, rel), buf, mode);
    }
    repairSpokeLinks(path.join(out, 'spokes', name));
  }
  for (const p of cfg.patches || []) {
    if (!excluded.includes(p.spoke) && !patchesApplied.includes(`${p.spoke}/${p.file}`)) die(`${hubName}: patch ${p.spoke}/${p.file} not applied`);
  }

  // Top-level SKILL.md
  const pin = [...usedSources].map((id) => `${lock.sources[id].repo}@${short(lock.sources[id].sha)}`).join(', ');
  const rows = cfg.routes.filter((r) => !excluded.includes(r[0])).map(([name, intent, files]) => {
    const spokeFiles = files || ['SKILL.md', ...fs.readdirSync(path.join(out, 'spokes', name)).filter((f) => /\.md$/i.test(f) && f !== 'SKILL.md' && !/^(README|AGENTS|REFERENCE)\.md$/i.test(f)).sort()];
    return `| ${intent} | ${spokeFiles.map((f) => `\`spokes/${name}/${f}\``).join(' + ')} |`;
  });
  const sections = (cfg.sections || []).map((s) => s === '<!--ash:guardrail-->' ? cfg.guardrail.replace('<!--ash:guardrail-reason-->', guardReason).trim() : s);
  const fm = { name: cfg.name, description: cfg.description };
  const skill = [
    dumpFrontmatter(fm),
    '',
    `# ${cfg.title}`,
    '',
    cfg.intro.replace('<!--ash:pin-->', pin),
    '',
    '| Task intent | Read in one turn |',
    '|---|---|',
    ...rows,
    '',
    ...sections.flatMap((s) => [s, '']),
  ].join('\n');
  const lineCount = skill.split('\n').length;
  if (lineCount >= 80) die(`${hubName}: top-level SKILL.md is ${lineCount} lines (must be < 80)`);
  writeFile(path.join(out, 'SKILL.md'), skill);

  // provenance + licenses
  const up = [`# ${hubName} (compiled by agent-skill-hubs)`, '', `Profile: ${profile.name}. Spokes: ${names.length}.${excluded.length ? ` Omitted on this host: ${excluded.join(', ')}.` : ''}`, ''];
  for (const id of usedSources) {
    const lk = lock.sources[id];
    up.push(`- ${lk.repo}@${lk.sha} (${lk.ref}), license: ${lk.license}`);
    const lic = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].map((f) => path.join(cacheDir, id, f)).find((f) => fs.existsSync(f));
    if (lic) writeFile(path.join(out, 'licenses', `${id}-LICENSE`), fs.readFileSync(lic));
  }
  up.push('', 'Spokes:', ...names.map((n) => `- spokes/${n}/ <- ${spokes[n].path}`), '');
  writeFile(path.join(out, 'UPSTREAM.md'), up.join('\n'));
  return { name: hubName, kind: 'compiled', scope, spokes: names, omitted: excluded, sources: [...usedSources].map((id) => `${lock.sources[id].repo}@${lock.sources[id].sha}`) };
}

// ---------- shims ----------
function buildShims(profile, outRoot) {
  const cfg = readJson(path.join(ROOT, 'hubs/shims.json'));
  const res = [];
  for (const name of profile.shims || []) {
    if (cfg.forbidden.includes(name)) die(`shim ${name} is forbidden`);
    const s = cfg.shims[name];
    if (!s) die(`unknown shim ${name}`);
    if (!(profile.hubs || []).includes(s.hub)) die(`shim ${name} needs hub ${s.hub} in profile`);
    const spokePath = `~/.agents/skills/${s.hub}/spokes/${s.spoke}/SKILL.md`;
    const fm = dumpFrontmatter({
      name,
      description: `Slash shim: open the ${s.hub} hub's ${s.spoke} spoke to ${s.summary}.`,
      'argument-hint': s.argumentHint,
      'disable-model-invocation': true,
    });
    const body = [
      '',
      `Read \`${spokePath}\` (relative to this file: \`../${s.hub}/spokes/${s.spoke}/SKILL.md\`) and every companion file it points to, then follow it for: $ARGUMENTS`,
      '',
      `This shim holds no instructions of its own. The spoke lives in the \`${s.hub}\` hub (see \`../${s.hub}/SKILL.md\`).`,
      '',
    ].join('\n');
    const out = path.join(outRoot, 'skills', name);
    writeFile(path.join(out, 'SKILL.md'), fm + '\n' + body);
    writeFile(path.join(out, 'agents/openai.yaml'), `interface:\n  display_name: "${name}"\n  short_description: "Slash shim for ${s.hub}/${s.spoke}"\npolicy:\n  allow_implicit_invocation: false\n`);
    res.push({ name, kind: 'shim', target: `${s.hub}/spokes/${s.spoke}` });
  }
  return res;
}

// ---------- local managed skills (e.g. agent-browser) ----------
function renderLocalSkill(skillName, profile, outRoot) {
  const srcDir = path.join(ROOT, 'hubs', skillName);
  if (!fs.existsSync(path.join(srcDir, 'SKILL.md'))) die(`${skillName}: missing hubs/${skillName}/SKILL.md`);
  const out = path.join(outRoot, 'skills', skillName);
  const guardReason = profile.browserGuardrailReason || '';
  for (const rel of listFiles(srcDir)) {
    const abs = path.join(srcDir, rel);
    const mode = fs.statSync(abs).mode & 0o777;
    let buf = fs.readFileSync(abs);
    if (isText(rel)) {
      const text = buf.toString('utf8').replaceAll('<!--ash:guardrail-reason-->', guardReason);
      buf = Buffer.from(text);
    }
    writeFile(path.join(out, rel), buf, mode);
  }
  return { name: skillName, kind: 'local', source: `hubs/${skillName}` };
}

// ---------- upstream flat skill packs (e.g. repo-best-practices) ----------
function renderSkillPack(packName, profile, cacheDir, outRoot) {
  const cfg = readJson(path.join(ROOT, `hubs/${packName}/pack.json`));
  const srcDir = ensureSource(cfg.source, cacheDir, flag('--offline'));
  const lk = lock.sources[cfg.source];
  const entries = [];
  for (const skillName of cfg.skills || []) {
    const relSkillPath = lk.paths?.skills?.[skillName] || `skills/${skillName}`;
    const skillSrc = path.join(srcDir, relSkillPath);
    const skillMdPath = path.join(skillSrc, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) die(`${packName}: missing ${relSkillPath}/SKILL.md`);
    const out = path.join(outRoot, 'skills', skillName);
    for (const rel of listFiles(skillSrc)) {
      const abs = path.join(skillSrc, rel);
      const mode = fs.statSync(abs).mode & 0o777;
      writeFile(path.join(out, rel), fs.readFileSync(abs), mode);
    }
    const bundledStandards = [];
    if (cfg.bundleReferencedStandards) {
      const skillText = fs.readFileSync(skillMdPath, 'utf8');
      const stdRoot = path.join(srcDir, lk.paths?.standards || 'standards');
      const refs = [...new Set([...skillText.matchAll(/`(standards\/[A-Za-z0-9_.-]+\.md)`/g)].map((m) => m[1]))].sort();
      for (const ref of refs) {
        const base = ref.slice('standards/'.length);
        const abs = path.join(stdRoot, base);
        if (!fs.existsSync(abs)) die(`${packName}/${skillName}: referenced ${ref} missing in upstream`);
        writeFile(path.join(out, ref), fs.readFileSync(abs));
        bundledStandards.push(ref);
      }
    }
    for (const f of cfg.copyRootFiles || []) {
      const abs = path.join(srcDir, f);
      if (fs.existsSync(abs)) writeFile(path.join(out, f), fs.readFileSync(abs));
    }
    const up = [
      `# ${skillName} (packaged by agent-skill-hubs)`,
      '',
      `Source: ${lk.repo}@${lk.sha} (${lk.ref}), \`${relSkillPath}/\`, license: ${lk.license}.`,
      ...(bundledStandards.length ? ['', 'Bundled standards:', ...bundledStandards.map((s) => `- \`${s}\``)] : []),
      '',
    ].join('\n');
    writeFile(path.join(out, 'UPSTREAM.md'), up);
    entries.push({ name: skillName, kind: 'skill', pack: packName, source: `${lk.repo}@${lk.sha}`, ...(bundledStandards.length ? { standards: bundledStandards } : {}) });
  }
  return entries;
}

// ---------- main ----------
export function build(profileName, { outDir = path.join(ROOT, 'dist'), cacheDir = path.join(ROOT, '.cache/sources') } = {}) {
  const profile = readJson(path.join(ROOT, `profiles/${profileName}.json`));
  const outRoot = path.join(outDir, profileName);
  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(outRoot, { recursive: true });
  const built = [];
  for (const hub of profile.hubs) {
    if ((profile.forbiddenHubs || []).includes(hub)) die(`profile ${profileName} forbids hub ${hub}`);
    if (hub === 'impeccable') built.push(renderImpeccable(profile, cacheDir, outRoot));
    else if (fs.existsSync(path.join(ROOT, `hubs/${hub}/hub.json`))) built.push(compileHub(hub, profile, cacheDir, outRoot));
    else built.push(renderLocalSkill(hub, profile, outRoot));
  }
  for (const pack of profile.skillPacks || []) {
    if ((profile.forbiddenHubs || []).includes(pack)) die(`profile ${profileName} forbids skill pack ${pack}`);
    built.push(...renderSkillPack(pack, profile, cacheDir, outRoot));
  }
  for (const hub of Object.keys(profile.repoScopedHubs || {})) {
    if ((profile.forbiddenHubs || []).includes(hub)) die(`profile ${profileName} forbids hub ${hub}`);
    built.push(compileHub(hub, profile, cacheDir, outRoot, { scope: 'repo' }));
  }
  built.push(...buildShims(profile, outRoot));

  // BUILD.json: content hashes only (no timestamps) so two builds from the same pins are byte-identical.
  const files = {};
  for (const rel of listFiles(outRoot)) files[rel] = sha256(fs.readFileSync(path.join(outRoot, rel)));
  const treeHash = sha256(Object.entries(files).map(([f, h]) => `${h}  ${f}`).join('\n'));
  const usedPins = Object.fromEntries(Object.entries(lock.sources).map(([id, s]) => [id, s.sha]));
  const manifest = { profile: profileName, pins: usedPins, entries: built, fileCount: Object.keys(files).length, treeHash, files };
  fs.writeFileSync(path.join(outRoot, 'BUILD.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const profile = opt('--profile');
  if (!profile) die('usage: node build-hubs.mjs --profile <name> [--out dist] [--cache .cache/sources] [--offline]');
  const m = build(profile, { outDir: path.resolve(opt('--out', path.join(ROOT, 'dist'))), cacheDir: path.resolve(opt('--cache', path.join(ROOT, '.cache/sources'))) });
  console.log(`built ${profile}: ${m.entries.map((e) => `${e.name}(${e.kind}${e.spokes ? `:${e.spokes.length}` : ''}${e.scope === 'repo' ? ',repo' : ''})`).join(' ')}`);
  console.log(`files=${m.fileCount} treeHash=${m.treeHash}`);
}
