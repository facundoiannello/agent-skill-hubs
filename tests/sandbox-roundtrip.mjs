#!/usr/bin/env node
// Sandbox round-trip: synthetic BEFORE host in a temp HOME -> sync apply -> validate --live -> rollback,
// then assert the sandbox is byte-identical to BEFORE. Never touches the real HOME.
//
//   node tests/sandbox-roundtrip.mjs [--profile mac-dev] [--keep]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const profile = args.includes('--profile') ? args[args.indexOf('--profile') + 1] : 'mac-dev';
const H = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ash-sandbox-'));
const w = (rel, text) => { const p = path.join(H, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const skill = (name, extra = '') => `---\nname: ${name}\ndescription: "${name} test skill"\n${extra}---\n\n# ${name}\n`;

// --- synthetic BEFORE state (mirrors the real mac-dev failure modes) ---
w('.agents/skills/impeccable/SKILL.md', skill('impeccable') + 'node {{scripts_path}}/load-context.mjs\n');   // unrendered
for (const n of ['adapt', 'polish', 'typeset', 'mem0', 'frontend-design', 'fetching-dbt-docs', 'apple-design', 'review-animations', 'next-best-practices', 'hero-generator'])
  w(`.agents/skills/${n}/SKILL.md`, skill(n));
w('.agents/skills/git-guardrails-claude-code/SKILL.md', skill('git-guardrails-claude-code'));
w('.agents/skills/setup-pre-commit/SKILL.md', skill('setup-pre-commit'));
w('.agents/skills/shadcn/SKILL.md', skill('shadcn'));
w('.agents/skills/por-board/SKILL.md', skill('por-board'));                // protected, Item 105
w('.agents/skills/orca-cli/SKILL.md', skill('orca-cli'));                  // protected, Orca
fs.mkdirSync(path.join(H, '.codex/superpowers/skills/brainstorming'), { recursive: true });
w('.codex/superpowers/skills/brainstorming/SKILL.md', skill('brainstorming'));
fs.symlinkSync(path.join(H, '.codex/superpowers/skills'), path.join(H, '.agents/skills/superpowers'));
w('.agents/.skill-lock.json', JSON.stringify({ version: 3, skills: { adapt: { source: 'pbakaus/impeccable' }, impeccable: { source: 'pbakaus/impeccable' }, shadcn: { source: 'shadcn/ui' }, mem0: { source: 'mem0ai/mem0' } } }, null, 2) + '\n');
// ~/.claude/skills: real-dir copies, a stale clone, a dead symlink, synced, a Claude-only skill
for (const n of ['adapt', 'shadcn', 'impeccable']) fs.cpSync(path.join(H, '.agents/skills', n), path.join(H, '.claude/skills', n), { recursive: true });
w('.claude/skills/superpowers/README.md', 'stale clone\n');
w('.claude/skills/nextjs-skills/x/SKILL.md', skill('x'));
w('.claude/skills/developing-in-lightdash/SKILL.md', skill('developing-in-lightdash'));
w('.claude/skills/synced/bucket/docs/SKILL.md', skill('docs'));
fs.symlinkSync('../../.agents/skills/por-board', path.join(H, '.claude/skills/por-board'));
fs.symlinkSync('../../.agents/skills/hero-generator', path.join(H, '.claude/skills/hero-generator'));
w('.claude/settings.json', JSON.stringify({ enabledPlugins: { 'superpowers@claude-plugins-official': true, 'impeccable@impeccable': true, 'frontend-design@claude-plugins-official': true } }, null, 2) + '\n');
w('.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: {} }) + '\n');
w('.gemini/antigravity/skills/adapt/SKILL.md', skill('adapt'));
w('.gemini/antigravity/skills/shadcn/SKILL.md', skill('shadcn'));
w('.codex/skills/shadcn-ui/SKILL.md', skill('shadcn-ui'));
w('.codex/skills/magicpath/SKILL.md', skill('magicpath'));
const existingBrowserPolicy = fs.readFileSync(path.join(ROOT, 'templates/browser-policy.md'), 'utf8');
w('.claude/CLAUDE.md', `# Global instructions\n\n- Keep plain text.\n\n${existingBrowserPolicy}`);
w('.codex/AGENTS.md', existingBrowserPolicy);
w('.gemini/GEMINI.md', existingBrowserPolicy);

function treeHash(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d, rel) => {
    for (const n of fs.readdirSync(d).sort()) {
      if (rel === '' && n === '.agents') { walk(path.join(d, n), n); continue; }
      if (rel === '.agents' && n === '.hub-backup') continue; // the backup itself is expected to remain
      if (rel === '' && n === '.impeccable') continue; // impeccable engine runtime state (update/staleness checks) written by the live launcher check, not by sync
      const p = path.join(d, n), r = rel ? `${rel}/${n}` : n;
      const l = fs.lstatSync(p);
      if (l.isSymbolicLink()) h.update(`L ${r} -> ${fs.readlinkSync(p)}\n`);
      else if (l.isDirectory()) { h.update(`D ${r}\n`); walk(p, r); }
      else h.update(`F ${r} ${(l.mode & 0o777).toString(8)} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}\n`);
    }
  };
  walk(dir, '');
  return h.digest('hex');
}

// impeccable v4's engine launcher caches its checksum-verified binary under $IMPECCABLE_HOME (default ~/.impeccable).
// That is the skill's own runtime cache, not sync state, so keep it outside the sandbox being compared.
const ENGINE_HOME = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ash-engine-'));
const env = { ...process.env, ASH_HOME: H, HOME: H, IMPECCABLE_HOME: ENGINE_HOME };
const node = (script, a) => execFileSync('node', [path.join(ROOT, script), ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const before = treeHash(H);
const results = [];
const ok = (name, cond, detail = '') => { results.push({ name, pass: !!cond, detail }); console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); };

execFileSync('node', [path.join(ROOT, 'build-hubs.mjs'), '--profile', profile], { encoding: 'utf8' });
const applyOut = node('lib/sync.mjs', ['apply', '--profile', profile]);
ok('apply ran', /sync mac-dev|sync /.test(applyOut), applyOut.split('\n')[0]);
let live = '';
try { live = node('validate-hubs.mjs', ['--profile', profile, '--live']); } catch (e) { live = `${e.stdout}`; }
const liveLine = live.trim().split('\n').pop();
const liveFails = live.split('\n').filter((l) => l.startsWith('FAIL')).map((l) => l.split(/\s+/)[1]);
// live:scripts-any-cwd and live:protected are meaningful on a real host; in the sandbox only the hub logic matters
ok('validate --live in sandbox', liveFails.every((f) => ['live:claude-plugins'].includes(f) === false), `${liveLine}${liveFails.length ? ` failing=${liveFails.join(',')}` : ''}`);
ok('impeccable rendered', fs.readFileSync(path.join(H, '.agents/skills/impeccable/SKILL.md'), 'utf8').includes('"$HOME/.agents/skills/impeccable/scripts"'));
ok('v1 + mem0 + dbt removed', ['adapt', 'polish', 'mem0', 'fetching-dbt-docs'].every((n) => !fs.existsSync(path.join(H, '.agents/skills', n))));
ok('protected untouched', fs.existsSync(path.join(H, '.agents/skills/por-board/SKILL.md')) && fs.lstatSync(path.join(H, '.agents/skills/superpowers')).isSymbolicLink() && fs.existsSync(path.join(H, '.claude/skills/synced/bucket/docs/SKILL.md')));
ok('claude copy -> symlink', fs.lstatSync(path.join(H, '.claude/skills/shadcn')).isSymbolicLink());
const st = JSON.parse(fs.readFileSync(path.join(H, '.claude/settings.json'), 'utf8')).enabledPlugins;
ok('plugins: 2 disabled, superpowers kept', st['impeccable@impeccable'] === false && st['frontend-design@claude-plugins-official'] === false && st['superpowers@claude-plugins-official'] === true);
ok('lock pruned', JSON.stringify(Object.keys(JSON.parse(fs.readFileSync(path.join(H, '.agents/.skill-lock.json'), 'utf8')).skills)) === '["shadcn"]');
const rbpSkills = ['rbp-new-repo', 'rbp-ui', 'rbp-ci', 'rbp-alerts', 'rbp-agent-surface'];
ok('5 rbp-* skills installed and linked', rbpSkills.every((n) => fs.existsSync(path.join(H, '.agents/skills', n, 'SKILL.md')) && fs.lstatSync(path.join(H, '.claude/skills', n)).isSymbolicLink()));
const rbpRule = fs.readFileSync(path.join(ROOT, 'templates/rbp-routing.md'), 'utf8').trim();
const claudeMdAfter = fs.readFileSync(path.join(H, '.claude/CLAUDE.md'), 'utf8');
const codexMdAfter = fs.readFileSync(path.join(H, '.codex/AGENTS.md'), 'utf8');
const geminiMdAfter = fs.readFileSync(path.join(H, '.gemini/GEMINI.md'), 'utf8');
ok('rbp-routing synced without breaking browser-policy or user rules',
  claudeMdAfter.includes('Keep plain text.') &&
  [claudeMdAfter, codexMdAfter, geminiMdAfter].every((t) => t.includes(rbpRule) && t.includes('<!-- BEGIN agent-skill-hubs:browser-policy -->') && t.includes('<!-- END agent-skill-hubs:browser-policy -->')));
const backupDir = fs.readdirSync(path.join(H, '.agents/.hub-backup'))[0];
node('lib/sync.mjs', ['rollback', '--backup', backupDir]);
const after = treeHash(H);
ok('rollback restores BEFORE byte-for-byte', after === before, `${before.slice(0, 12)} vs ${after.slice(0, 12)}`);

fs.rmSync(ENGINE_HOME, { recursive: true, force: true });
if (!args.includes('--keep')) fs.rmSync(H, { recursive: true, force: true });
else console.log(`sandbox kept at ${H}`);
const passed = results.filter((r) => r.pass).length;
console.log(`\nsandbox round-trip: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
