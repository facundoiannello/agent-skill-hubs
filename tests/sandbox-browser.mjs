#!/usr/bin/env node
// Sandbox test for lib/browser-setup.mjs across both darwin and linux profiles.
// Never touches the real HOME.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};

function runSandbox(platform) {
  const H = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), `ash-browser-${platform}-`));
  const w = (rel, text) => {
    const p = path.join(H, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };

  // Seed dead PID + recycled live PID (this test process itself, NOT agent-browser!) + orphan sock
  w('.agent-browser/dead-sess.pid', '999999\n');
  w('.agent-browser/dead-sess.sock', '');
  w('.agent-browser/recycled-sess.pid', `${process.pid}\n`);
  w('.agent-browser/recycled-sess.sock', '');
  w('.agent-browser/orphan-only.sock', '');
  w('.agent-browser/config.json', JSON.stringify({ idleTimeoutMs: 120000, engine: 'lightpanda', plugins: { vault: 'keep-me' } }, null, 2));

  const existingRbp = fs.readFileSync(path.join(ROOT, 'templates/rbp-routing.md'), 'utf8').trim();
  w('.claude/CLAUDE.md', [
    '# Global instructions',
    '',
    '- Keep plain text, no blockquotes.',
    '- For browser QA, screenshots, or DOM checks, use `agent-browser` (`open`, `screenshot`, `eval`, `close`; `AGENT_BROWSER_IDLE_TIMEOUT_MS=120000` is set globally so idle sessions auto-close after 2m). Never spawn raw `Google Chrome --headless` or `--remote-debugging-port` directly. (User, 2026-12-16.)',
    '',
    existingRbp,
    '',
  ].join('\n'));
  w('.agents/skills/agent-browser/SKILL.md', '---\nname: agent-browser\ndescription: test\n---\n');
  fs.mkdirSync(path.join(H, '.gemini/config/skills'), { recursive: true });
  w('.gemini/GEMINI.md', '');

  if (platform === 'darwin') {
    w('.zshenv', 'export DBT_LOCAL_USER=test\nexport AGENT_BROWSER_IDLE_TIMEOUT_MS="${AGENT_BROWSER_IDLE_TIMEOUT_MS:-120000}"\n');
    w('Library/LaunchAgents/com.user.agent-browser-env.plist', '<plist><dict><key>Label</key><string>com.user.agent-browser-env</string></dict></plist>\n');
    w('Library/Application Support/orca/claude-profiles/p1/home/settings.json', '{}\n');
    fs.mkdirSync(path.join(H, 'Library/Application Support/orca/codex-runtime-home/home'), { recursive: true });
    fs.mkdirSync(path.join(H, 'Library/Application Support/orca/antigravity-agy-chat/config'), { recursive: true });
    w('Library/Application Support/orca/antigravity-agy-chat/GEMINI.md', '');
  } else {
    w('.bashrc', '# Ubuntu default\n[ -z "$PS1" ] && return\nalias ll="ls -l"\n');
    w('.config/systemd/user/orca-serve.service', '[Service]\nExecStart=/bin/true\n');
    w('.orca/claude-profiles/p1/home/settings.json', '{}\n');
    fs.mkdirSync(path.join(H, '.orca/codex-runtime-home/home'), { recursive: true });
  }

  const env = { ...process.env, ASH_HOME: H, HOME: H, ASH_PLATFORM: platform, ASH_ARCH: 'x64' };
  const run = (extraArgs) => JSON.parse(execFileSync('node', [path.join(ROOT, 'lib/browser-setup.mjs'), '--skip-install', '--skip-smoke', '--json', ...extraArgs], { env, encoding: 'utf8' }));

  try {
    const r1 = run([]);
    ok(`${platform}: pruned dead + recycled pids & orphan socks safely`, r1.hygiene.removedPids === 2 && r1.hygiene.removedSocks === 3);

    const cfg = JSON.parse(fs.readFileSync(path.join(H, '.agent-browser/config.json'), 'utf8'));
    ok(`${platform}: config.json sets idleTimeout='30s', maxSessions=2, drops idleTimeoutMs & engine='lightpanda', preserves plugins`,
      cfg.idleTimeout === '30s' && cfg.maxSessions === 2 && cfg.session === 'default' && !('idleTimeoutMs' in cfg) && !('engine' in cfg) && cfg.plugins?.vault === 'keep-me');

    const claudeText = fs.readFileSync(path.join(H, '.claude/CLAUDE.md'), 'utf8');
    ok(`${platform}: CLAUDE.md preserves user rules & rbp-routing, removes legacy 120000 bullet, adds policy`,
      claudeText.includes('Keep plain text, no blockquotes.') && !claudeText.includes('120000') && claudeText.includes('--engine lightpanda') && claudeText.includes(existingRbp));

    ok(`${platform}: CODEX & GEMINI global rules populated`,
      fs.readFileSync(path.join(H, '.codex/AGENTS.md'), 'utf8').includes('--engine lightpanda') &&
      fs.readFileSync(path.join(H, '.gemini/GEMINI.md'), 'utf8').includes('--engine lightpanda'));

    if (platform === 'darwin') {
      const zshenv = fs.readFileSync(path.join(H, '.zshenv'), 'utf8');
      const plist = fs.readFileSync(path.join(H, 'Library/LaunchAgents/com.user.agent-browser-env.plist'), 'utf8');
      ok('darwin: .zshenv & LaunchAgent updated to 30000 (label preserved)',
        zshenv.includes('AGENT_BROWSER_IDLE_TIMEOUT_MS=30000') && !zshenv.includes('120000') &&
        plist.includes('com.user.agent-browser-env') && plist.includes('30000'));
      ok('darwin: Orca Claude/Codex/Antigravity profile homes wired',
        fs.readFileSync(path.join(H, 'Library/Application Support/orca/claude-profiles/p1/home/CLAUDE.md'), 'utf8').includes('@~/.claude/CLAUDE.md') &&
        fs.lstatSync(path.join(H, 'Library/Application Support/orca/codex-runtime-home/home/AGENTS.md')).isSymbolicLink() &&
        fs.lstatSync(path.join(H, 'Library/Application Support/orca/antigravity-agy-chat/GEMINI.md')).isSymbolicLink());
    } else {
      const bashrc = fs.readFileSync(path.join(H, '.bashrc'), 'utf8');
      ok('linux: .bashrc prepends env BEFORE non-interactive guard',
        bashrc.indexOf('AGENT_BROWSER_IDLE_TIMEOUT_MS=30000') < bashrc.indexOf('[ -z "$PS1" ] && return'));
      ok('linux: environment.d + orca-serve.service.d drop-in + Orca Claude profile wired',
        fs.existsSync(path.join(H, '.config/environment.d/agent-browser.conf')) &&
        fs.existsSync(path.join(H, '.config/systemd/user/orca-serve.service.d/agent-browser.conf')) &&
        fs.readFileSync(path.join(H, '.orca/claude-profiles/p1/home/CLAUDE.md'), 'utf8').includes('@~/.claude/CLAUDE.md'));
    }

    // Second run with --check must pass with zero drift
    const rCheck = run(['--check']);
    ok(`${platform}: --check confirms idempotence (zero drift)`, !rCheck.config.configUpdated && rCheck.rules.updated.length === 0 && rCheck.config.envFilesUpdated.length === 0);
  } finally {
    fs.rmSync(H, { recursive: true, force: true });
  }
}

runSandbox('darwin');
runSandbox('linux');

const passed = results.filter((r) => r.pass).length;
console.log(`\nsandbox browser-setup: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
