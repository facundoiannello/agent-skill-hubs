#!/usr/bin/env node
// Tier 2 eval (cheap; run only when a hub description/routing table changes or a major model ships).
//
//   node eval-routing.mjs --profile mac-dev [--model haiku] [--only routing|live] [--concurrency 2]
//                         [--out evals/results/<date>-<profile>-<model>.json]
//
// Routing (20 prompts): the model sees the host's live model-visible skill catalog (name + description, as
// Claude Code lists it: ~/.claude/skills entries without disable-model-invocation + enabled plugin skills;
// "revops-data-platform" cases add the repo-scoped dbt hub) and must name the ONE skill it would load first.
// Live 2-hop (4 checks): a real headless Claude Code session (read-only tools, hooks off) must load the hub
// (hop 1: Skill tool or Read of the hub SKILL.md) and then Read the expected spoke/reference file (hop 2).
// Uses the local `claude` CLI (subscription auth); no npm deps.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME, HARNESS_DIRS, listSkillDir, readSkill, enabledPluginSkills, statSafe } from './lib/skills.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf(k); return i === -1 ? d : args[i + 1]; };
const profileName = opt('--profile', 'mac-dev');
const model = opt('--model', 'haiku');
const only = opt('--only');
const concurrency = Number(opt('--concurrency', '2')); // 16 GB Mac: max 2 concurrent heavy workers
const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'evals/routing-prompts.json'), 'utf8'));
const dist = path.join(ROOT, 'dist', profileName);
const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');

const childEnv = { ...process.env };
for (const k of Object.keys(childEnv)) if (k.startsWith('ORCA_AGENT_HOOK')) delete childEnv[k];

function run(cmd, argv, { cwd, timeout = 240000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, argv, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
async function pool(items, n, fn) {
  const res = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); } }));
  return res;
}
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// ---------- catalog ----------
function catalog(context) {
  const entries = [];
  for (const e of listSkillDir(HARNESS_DIRS.claude).entries) {
    if (!e.skill || !e.skill.modelVisible) continue;
    const r = readSkill(path.join(e.path, 'SKILL.md'));
    entries.push({ name: r.data.name || e.name, description: oneLine(r.data.description) });
  }
  for (const p of enabledPluginSkills(claudeConfigDir).plugins) {
    if (!p.installPath) continue;
    const manifest = (() => { try { return JSON.parse(fs.readFileSync(path.join(p.installPath, '.claude-plugin/plugin.json'), 'utf8')); } catch { return {}; } })();
    for (const rel of manifest.skills ? [].concat(manifest.skills) : ['./skills']) {
      const d = path.join(p.installPath, rel);
      if (!statSafe(d)) continue;
      for (const n of fs.readdirSync(d).sort()) {
        const f = path.join(d, n, 'SKILL.md');
        if (!statSafe(f)) continue;
        const r = readSkill(f);
        if (r.data['disable-model-invocation'] === true) continue;
        entries.push({ name: `${p.id.split('@')[0]}:${r.data.name || n}`, description: oneLine(r.data.description) });
      }
    }
  }
  if (context === 'revops-data-platform') {
    const r = readSkill(path.join(dist, 'repo-scoped/dbt/SKILL.md'));
    entries.push({ name: 'dbt', description: oneLine(r.data.description) });
  }
  const seen = new Set();
  return entries.filter((e) => (seen.has(e.name) ? false : seen.add(e.name))).sort((a, b) => a.name.localeCompare(b.name));
}

const ROUTER = (cat, context) => [
  'You are the skill router inside a coding agent. The agent can load ONE skill before starting work.',
  context ? `The agent is running inside the "${context}" repository.` : 'The agent is running in a general project directory.',
  'Available skills (name: description):',
  ...cat.map((e) => `- ${e.name}: ${e.description.slice(0, 1024)}`),
  '',
  'Pick the single skill whose description best matches the user request, or "none" if no skill clearly applies.',
  'Answer with JSON only, no prose: {"skill": "<exact skill name or none>", "reason": "<at most 12 words>"}',
].join('\n');

async function routingCase(c) {
  const cat = catalog(c.context);
  const r = await run('claude', ['-p', c.prompt, '--model', model, '--tools', '', '--system-prompt', ROUTER(cat, c.context),
    '--output-format', 'json', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config'], { cwd: os.tmpdir() });
  let picked = null, reason = '', cost = 0, raw = '';
  try {
    let j = JSON.parse(r.out);
    if (Array.isArray(j)) j = j.find((e) => e.type === 'result') || {}; // CLI emits an event array in some modes
    raw = j.result || '';
    cost = j.total_cost_usd || 0;
    const m = raw.match(/\{[\s\S]*\}/);
    const o = JSON.parse(m[0]);
    picked = String(o.skill || 'none').trim();
    reason = o.reason || '';
  } catch { picked = `ERROR(${r.code})`; reason = oneLine(r.err || r.out).slice(0, 200); }
  const domain = new Set(spec.domainSkills);
  const pass = c.kind === 'dormancy' ? !domain.has(picked) && !picked.startsWith('ERROR') : picked === c.expect;
  return { id: c.id, kind: c.kind, context: c.context || null, expect: c.expect || `not in [${spec.domainSkills.join(', ')}]`, picked, pass, reason, catalogSize: cat.length, cost };
}

// ---------- live 2-hop ----------
function prepRepoContext() {
  // Simulated revops-data-platform checkout holding the repo-scoped dbt hub, as Phase 3 will ship it:
  // <repo>/.agents/skills/dbt (Codex/Antigravity) + <repo>/.claude/skills/dbt -> ../../.agents/skills/dbt (Claude Code).
  const repo = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ash-rdp-'));
  fs.cpSync(path.join(dist, 'repo-scoped/dbt'), path.join(repo, '.agents/skills/dbt'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.claude/skills'), { recursive: true });
  fs.symlinkSync('../../.agents/skills/dbt', path.join(repo, '.claude/skills/dbt'));
  fs.writeFileSync(path.join(repo, 'dbt_project.yml'), "name: revops_data_platform\nversion: '1.0'\nprofile: rdp\n");
  fs.mkdirSync(path.join(repo, 'models/staging'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'models/staging/stg_orders.sql'), "select id, customer_id, amount from {{ source('shop', 'orders') }}\n");
  return repo;
}

async function liveCase(c) {
  const cwd = c.context === 'revops-data-platform' ? prepRepoContext() : fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ash-live-'));
  if (c.context === 'revops-data-platform') { await run('git', ['init', '-q'], { cwd }); }
  const sys = 'Automated skill-routing smoke test. Do not modify files and do not run commands. Load the skill you would use for this request, follow its routing table to the specific instruction file(s) for this task and read them, then reply with exactly one line: LOADED <skill>/<relative file path>.';
  const r = await run('claude', ['-p', c.prompt, '--model', model, '--tools', 'Skill,Read,Glob,Grep', '--allowedTools', 'Skill Read Glob Grep',
    '--max-turns', '8', '--append-system-prompt', sys, '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    '--setting-sources', 'user,project', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--add-dir', path.join(HOME, '.agents/skills')], { cwd, timeout: 300000 });
  const events = r.out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const calls = [];
  for (const e of events) {
    if (e.type !== 'assistant') continue;
    for (const b of e.message?.content || []) if (b.type === 'tool_use') calls.push({ tool: b.name, input: b.input });
  }
  const hop1 = calls.find((x) => (x.tool === 'Skill' && String(x.input?.skill || x.input?.command || '').replace(/^\//, '') === c.expectSkill) ||
    (x.tool === 'Read' && String(x.input?.file_path || '').endsWith(`/${c.expectSkill}/SKILL.md`)));
  const hop2 = calls.find((x) => x.tool === 'Read' && String(x.input?.file_path || '').endsWith(`/${c.expectSkill}/${c.expectFile}`));
  const result = events.find((e) => e.type === 'result');
  fs.rmSync(cwd, { recursive: true, force: true });
  return {
    id: c.id, expect: `${c.expectSkill} -> ${c.expectFile}`, pass: !!hop1 && !!hop2, hop1: !!hop1, hop2: !!hop2,
    toolCalls: calls.map((x) => `${x.tool}(${oneLine(x.input?.skill || x.input?.file_path || x.input?.pattern || '').replace(HOME, '~')})`),
    final: oneLine(result?.result).slice(0, 160), cost: result?.total_cost_usd || 0,
  };
}

// ---------- main ----------
const t0 = Date.now();
const report = { profile: profileName, model, at: new Date().toISOString(), host: os.hostname().split('.')[0], claudeConfigDir: claudeConfigDir.replace(HOME, '~') };
if (only !== 'live') {
  report.routing = await pool(spec.cases, concurrency, routingCase);
  for (const r of report.routing) console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.id} [${r.kind}] expect=${r.expect} picked=${r.picked} (${r.reason})`);
}
if (only !== 'routing') {
  report.live = await pool(spec.live, Math.min(concurrency, 2), liveCase);
  for (const r of report.live) console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.id} [live 2-hop] ${r.expect} hop1=${r.hop1} hop2=${r.hop2} calls=${r.toolCalls.join(' > ')}`);
}
const rt = report.routing || [], lv = report.live || [];
const by = (k) => rt.filter((r) => r.kind === k);
report.summary = {
  routing: `${rt.filter((r) => r.pass).length}/${rt.length}`,
  positive: `${by('positive').filter((r) => r.pass).length}/${by('positive').length}`,
  disambiguation: `${by('disambiguation').filter((r) => r.pass).length}/${by('disambiguation').length}`,
  dormancy: `${by('dormancy').filter((r) => r.pass).length}/${by('dormancy').length}`,
  live2hop: `${lv.filter((r) => r.pass).length}/${lv.length}`,
  costUsd: Number([...rt, ...lv].reduce((n, r) => n + (r.cost || 0), 0).toFixed(4)),
  seconds: Math.round((Date.now() - t0) / 1000),
};
console.log(`\nTier 2 (${model}): routing ${report.summary.routing} (positive ${report.summary.positive}, disambiguation ${report.summary.disambiguation}, dormancy ${report.summary.dormancy}) | live 2-hop ${report.summary.live2hop} | $${report.summary.costUsd} | ${report.summary.seconds}s`);
const out = opt('--out', path.join(ROOT, 'evals/results', `${report.at.slice(0, 10)}-${profileName}-${model}.json`));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
console.log(`wrote ${path.relative(ROOT, out)}`);
const allPass = rt.every((r) => r.pass) && lv.every((r) => r.pass);
process.exit(allPass ? 0 : 1);
