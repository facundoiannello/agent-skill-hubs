#!/usr/bin/env node
// Sandbox round-trip for a fresh host: no ~/.agents at all, ~/.claude/skills holds only the cloud-managed
// `synced/` bucket, per-bot skills under ~/.orca/bots (the Contabo hosts in Phase 2). Runs sync apply ->
// validate --live -> rollback in a temp HOME and asserts the sandbox is byte-identical to BEFORE.
// Never touches the real HOME.
//
//   node tests/sandbox-fresh.mjs [--profile contabo-orca|levelpic-contabo] [--keep]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const profile = args.includes('--profile') ? args[args.indexOf('--profile') + 1] : 'contabo-orca';
const H = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ash-fresh-'));
const w = (rel, text) => { const p = path.join(H, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const skill = (name) => `---\nname: ${name}\ndescription: "${name} test skill"\n---\n\n# ${name}\n`;

// --- synthetic BEFORE state: what contabo-orca / levelpic-contabo looked like ---
w('.claude/skills/synced/bucket/docs/SKILL.md', skill('docs'));
fs.mkdirSync(path.join(H, '.claude/skills/.trash/old'), { recursive: true });
fs.mkdirSync(path.join(H, '.orca/bots/bot-a/skills'), { recursive: true });                    // empty per-bot skills dir
w('.orca/bots/bot-b/skills/daily-report/SKILL.md', skill('daily-report'));                     // per-bot skill
if (profile === 'levelpic-contabo') w('.claude/settings.json', JSON.stringify({ hooks: {}, statusLine: {} }, null, 2) + '\n');
// contabo-orca: no ~/.claude/settings.json at all

function treeHash(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d, rel) => {
    for (const n of fs.readdirSync(d).sort()) {
      if (rel === '' && n === '.agents') { walk(path.join(d, n), n); continue; }
      if (rel === '.agents' && n === '.hub-backup') continue; // the backup itself is expected to remain
      if (rel === '' && n === '.impeccable') continue; // impeccable engine runtime state written by the live launcher check, not by sync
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

const ENGINE_HOME = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ash-engine-'));
const env = { ...process.env, ASH_HOME: H, HOME: H, IMPECCABLE_HOME: ENGINE_HOME };
const node = (script, a) => execFileSync('node', [path.join(ROOT, script), ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const results = [];
const ok = (name, pass, detail = '') => { results.push({ name, pass }); console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); };

const before = treeHash(H);
if (!fs.existsSync(path.join(ROOT, 'dist', profile, 'BUILD.json'))) node('build-hubs.mjs', ['--profile', profile]);
let out = '';
try { out = node('lib/sync.mjs', ['apply', '--profile', profile]); ok('apply ran on a host without ~/.agents', true, out.split('\n')[0]); }
catch (e) { ok('apply ran on a host without ~/.agents', false, `${e.stdout || ''}${e.stderr || ''}`.slice(0, 300)); }
let live = '';
try { live = node('validate-hubs.mjs', ['--profile', profile, '--live']); } catch (e) { live = `${e.stdout || ''}${e.stderr || ''}`; }
const tier1 = live.match(/Tier 1: (\d+)\/(\d+)/);
ok('validate --live in sandbox', !!tier1 && tier1[1] === tier1[2], tier1 ? tier1[0] : live.slice(-300));
ok('hubs and rbp-* skills installed and linked', ['impeccable', 'aiforui', 'nextjs-react', 'agent-browser', 'rbp-new-repo', 'rbp-ui', 'rbp-ci', 'rbp-alerts', 'rbp-agent-surface'].every((n) => fs.existsSync(path.join(H, '.agents/skills', n, 'SKILL.md')) && fs.lstatSync(path.join(H, '.claude/skills', n)).isSymbolicLink()));
const rbpRule = fs.readFileSync(path.join(ROOT, 'templates/rbp-routing.md'), 'utf8').trim();
ok('rbp-routing synced to CLAUDE/AGENTS/GEMINI', ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/GEMINI.md'].every((rel) => fs.readFileSync(path.join(H, rel), 'utf8').includes(rbpRule)));
ok('synced, .trash and per-bot skills untouched', fs.existsSync(path.join(H, '.claude/skills/synced/bucket/docs/SKILL.md')) && fs.existsSync(path.join(H, '.claude/skills/.trash/old')) && fs.existsSync(path.join(H, '.orca/bots/bot-b/skills/daily-report/SKILL.md')) && fs.readdirSync(path.join(H, '.orca/bots/bot-a/skills')).length === 0);
ok('no Claude settings.json created', profile === 'levelpic-contabo' || !fs.existsSync(path.join(H, '.claude/settings.json')));
const backupDir = fs.readdirSync(path.join(H, '.agents/.hub-backup'))[0];
node('lib/sync.mjs', ['rollback', '--backup', backupDir]);
const after = treeHash(H);
ok('rollback restores BEFORE byte-for-byte (store dir removed again)', after === before && !fs.existsSync(path.join(H, '.agents/skills')), `${before.slice(0, 12)} vs ${after.slice(0, 12)}`);

fs.rmSync(ENGINE_HOME, { recursive: true, force: true });
if (!args.includes('--keep')) fs.rmSync(H, { recursive: true, force: true });
else console.log(`sandbox kept at ${H}`);
const passed = results.filter((r) => r.pass).length;
console.log(`\nsandbox fresh-host round-trip (${profile}): ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
