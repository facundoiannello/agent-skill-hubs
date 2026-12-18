#!/usr/bin/env node
// Idempotent fleet browser setup, hygiene & global policy sync.
// Node 18+ built-ins only; respects ASH_HOME (for isolated sandbox tests).
//
//   ./setup-browser.sh [--hygiene-only] [--check] [--skip-install] [--skip-smoke] [--verify-chrome] [--json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.ASH_HOME || os.homedir();
const PLATFORM = process.env.ASH_PLATFORM || process.platform; // 'darwin' | 'linux'
const ARCH = process.env.ASH_ARCH || process.arch;             // 'arm64' | 'x64'

const AB_MIN_VERSION = '0.45.1';
const LIGHTPANDA_TAG = '1.0.10';
const IDLE_TIMEOUT_STR = '30s';
const IDLE_TIMEOUT_MS = 30000;
const MAX_SESSIONS = 2;

const POLICY_BEGIN = '<!-- BEGIN agent-skill-hubs:browser-policy -->';
const POLICY_END = '<!-- END agent-skill-hubs:browser-policy -->';
const ENV_BEGIN = '# BEGIN agent-skill-hubs:agent-browser-env';
const ENV_END = '# END agent-skill-hubs:agent-browser-env';

const args = process.argv.slice(2);
const flag = (k) => args.includes(k);
const HYGIENE_ONLY = flag('--hygiene-only');
const CHECK_ONLY = flag('--check');
const SKIP_INSTALL = flag('--skip-install');
const SKIP_SMOKE = flag('--skip-smoke');
const VERIFY_CHROME = flag('--verify-chrome');
const JSON_OUT = flag('--json');

const tilde = (p) => p.replace(HOME, '~');
const statSafe = (p) => { try { return fs.statSync(p); } catch { return null; } };
const lstatSafe = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

const BACKUP_DIR = path.join(HOME, '.agents', '.browser-backup', stamp());
let backedUpAny = false;
function backupFile(abs) {
  if (CHECK_ONLY || !lstatSafe(abs) || lstatSafe(abs).isSymbolicLink()) return;
  const rel = path.relative(HOME, abs).replace(/^\.\.+/, 'ext');
  const dest = path.join(BACKUP_DIR, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest)) fs.copyFileSync(abs, dest);
  backedUpAny = true;
}

function execQuiet(cmd, argv, opts = {}) {
  try {
    return {
      ok: true,
      out: execFileSync(cmd, argv, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: opts.timeout || 30000,
        env: opts.env || process.env,
      }).trim(),
    };
  } catch (e) {
    return {
      ok: false,
      code: e.status ?? 1,
      out: `${e.stdout || ''}\n${e.stderr || ''}`.trim(),
    };
  }
}

function execAsync(cmd, argv, { env = process.env, input = null, timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, argv, { encoding: 'utf8', env, timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (err.code ?? 1) : 0,
        out: `${stdout || ''}${stderr ? `\n${stderr}` : ''}`.trim(),
      });
    });
    if (input !== null && child.stdin) {
      child.stdin.write(input);
      child.stdin.end();
    }
  });
}

function semverGte(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return true;
}

function parsePsEtime(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  let days = 0, rest = s;
  if (s.includes('-')) {
    const [d, r] = s.split('-', 2);
    days = parseInt(d, 10) || 0;
    rest = r;
  }
  const parts = rest.split(':').map((n) => parseInt(n, 10));
  if (parts.some(Number.isNaN)) return 0;
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

// ------------------------------------------------------------------ 1. Hygiene
function pruneStaleSessions() {
  const abDir = path.join(HOME, '.agent-browser');
  const res = {
    beforePids: 0,
    beforeSocks: 0,
    removedPids: 0,
    removedSocks: 0,
    removedConfigs: 0,
    reapedOrphanDaemons: 0,
    liveSessions: [],
  };
  if (!statSafe(abDir)) return res;

  const entries = fs.readdirSync(abDir);
  const pidFiles = entries.filter((f) => f.endsWith('.pid'));
  const sockFiles = entries.filter((f) => f.endsWith('.sock'));
  res.beforePids = pidFiles.length;
  res.beforeSocks = sockFiles.length;

  for (const pf of pidFiles) {
    const base = pf.slice(0, -4);
    const pPath = path.join(abDir, pf);
    const sPath = path.join(abDir, `${base}.sock`);
    const cPath = path.join(abDir, `${base}.config`);
    const pid = parseInt(fs.readFileSync(pPath, 'utf8').trim(), 10);

    let liveAgentBrowser = false;
    let procArgs = '';
    let procAgeSec = 0;
    if (pid > 0) {
      try {
        process.kill(pid, 0);
        const ps = execQuiet('ps', ['-p', String(pid), '-o', 'etime=,args=']);
        if (ps.ok && ps.out) {
          const m = ps.out.match(/^(\S+)\s+(.*)$/);
          if (m) {
            procAgeSec = parsePsEtime(m[1]);
            procArgs = m[2];
          } else {
            procArgs = ps.out;
          }
          if (/agent-browser/i.test(procArgs)) liveAgentBrowser = true;
        }
      } catch {}
    }

    if (liveAgentBrowser) {
      // If socket is missing for a daemon > 120s old, it is an unreachable orphan daemon
      if (!lstatSafe(sPath) && procAgeSec > 120) {
        if (!CHECK_ONLY) {
          try { process.kill(pid, 'SIGTERM'); res.reapedOrphanDaemons++; } catch {}
          fs.rmSync(pPath, { force: true }); res.removedPids++;
          if (lstatSafe(cPath)) { fs.rmSync(cPath, { force: true }); res.removedConfigs++; }
        }
      } else {
        res.liveSessions.push({ session: base, pid, ageSec: procAgeSec });
      }
      continue;
    }

    // Dead PID or PID recycled by OS to an unrelated process: never signal it, just unlink stale files
    if (!CHECK_ONLY) {
      fs.rmSync(pPath, { force: true });
      if (lstatSafe(sPath)) { fs.rmSync(sPath, { force: true }); res.removedSocks++; }
      if (lstatSafe(cPath)) { fs.rmSync(cPath, { force: true }); res.removedConfigs++; }
    }
    res.removedPids++;
  }

  // Prune orphan .sock files without a matching .pid file
  const afterEntries = statSafe(abDir) ? fs.readdirSync(abDir) : [];
  for (const sf of afterEntries.filter((f) => f.endsWith('.sock'))) {
    const base = sf.slice(0, -5);
    if (!lstatSafe(path.join(abDir, `${base}.pid`))) {
      if (!CHECK_ONLY) fs.rmSync(path.join(abDir, sf), { force: true });
      res.removedSocks++;
    }
  }

  return res;
}

// ------------------------------------------------------------------ 2. Binaries
function resolveInstallDirs() {
  const xdgPrefix = path.join(HOME, '.local');
  const xdgBin = path.join(xdgPrefix, 'bin');
  const fallbackPrefix = path.join(HOME, '.agent-browser/local');
  const fallbackBin = path.join(fallbackPrefix, 'bin');
  const homeBin = path.join(HOME, 'bin');

  if (CHECK_ONLY || SKIP_INSTALL) {
    if (statSafe(xdgBin)) return { prefix: xdgPrefix, binDir: xdgBin, mirrorHomeBin: false };
    if (statSafe(fallbackBin)) return { prefix: fallbackPrefix, binDir: fallbackBin, mirrorHomeBin: true, homeBin };
    return { prefix: xdgPrefix, binDir: xdgBin, mirrorHomeBin: false };
  }
  try {
    fs.mkdirSync(xdgBin, { recursive: true });
    fs.accessSync(xdgBin, fs.constants.W_OK);
    return { prefix: xdgPrefix, binDir: xdgBin, mirrorHomeBin: false };
  } catch {
    // e.g. root-owned ~/.local on cloud Ubuntu images: fall back to user-owned ~/.agent-browser/local + ~/bin symlinks
    fs.mkdirSync(fallbackBin, { recursive: true });
    fs.mkdirSync(homeBin, { recursive: true });
    return { prefix: fallbackPrefix, binDir: fallbackBin, mirrorHomeBin: true, homeBin };
  }
}

function buildPathEnv() {
  const extras = [
    path.join(HOME, '.local/bin'),
    path.join(HOME, 'bin'),
    path.join(HOME, '.agent-browser/local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const cur = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const merged = [...new Set([...extras, ...cur])].join(path.delimiter);
  return { ...process.env, HOME, PATH: merged };
}

function linkIntoHomeBin(homeBin, name, target) {
  const link = path.join(homeBin, name);
  const ls = lstatSafe(link);
  if (ls?.isSymbolicLink() && fs.readlinkSync(link) === target) return;
  if (ls) fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
}

function ensureBinaries() {
  const dirs = resolveInstallDirs();
  const env = buildPathEnv();
  const res = {
    agentBrowser: { installed: false, version: null, path: null, action: 'none' },
    lightpanda: { installed: false, version: null, path: null, action: 'none' },
    chromeInstalled: false,
  };

  const detectAb = () => {
    for (const cand of [path.join(HOME, '.local/bin/agent-browser'), path.join(HOME, 'bin/agent-browser'), path.join(HOME, '.agent-browser/local/bin/agent-browser'), 'agent-browser']) {
      if (cand !== 'agent-browser' && !statSafe(cand)) continue;
      const v = execQuiet(cand, ['--version'], { env });
      if (!v.ok) continue;
      const ver = (v.out.match(/(\d+\.\d+\.\d+)/) || [])[1] || v.out;
      const w = execQuiet('sh', ['-c', 'command -v agent-browser'], { env });
      return { version: ver, path: w.ok ? w.out : cand };
    }
    return null;
  };

  let ab = detectAb();
  if ((!ab || !semverGte(ab.version, AB_MIN_VERSION)) && !CHECK_ONLY && !SKIP_INSTALL) {
    const inst = execQuiet('npm', ['install', '-g', '--prefix', dirs.prefix, `agent-browser@${AB_MIN_VERSION}`], { env, timeout: 180000 });
    if (!inst.ok) throw new Error(`npm install agent-browser failed: ${inst.out.slice(0, 400)}`);
    if (dirs.mirrorHomeBin && statSafe(path.join(dirs.binDir, 'agent-browser'))) {
      linkIntoHomeBin(dirs.homeBin, 'agent-browser', path.join(dirs.binDir, 'agent-browser'));
    }
    if (PLATFORM === 'darwin' && lstatSafe('/opt/homebrew/bin/agent-browser')) {
      const hbVer = execQuiet('/opt/homebrew/bin/agent-browser', ['--version'], { env });
      const v = (hbVer.out.match(/(\d+\.\d+\.\d+)/) || [])[1];
      if (v && !semverGte(v, AB_MIN_VERSION)) {
        execQuiet('brew', ['unlink', 'agent-browser'], { env });
      }
    }
    ab = detectAb();
    res.agentBrowser.action = 'installed';
  }
  if (PLATFORM === 'darwin' && !CHECK_ONLY && !SKIP_INSTALL && statSafe(path.join(dirs.binDir, 'agent-browser')) && statSafe('/opt/homebrew/bin') && !lstatSafe('/opt/homebrew/bin/agent-browser')) {
    try { fs.symlinkSync(path.join(dirs.binDir, 'agent-browser'), '/opt/homebrew/bin/agent-browser'); } catch {}
  }
  if (ab) {
    res.agentBrowser.installed = true;
    res.agentBrowser.version = ab.version;
    res.agentBrowser.path = ab.path;
  }

  // Lightpanda
  const detectLp = () => {
    for (const cand of [path.join(HOME, '.local/bin/lightpanda'), path.join(HOME, 'bin/lightpanda'), path.join(HOME, '.agent-browser/local/bin/lightpanda'), 'lightpanda']) {
      if (cand !== 'lightpanda' && !statSafe(cand)) continue;
      const v = execQuiet(cand, ['version'], { env });
      if (!v.ok) continue;
      const w = execQuiet('sh', ['-c', 'command -v lightpanda'], { env });
      return { version: v.out.split('\n')[0].trim(), path: w.ok ? w.out : cand };
    }
    return null;
  };

  let lp = detectLp();
  if ((!lp || lp.version !== LIGHTPANDA_TAG) && !CHECK_ONLY && !SKIP_INSTALL) {
    let asset = null;
    if (PLATFORM === 'darwin' && ARCH === 'arm64') asset = 'lightpanda-aarch64-macos';
    else if (PLATFORM === 'darwin' && ARCH === 'x64') asset = 'lightpanda-x86_64-macos';
    else if (PLATFORM === 'linux' && ARCH === 'x64') asset = 'lightpanda-x86_64-linux';
    else if (PLATFORM === 'linux' && ARCH === 'arm64') asset = 'lightpanda-aarch64-linux';
    else throw new Error(`Unsupported platform/arch for Lightpanda: ${PLATFORM}/${ARCH}`);

    const url = `https://github.com/lightpanda-io/browser/releases/download/${LIGHTPANDA_TAG}/${asset}`;
    const dest = path.join(dirs.binDir, 'lightpanda');
    const tmp = `${dest}.tmp.${process.pid}`;
    const dl = execQuiet('curl', ['-fSL', '--retry', '2', '-o', tmp, url], { env, timeout: 180000 });
    if (!dl.ok) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`Failed downloading ${url}: ${dl.out.slice(0, 300)}`);
    }
    fs.chmodSync(tmp, 0o755);
    if (PLATFORM === 'darwin') execQuiet('xattr', ['-d', 'com.apple.quarantine', tmp], { env });
    fs.renameSync(tmp, dest);
    if (dirs.mirrorHomeBin) linkIntoHomeBin(dirs.homeBin, 'lightpanda', dest);
    lp = detectLp();
    res.lightpanda.action = 'installed';
  }
  if (lp) {
    res.lightpanda.installed = true;
    res.lightpanda.version = lp.version;
    res.lightpanda.path = lp.path;
  }

  // Check if Chrome/Chromium is present (system or ~/.agent-browser/browsers)
  const browsersDir = path.join(HOME, '.agent-browser', 'browsers');
  const hasManagedChrome = statSafe(browsersDir) && fs.readdirSync(browsersDir).some((d) => d.startsWith('chrome'));
  const hasSysChrome = execQuiet('sh', ['-c', 'command -v google-chrome || command -v google-chrome-stable || command -v chromium || command -v chromium-browser'], { env }).ok
    || (PLATFORM === 'darwin' && statSafe('/Applications/Google Chrome.app'));
  res.chromeInstalled = !!(hasManagedChrome || hasSysChrome);

  return res;
}

// ------------------------------------------------------------------ 3. Config & Env
function upsertMarkedBlock(text, beginMarker, endMarker, block, { prepend = false } = {}) {
  const full = `${beginMarker}\n${block.trim()}\n${endMarker}`;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${esc(beginMarker)}[\\s\\S]*?${esc(endMarker)}`, 'm');
  if (re.test(text)) return text.replace(re, full);
  if (!text.trim()) return `${full}\n`;
  if (prepend) {
    // Preserve leading shebang if any
    if (text.startsWith('#!')) {
      const nl = text.indexOf('\n');
      return nl === -1 ? `${text}\n${full}\n` : `${text.slice(0, nl + 1)}\n${full}\n${text.slice(nl + 1)}`;
    }
    return `${full}\n\n${text}`;
  }
  return `${text.replace(/\s*$/, '')}\n\n${full}\n`;
}

function configureAgentBrowser() {
  const abDir = path.join(HOME, '.agent-browser');
  const cfgPath = path.join(abDir, 'config.json');
  const res = { configPath: tilde(cfgPath), configUpdated: false, envFilesUpdated: [], serviceEnvUpdated: [] };

  let existing = {};
  if (statSafe(cfgPath)) {
    try { existing = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { existing = {}; }
  }
  const desired = { ...existing };
  delete desired.idleTimeoutMs; // invalid/ignored key in agent-browser 0.45+
  // Option B: never force default engine="lightpanda" in config.json (causes Chrome->Lightpanda mid-flow relaunches)
  if (desired.engine === 'lightpanda') delete desired.engine;
  desired.idleTimeout = IDLE_TIMEOUT_STR;
  desired.maxSessions = MAX_SESSIONS;
  desired.session = 'default';

  const serialized = JSON.stringify(desired, null, 2) + '\n';
  const currentRaw = statSafe(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : null;
  if (currentRaw !== serialized) {
    res.configUpdated = true;
    if (!CHECK_ONLY) {
      fs.mkdirSync(abDir, { recursive: true });
      if (currentRaw !== null) backupFile(cfgPath);
      fs.writeFileSync(cfgPath, serialized);
    }
  }

  // Shell environment block
  const envSnippet = [
    'for _ab_d in "$HOME/.local/bin" "$HOME/bin" "$HOME/.agent-browser/local/bin"; do',
    '  [ -d "$_ab_d" ] && case ":$PATH:" in *":$_ab_d:"*) ;; *) PATH="$_ab_d:$PATH" ;; esac',
    'done; export PATH; unset _ab_d',
    `export AGENT_BROWSER_IDLE_TIMEOUT_MS=${IDLE_TIMEOUT_MS}`,
    `export AGENT_BROWSER_MAX_SESSIONS=${MAX_SESSIONS}`,
  ].join('\n');

  const updateShellFile = (filePath, { prepend = false, createIfMissing = false } = {}) => {
    const exists = !!statSafe(filePath);
    if (!exists && !createIfMissing) return;
    let raw = exists ? fs.readFileSync(filePath, 'utf8') : '';
    // Remove legacy 120000 export line outside managed block
    const cleaned = raw.replace(/^[ \t]*export AGENT_BROWSER_IDLE_TIMEOUT_MS=.*120000.*\n?/gm, '');
    const next = upsertMarkedBlock(cleaned, ENV_BEGIN, ENV_END, envSnippet, { prepend });
    if (next !== raw) {
      res.envFilesUpdated.push(tilde(filePath));
      if (!CHECK_ONLY) {
        if (exists) backupFile(filePath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, next);
      }
    }
  };

  if (PLATFORM === 'darwin') {
    updateShellFile(path.join(HOME, '.zshenv'), { prepend: false, createIfMissing: true });
    updateShellFile(path.join(HOME, '.profile'), { prepend: false, createIfMissing: false });
    updateShellFile(path.join(HOME, '.bashrc'), { prepend: true, createIfMissing: false });

    // macOS LaunchAgent for GUI apps (Orca desktop, bots & workers)
    const laDir = path.join(HOME, 'Library/LaunchAgents');
    let plistPath = path.join(laDir, 'com.agent-browser.env.plist');
    let label = 'com.agent-browser.env';
    if (statSafe(laDir)) {
      const match = fs.readdirSync(laDir).find((f) => f.endsWith('agent-browser-env.plist') || f === 'com.agent-browser.env.plist');
      if (match) {
        plistPath = path.join(laDir, match);
        label = match.replace(/\.plist$/, '');
      }
    }
    const plistXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${label}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      '    <string>/bin/sh</string>',
      '    <string>-c</string>',
      `    <string>/bin/launchctl setenv AGENT_BROWSER_IDLE_TIMEOUT_MS ${IDLE_TIMEOUT_MS}; /bin/launchctl setenv AGENT_BROWSER_MAX_SESSIONS ${MAX_SESSIONS}</string>`,
      '  </array>',
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');

    const prevPlist = statSafe(plistPath) ? fs.readFileSync(plistPath, 'utf8') : null;
    if (prevPlist !== plistXml) {
      res.serviceEnvUpdated.push(tilde(plistPath));
      if (!CHECK_ONLY) {
        fs.mkdirSync(laDir, { recursive: true });
        if (prevPlist !== null) backupFile(plistPath);
        fs.writeFileSync(plistPath, plistXml);
      }
    }
    if (!CHECK_ONLY && !process.env.ASH_HOME) {
      execQuiet('/bin/launchctl', ['setenv', 'AGENT_BROWSER_IDLE_TIMEOUT_MS', String(IDLE_TIMEOUT_MS)]);
      execQuiet('/bin/launchctl', ['setenv', 'AGENT_BROWSER_MAX_SESSIONS', String(MAX_SESSIONS)]);
    }

    // Update stale 120000/2m message in user Claude hook if present
    const hookPath = path.join(HOME, '.claude/hooks/block-raw-headless-chrome.py');
    if (statSafe(hookPath)) {
      const hRaw = fs.readFileSync(hookPath, 'utf8');
      const hNext = hRaw
        .replaceAll('AGENT_BROWSER_IDLE_TIMEOUT_MS=120000', `AGENT_BROWSER_IDLE_TIMEOUT_MS=${IDLE_TIMEOUT_MS}`)
        .replaceAll('2 minutes idle', '30 seconds idle')
        .replaceAll('2m idle', '30s idle');
      if (hNext !== hRaw) {
        res.envFilesUpdated.push(tilde(hookPath));
        if (!CHECK_ONLY) {
          backupFile(hookPath);
          fs.writeFileSync(hookPath, hNext);
        }
      }
    }
  } else {
    // Linux: prepend to ~/.bashrc so non-interactive shells hit it BEFORE `[ -z "$PS1" ] && return`
    updateShellFile(path.join(HOME, '.bashrc'), { prepend: true, createIfMissing: true });
    updateShellFile(path.join(HOME, '.profile'), { prepend: false, createIfMissing: true });
    updateShellFile(path.join(HOME, '.zshenv'), { prepend: false, createIfMissing: false });

    // systemd user environment.d
    const envDFile = path.join(HOME, '.config/environment.d/agent-browser.conf');
    const envDContent = [
      'PATH="$HOME/.local/bin:$HOME/bin:$HOME/.agent-browser/local/bin:$PATH"',
      `AGENT_BROWSER_IDLE_TIMEOUT_MS=${IDLE_TIMEOUT_MS}`,
      `AGENT_BROWSER_MAX_SESSIONS=${MAX_SESSIONS}`,
      '',
    ].join('\n');
    const prevEnvD = statSafe(envDFile) ? fs.readFileSync(envDFile, 'utf8') : null;
    if (prevEnvD !== envDContent) {
      res.serviceEnvUpdated.push(tilde(envDFile));
      if (!CHECK_ONLY) {
        fs.mkdirSync(path.dirname(envDFile), { recursive: true });
        if (prevEnvD !== null) backupFile(envDFile);
        fs.writeFileSync(envDFile, envDContent);
      }
    }

    // systemd user drop-ins for any orca-serve*.service user units
    const sysUserDir = path.join(HOME, '.config/systemd/user');
    if (statSafe(sysUserDir)) {
      for (const f of fs.readdirSync(sysUserDir).filter((n) => /^orca-serve.*\.service$/.test(n))) {
        const dropIn = path.join(sysUserDir, `${f}.d`, 'agent-browser.conf');
        const dropContent = [
          '[Service]',
          `Environment="AGENT_BROWSER_IDLE_TIMEOUT_MS=${IDLE_TIMEOUT_MS}"`,
          `Environment="AGENT_BROWSER_MAX_SESSIONS=${MAX_SESSIONS}"`,
          '',
        ].join('\n');
        const prevDrop = statSafe(dropIn) ? fs.readFileSync(dropIn, 'utf8') : null;
        if (prevDrop !== dropContent) {
          res.serviceEnvUpdated.push(tilde(dropIn));
          if (!CHECK_ONLY) {
            fs.mkdirSync(path.dirname(dropIn), { recursive: true });
            fs.writeFileSync(dropIn, dropContent);
          }
        }
      }
    }

    if (!CHECK_ONLY && !process.env.ASH_HOME) {
      execQuiet('systemctl', ['--user', 'set-environment', `AGENT_BROWSER_IDLE_TIMEOUT_MS=${IDLE_TIMEOUT_MS}`, `AGENT_BROWSER_MAX_SESSIONS=${MAX_SESSIONS}`]);
      execQuiet('systemctl', ['--user', 'daemon-reload']);
    }
  }

  return res;
}

// ------------------------------------------------------------------ 4. Global Rules
function syncGlobalRules() {
  const policyText = fs.readFileSync(path.join(ROOT, 'templates/browser-policy.md'), 'utf8').trim();
  const bodyIdx = policyText.indexOf('\n');
  const endIdx = policyText.lastIndexOf('\n');
  const innerBody = policyText.slice(bodyIdx + 1, endIdx);

  const res = { updated: [], linked: [] };

  const upsertRuleFile = (abs, { stripLegacyClaudeLine = false } = {}) => {
    const exists = !!statSafe(abs);
    let raw = exists ? fs.readFileSync(abs, 'utf8') : '';
    let cleaned = raw;
    if (stripLegacyClaudeLine) {
      cleaned = cleaned.replace(/^- For browser QA, screenshots, or DOM checks, use `agent-browser`[^\n]*\n?/gm, '');
    }
    const next = upsertMarkedBlock(cleaned, POLICY_BEGIN, POLICY_END, innerBody);
    if (next !== raw) {
      res.updated.push(tilde(abs));
      if (!CHECK_ONLY) {
        if (exists) backupFile(abs);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, next);
      }
    }
  };

  // 1. Claude Code global ~/.claude/CLAUDE.md
  const claudeMd = path.join(HOME, '.claude/CLAUDE.md');
  upsertRuleFile(claudeMd, { stripLegacyClaudeLine: true });

  // Orca per-profile Claude config dirs -> ensure CLAUDE.md imports @~/.claude/CLAUDE.md
  const orcaRoots = PLATFORM === 'darwin'
    ? [path.join(HOME, 'Library/Application Support/orca')]
    : [path.join(HOME, '.orca'), path.join(HOME, '.config/orca')];

  for (const orcaRoot of orcaRoots) {
    const cpBase = path.join(orcaRoot, 'claude-profiles');
    if (statSafe(cpBase)) {
      for (const id of fs.readdirSync(cpBase).sort()) {
        const pHome = path.join(cpBase, id, 'home');
        if (!statSafe(path.join(pHome, 'settings.json'))) continue;
        const pClaude = path.join(pHome, 'CLAUDE.md');
        const cur = statSafe(pClaude) ? fs.readFileSync(pClaude, 'utf8') : null;
        if (cur === null) {
          res.updated.push(tilde(pClaude));
          if (!CHECK_ONLY) fs.writeFileSync(pClaude, '@~/.claude/CLAUDE.md\n');
        } else if (!cur.includes('@~/.claude/CLAUDE.md') && !cur.includes(POLICY_BEGIN)) {
          res.updated.push(tilde(pClaude));
          if (!CHECK_ONLY) {
            backupFile(pClaude);
            fs.writeFileSync(pClaude, `@~/.claude/CLAUDE.md\n\n${cur}`);
          }
        }
      }
    }

    // 2. Orca Codex runtime home -> link AGENTS.md -> ~/.codex/AGENTS.md
    const codexRtHome = path.join(orcaRoot, 'codex-runtime-home/home');
    if (statSafe(codexRtHome)) {
      const rtAgents = path.join(codexRtHome, 'AGENTS.md');
      const target = path.join(HOME, '.codex/AGENTS.md');
      if (!lstatSafe(rtAgents)) {
        res.linked.push(`${tilde(rtAgents)} -> ${tilde(target)}`);
        if (!CHECK_ONLY) fs.symlinkSync(target, rtAgents);
      }
    }

    // 3. Orca Antigravity chat runtime -> link GEMINI.md & config/GEMINI.md -> ~/.gemini/GEMINI.md
    const agyChat = path.join(orcaRoot, 'antigravity-agy-chat');
    if (statSafe(agyChat)) {
      const target = path.join(HOME, '.gemini/GEMINI.md');
      for (const rel of ['GEMINI.md', 'config/GEMINI.md']) {
        const p = path.join(agyChat, rel);
        if (!statSafe(path.dirname(p))) continue;
        const l = lstatSafe(p);
        const isEmptyFile = l && !l.isSymbolicLink() && l.isFile() && l.size === 0;
        const alreadyLink = l?.isSymbolicLink() && fs.readlinkSync(p) === target;
        if (!l || isEmptyFile) {
          res.linked.push(`${tilde(p)} -> ${tilde(target)}`);
          if (!CHECK_ONLY) {
            if (l) fs.rmSync(p, { force: true });
            fs.symlinkSync(target, p);
          }
        } else if (!alreadyLink && !l.isSymbolicLink()) {
          upsertRuleFile(p);
        }
      }
    }
  }

  // 2b. Codex global ~/.codex/AGENTS.md
  upsertRuleFile(path.join(HOME, '.codex/AGENTS.md'));

  // 3b. Antigravity / Gemini global ~/.gemini/GEMINI.md + ~/.gemini/config/GEMINI.md + skill link
  const geminiMd = path.join(HOME, '.gemini/GEMINI.md');
  upsertRuleFile(geminiMd);
  const geminiCfgDir = path.join(HOME, '.gemini/config');
  if (statSafe(geminiCfgDir)) {
    const cfgGemini = path.join(geminiCfgDir, 'GEMINI.md');
    const l = lstatSafe(cfgGemini);
    if (!l || (!l.isSymbolicLink() && l.size === 0)) {
      res.linked.push(`${tilde(cfgGemini)} -> ../GEMINI.md`);
      if (!CHECK_ONLY) {
        if (l) fs.rmSync(cfgGemini, { force: true });
        fs.symlinkSync('../GEMINI.md', cfgGemini);
      }
    }
    const gSkills = path.join(geminiCfgDir, 'skills');
    const canonAb = path.join(HOME, '.agents/skills/agent-browser');
    if (statSafe(gSkills) && statSafe(canonAb)) {
      const linkPath = path.join(gSkills, 'agent-browser');
      const want = '../../../.agents/skills/agent-browser';
      const ls = lstatSafe(linkPath);
      if (!ls) {
        res.linked.push(`${tilde(linkPath)} -> ${want}`);
        if (!CHECK_ONLY) fs.symlinkSync(want, linkPath);
      }
    }
  }

  return res;
}

// ------------------------------------------------------------------ 5. Smoke Test
async function runSmokeTests() {
  const env = {
    ...buildPathEnv(),
    AGENT_BROWSER_IDLE_TIMEOUT_MS: String(IDLE_TIMEOUT_MS),
    AGENT_BROWSER_MAX_SESSIONS: String(MAX_SESSIONS),
  };
  delete env.AGENT_BROWSER_ENGINE;
  delete env.AGENT_BROWSER_SESSION;

  const html = `<!doctype html><html><head><title>ASH Smoke</title></head><body>
    <h1 id="hdr">boot</h1>
    <button id="act" onclick="document.getElementById('hdr').textContent='CLICK_OK'">Act</button>
    <script>document.getElementById('hdr').textContent = 'JS_SMOKE_' + (20 + 22);</script>
  </body></html>`;

  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  const smoke = { lightpanda: { pass: false, detail: '' }, chrome: VERIFY_CHROME ? { pass: false, detail: '' } : null };

  try {
    await execAsync('agent-browser', ['close'], { env });
    const batchInput = JSON.stringify([
      ['open', url],
      ['get', 'text', '#hdr'],
      ['click', '#act'],
      ['get', 'text', '#hdr'],
      ['snapshot', '-i'],
    ]) + '\n';
    const lp = await execAsync('agent-browser', ['--engine', 'lightpanda', 'batch', '--bail'], { env, input: batchInput, timeout: 25000 });
    await execAsync('agent-browser', ['close'], { env });
    const lpOk = lp.ok && lp.out.includes('JS_SMOKE_42') && lp.out.includes('CLICK_OK') && lp.out.includes('button "Act"');
    smoke.lightpanda = { pass: lpOk, detail: lpOk ? 'JS_SMOKE_42 + CLICK_OK + snapshot verified' : lp.out.slice(0, 300) };

    if (VERIFY_CHROME) {
      const o1 = await execAsync('agent-browser', ['open', url], { env, timeout: 30000 });
      const tNew = await execAsync('agent-browser', ['tab', 'new', url], { env, timeout: 20000 });
      const tClose = await execAsync('agent-browser', ['tab', 'close'], { env, timeout: 15000 });
      const bRes = await execAsync('agent-browser', ['batch', '--bail'], { env, input: '[["get","text","#hdr"]]\n', timeout: 15000 });
      await execAsync('agent-browser', ['close'], { env });
      const chOk = o1.ok && tNew.ok && tClose.ok && bRes.ok && bRes.out.includes('JS_SMOKE_42');
      smoke.chrome = { pass: chOk, detail: chOk ? 'single-session tab new/close + batch verified' : `${o1.out} | ${tNew.out} | ${bRes.out}`.slice(0, 300) };
    }
  } finally {
    await execAsync('agent-browser', ['close'], { env });
    srv.close();
  }

  return smoke;
}

// ------------------------------------------------------------------ main
const hygiene = pruneStaleSessions();
if (HYGIENE_ONLY) {
  if (JSON_OUT) console.log(JSON.stringify({ hygiene }, null, 2));
  else console.log(`hygiene: pruned ${hygiene.removedPids} pid(s), ${hygiene.removedSocks} sock(s), reaped ${hygiene.reapedOrphanDaemons} orphan daemon(s); live=${hygiene.liveSessions.length}`);
  process.exit(0);
}

const binaries = ensureBinaries();
const config = configureAgentBrowser();
const rules = syncGlobalRules();
const smoke = (!CHECK_ONLY && !SKIP_SMOKE && binaries.agentBrowser.installed && binaries.lightpanda.installed)
  ? await runSmokeTests()
  : null;

const report = {
  platform: PLATFORM,
  arch: ARCH,
  mode: CHECK_ONLY ? 'check' : 'apply',
  backup: backedUpAny ? tilde(BACKUP_DIR) : null,
  hygiene,
  binaries,
  config,
  rules,
  smoke,
};

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`[${report.mode}] platform=${PLATFORM}/${ARCH}`);
  console.log(`  hygiene: before=${hygiene.beforePids} pid / ${hygiene.beforeSocks} sock -> pruned ${hygiene.removedPids} pid, ${hygiene.removedSocks} sock (live=${hygiene.liveSessions.length})`);
  console.log(`  binaries: agent-browser=${binaries.agentBrowser.version || 'MISSING'} (${binaries.agentBrowser.action}), lightpanda=${binaries.lightpanda.version || 'MISSING'} (${binaries.lightpanda.action}), chrome=${binaries.chromeInstalled ? 'present' : 'absent'}`);
  console.log(`  config: ${config.configPath} (${config.configUpdated ? 'updated' : 'ok'}), env=[${[...config.envFilesUpdated, ...config.serviceEnvUpdated].join(', ') || 'ok'}]`);
  console.log(`  rules: updated=[${rules.updated.join(', ') || 'ok'}], linked=[${rules.linked.join(', ') || 'ok'}]`);
  if (smoke) {
    console.log(`  smoke(lightpanda): ${smoke.lightpanda.pass ? 'PASS' : 'FAIL'} (${smoke.lightpanda.detail})`);
    if (smoke.chrome) console.log(`  smoke(chrome):     ${smoke.chrome.pass ? 'PASS' : 'FAIL'} (${smoke.chrome.detail})`);
  }
  if (report.backup) console.log(`  backup: ${report.backup}`);
}

const failed = (CHECK_ONLY && (config.configUpdated || config.envFilesUpdated.length > 0 || rules.updated.length > 0))
  || (smoke && (!smoke.lightpanda.pass || (smoke.chrome && !smoke.chrome.pass)));
process.exit(failed ? 1 : 0);
