#!/usr/bin/env node
// Manifest-owned sync of a built profile into this host's skill dirs.
//
//   node lib/sync.mjs apply    --profile mac-dev [--dry-run]
//   node lib/sync.mjs rollback --backup <timestamp|latest>
//   node lib/sync.mjs status
//
// Safety model
// - Owns ONLY the entries listed in ~/.agents/.hub-manifest.json (hubs + shims). Never rsync --delete.
// - Every replaced/removed path is MOVED (not deleted) into ~/.agents/.hub-backup/<ts>/ first, and every
//   edited file is copied there first. journal.json records each step; rollback replays it in reverse.
// - Refuses to touch protected names: por-board, carl, rdp-consumer, orca-*, orchestration,
//   ~/.claude/skills/synced, ~/.agents/skills/superpowers + computer-use symlinks, ~/.orca/bots/*/skills.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { splitFrontmatter, parseSkillFile } from './frontmatter.mjs';
import { HOME, HARNESS_DIRS, isProtected, lstatSafe, statSafe, readJson, claudeConfigDirs } from './skills.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGENTS = path.join(HOME, '.agents');
const STORE = HARNESS_DIRS.agents;
const MANIFEST = path.join(AGENTS, '.hub-manifest.json');
const LOCK = path.join(AGENTS, '.skill-lock.json');
const BACKUPS = path.join(AGENTS, '.hub-backup');
const expand = (p) => p.replace(/^\$HOME/, HOME).replace(/^~/, HOME);
const tilde = (p) => p.replace(HOME, '~');

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (k, d = null) => { const i = args.indexOf(k); return i === -1 ? d : args[i + 1]; };
const DRY = args.includes('--dry-run');

function die(m) { console.error(`sync: ${m}`); process.exit(1); }

function hashDir(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d, rel) => {
    for (const n of fs.readdirSync(d).sort()) {
      if (n === '.DS_Store') continue;
      const p = path.join(d, n), r = rel ? `${rel}/${n}` : n;
      const l = fs.lstatSync(p);
      if (l.isSymbolicLink()) h.update(`L ${r} ${fs.readlinkSync(p)}\n`);
      else if (l.isDirectory()) walk(p, r);
      else h.update(`F ${r} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}\n`);
    }
  };
  walk(dir, '');
  return h.digest('hex');
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function writeJsonLike(file, obj, original) {
  const indent = (original.match(/\n( +)"/) || [, '  '])[1];
  const trailing = original.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(file, JSON.stringify(obj, null, indent.length) + trailing);
}

// ------------------------------------------------------------------ apply
function apply() {
  const profileName = opt('--profile', 'mac-dev');
  const profile = readJson(path.join(ROOT, `profiles/${profileName}.json`));
  const groups = readJson(path.join(ROOT, 'profiles/_deprecations.json')).groups;
  const names = (gs) => [...new Set((gs || []).flatMap((g) => groups[g] || die(`unknown group ${g}`)))];
  const dist = path.join(ROOT, 'dist', profileName);
  const build = readJson(path.join(dist, 'BUILD.json')) || die(`no build at ${dist}`);
  const managedNames = fs.readdirSync(path.join(dist, 'skills')).sort();
  for (const n of managedNames) if (isProtected(n)) die(`refusing to manage protected name ${n}`);
  const prevManifest = readJson(MANIFEST, null);

  const ts = stamp();
  const backupRoot = path.join(BACKUPS, ts);
  const journal = [];
  const report = { installed: [], unchanged: [], removed: {}, symlinked: [], keptRealDirs: [], patched: [], lockPruned: [], plugins: [], warnings: [] };
  const log = (area, what) => { (report.removed[area] ||= []).push(what); };
  const saveJournal = () => { if (!DRY) fs.writeFileSync(path.join(backupRoot, 'journal.json'), JSON.stringify({ profile: profileName, ts, journal }, null, 2) + '\n'); };
  const step = (entry, fn) => { if (!DRY) { fn(); journal.push(entry); saveJournal(); } else journal.push(entry); };

  if (!DRY) fs.mkdirSync(backupRoot, { recursive: true });
  // fresh host (no ~/.agents/skills yet): create the store, journaled so rollback removes it again if it is empty
  if (!statSafe(STORE)) step({ op: 'created-dir', path: STORE }, () => fs.mkdirSync(STORE, { recursive: true }));

  const moveToBackup = (abs, area) => {
    const name = path.basename(abs);
    if (isProtected(name) && !(area === 'claude-skills' && name === 'superpowers' && !lstatSafe(abs).isSymbolicLink())) die(`refusing to move protected ${tilde(abs)}`);
    const dest = path.join(backupRoot, area, name);
    step({ op: 'moved', from: abs, to: dest }, () => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try { fs.renameSync(abs, dest); }
      catch (e) {
        if (e.code !== 'EXDEV') throw e;
        fs.cpSync(abs, dest, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        fs.rmSync(abs, { recursive: true, force: true });
      }
    });
  };
  const backupFile = (abs, label) => {
    const dest = path.join(backupRoot, 'files', label);
    step({ op: 'file-backup', path: abs, copy: dest }, () => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(abs, dest);
    });
  };

  // 0. protected snapshot (validated later by validate-hubs --live)
  const protectedSnapshot = {};
  const sig = (p) => { const l = lstatSafe(p); if (!l) return null; return l.isSymbolicLink() ? `link:${fs.readlinkSync(p)}` : l.isDirectory() ? `dir:${fs.readdirSync(p).length}` : 'file'; };
  for (const n of statSafe(STORE) ? fs.readdirSync(STORE) : []) if (isProtected(n)) protectedSnapshot[tilde(path.join(STORE, n))] = sig(path.join(STORE, n));
  const synced = path.join(HARNESS_DIRS.claude, 'synced');
  if (lstatSafe(synced)) protectedSnapshot[tilde(synced)] = sig(synced);
  const bots = path.join(HOME, '.orca/bots');
  if (statSafe(bots)) for (const b of fs.readdirSync(bots)) { const p = path.join(bots, b, 'skills'); if (statSafe(p)) protectedSnapshot[tilde(p)] = sig(p); }

  // 1. canonical installs (hubs + shims)
  const managed = {};
  for (const n of managedNames) {
    const src = path.join(dist, 'skills', n);
    const dest = path.join(STORE, n);
    const want = hashDir(src);
    const kind = build.entries.find((e) => e.name === n)?.kind || 'unknown';
    managed[n] = { kind, hash: want };
    if (lstatSafe(dest) && !lstatSafe(dest).isSymbolicLink() && statSafe(dest)?.isDirectory() && hashDir(dest) === want) { report.unchanged.push(n); continue; }
    if (lstatSafe(dest)) moveToBackup(dest, 'agents-skills');
    step({ op: 'installed', path: dest }, () => fs.cpSync(src, dest, { recursive: true, preserveTimestamps: false }));
    report.installed.push(n);
  }

  // 2. canonical removals (+ entries this manifest used to own but the profile dropped)
  const prevOwned = Object.keys(prevManifest?.managed || {}).filter((n) => !managed[n]);
  for (const n of [...names(profile.canonical?.remove), ...prevOwned]) {
    if (managed[n]) continue;
    const p = path.join(STORE, n);
    if (!lstatSafe(p)) continue;
    if (isProtected(n)) { report.warnings.push(`skip protected ${n}`); continue; }
    moveToBackup(p, 'agents-skills');
    log('~/.agents/skills', n);
  }

  // 3. ~/.claude/skills: drop stale copies + dangling/removed links, then link canonical entries
  const claudeCfg = profile.harnesses?.claude;
  const claudeDir = claudeCfg ? expand(claudeCfg.dir) : null;
  const relinks = new Set(Object.keys(managed));
  if (claudeDir && statSafe(claudeDir)) {
    const claudeRemove = new Set(names(claudeCfg.remove));
    for (const n of fs.readdirSync(claudeDir).sort()) {
      if (n.startsWith('.') || n === 'synced') continue;
      const p = path.join(claudeDir, n);
      const l = lstatSafe(p);
      const canon = path.join(STORE, n);
      if (l.isSymbolicLink()) {
        const target = fs.readlinkSync(p);
        const okManaged = managed[n] && target === `../../.agents/skills/${n}`;
        if (okManaged) continue;
        if (!statSafe(p) || claudeRemove.has(n) || managed[n]) {
          if (isProtected(n)) { report.warnings.push(`protected symlink ${n} left alone`); continue; }
          moveToBackup(p, 'claude-skills');
          log('~/.claude/skills', `${n} (symlink)`);
        }
        continue;
      }
      if (!l.isDirectory()) continue;
      if (isProtected(n) && n !== 'superpowers') { report.keptRealDirs.push(`${n} (protected)`); continue; }
      if (claudeRemove.has(n) || managed[n]) {
        moveToBackup(p, 'claude-skills');
        log('~/.claude/skills', n);
        continue;
      }
      if (statSafe(canon)?.isDirectory() && hashDir(canon) === hashDir(p)) {
        moveToBackup(p, 'claude-skills');
        log('~/.claude/skills', `${n} (identical copy -> symlink)`);
        relinks.add(n);
        continue;
      }
      report.keptRealDirs.push(statSafe(canon) ? `${n} (differs from canonical)` : `${n} (claude-only)`);
    }
  }

  // 4. frontmatter patches on flat skills (applied after the claude copy comparison)
  for (const [n, patch] of Object.entries(profile.frontmatterPatches || {})) {
    const f = path.join(STORE, n, 'SKILL.md');
    if (!statSafe(f)) { report.warnings.push(`patch target ${n} missing`); continue; }
    const text = fs.readFileSync(f, 'utf8');
    const { data } = parseSkillFile(text, f);
    const todo = Object.entries(patch).filter(([k, v]) => data[k] !== v);
    const yamlPath = path.join(STORE, n, 'agents/openai.yaml');
    const needYaml = patch['disable-model-invocation'] === true && !statSafe(yamlPath);
    if (!todo.length && !needYaml) continue;
    if (todo.length) {
      backupFile(f, `agents-skills/${n}/SKILL.md`);
      const { raw } = splitFrontmatter(text);
      let fm = raw.split('\n');
      for (const [k, v] of todo) {
        const idx = fm.findIndex((l) => l.startsWith(`${k}:`));
        if (idx !== -1) fm[idx] = `${k}: ${v}`;
        else fm.splice(fm.length - 1, 0, `${k}: ${v}`);
      }
      step({ op: 'patched', path: f, keys: todo.map(([k]) => k) }, () => fs.writeFileSync(f, fm.join('\n') + text.slice(raw.length)));
    }
    if (needYaml) {
      // journal the agents/ dir itself when we create it, so rollback leaves no empty dir behind
      const created = statSafe(path.dirname(yamlPath)) ? yamlPath : path.dirname(yamlPath);
      step({ op: 'installed', path: created }, () => {
        fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
        fs.writeFileSync(yamlPath, `policy:\n  allow_implicit_invocation: false\n`);
      });
    }
    report.patched.push(n);
  }

  if (claudeDir && statSafe(claudeDir)) {
    for (const n of [...relinks].sort()) {
      const p = path.join(claudeDir, n);
      const target = `../../.agents/skills/${n}`;
      if (lstatSafe(p)?.isSymbolicLink() && fs.readlinkSync(p) === target) continue;
      if (lstatSafe(p)) { report.warnings.push(`cannot link ${n}: path still occupied`); continue; }
      if (!DRY && !statSafe(path.join(STORE, n))) { report.warnings.push(`cannot link ${n}: canonical missing`); continue; }
      step({ op: 'symlinked', path: p, target }, () => fs.symlinkSync(target, p));
      report.symlinked.push(n);
    }
  }

  // 5. other harness dirs: remove stale/overlapping copies (they read ~/.agents/skills directly)
  for (const [h, cfg] of Object.entries(profile.harnesses || {})) {
    if (h === 'claude') continue;
    const dir = expand(cfg.dir);
    if (!statSafe(dir)) { report.warnings.push(`${h}: ${tilde(dir)} absent, skipped`); continue; }
    for (const n of names(cfg.remove)) {
      const p = path.join(dir, n);
      if (!lstatSafe(p)) continue;
      if (isProtected(n)) { report.warnings.push(`skip protected ${tilde(p)}`); continue; }
      moveToBackup(p, `${h}-skills`);
      log(tilde(dir), n);
    }
  }

  // 6. prune .skill-lock.json (replaced + removed only)
  if (statSafe(LOCK)) {
    const original = fs.readFileSync(LOCK, 'utf8');
    const lock = JSON.parse(original);
    const prune = new Set([...names(profile.canonical?.remove), ...Object.keys(managed)]);
    const hit = Object.keys(lock.skills || {}).filter((k) => prune.has(k)).sort();
    if (hit.length) {
      backupFile(LOCK, 'skill-lock.json');
      for (const k of hit) delete lock.skills[k];
      step({ op: 'edited', path: LOCK, removedKeys: hit }, () => writeJsonLike(LOCK, lock, original));
      report.lockPruned = hit;
    }
  }

  // 7. Claude plugins: disable duplicated UI plugins only after the canonical symlinks verify
  const pl = profile.claudePlugins;
  if (pl && claudeDir) {
    const verified = DRY || ['impeccable', ...(profile.hubs || []).filter((h) => h !== 'impeccable')].every((n) => {
      const s = path.join(claudeDir, n, 'SKILL.md');
      return statSafe(s) && !/\{\{[a-z][a-z0-9_]*\}\}/.test(fs.readFileSync(s, 'utf8'));
    });
    if (!verified) report.warnings.push('canonical symlinks did not verify; Claude plugins left enabled');
    else {
      const dirs = claudeConfigDirs(pl.configDirGlobs || []);
      dirs.forEach((cd, i) => {
        const f = path.join(cd, 'settings.json');
        if (!statSafe(f)) { report.warnings.push(`${tilde(cd)}: no settings.json, plugins left as is`); return; }
        const original = fs.readFileSync(f, 'utf8');
        const s = JSON.parse(original);
        const ep = s.enabledPlugins || {};
        const flip = (pl.disable || []).filter((id) => ep[id] === true);
        for (const id of pl.mustStayEnabled || []) if (ep[id] !== true) report.warnings.push(`${tilde(cd)}: ${id} is not enabled (left as is)`);
        if (!flip.length) return;
        backupFile(f, `claude-settings/${i}-${path.basename(path.dirname(cd))}-${path.basename(cd)}-settings.json`);
        for (const id of flip) ep[id] = false;
        step({ op: 'edited', path: f, disabledPlugins: flip }, () => writeJsonLike(f, s, original));
        report.plugins.push(`${tilde(cd)}: disabled ${flip.join(', ')}`);
      });
    }
  }

  // 8. manifest
  let repoCommit = null;
  try { repoCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
  const manifest = {
    version: 1,
    profile: profileName,
    repo: { url: 'https://github.com/facundoiannello/agent-skill-hubs', commit: repoCommit },
    buildTreeHash: build.treeHash,
    pins: build.pins,
    syncedAt: new Date().toISOString(),
    backup: tilde(backupRoot),
    managed,
    claudeSymlinks: claudeDir ? Object.keys(managed).map((n) => tilde(path.join(claudeDir, n))) : [],
    protectedSnapshot: prevManifest?.protectedSnapshot && Object.keys(prevManifest.protectedSnapshot).length ? { ...protectedSnapshot } : protectedSnapshot,
  };
  if (statSafe(MANIFEST)) backupFile(MANIFEST, 'hub-manifest.json');
  step({ op: 'wrote-manifest', path: MANIFEST, hadPrevious: !!prevManifest }, () => fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n'));

  if (!DRY) fs.writeFileSync(path.join(backupRoot, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  const removedCount = Object.values(report.removed).reduce((n, a) => n + a.length, 0);
  console.log(`${DRY ? '[dry-run] ' : ''}sync ${profileName}: installed=${report.installed.length} unchanged=${report.unchanged.length} removed=${removedCount} symlinked=${report.symlinked.length} patched=${report.patched.length} lockPruned=${report.lockPruned.length}`);
  for (const [area, list] of Object.entries(report.removed)) console.log(`  removed from ${area} (${list.length}): ${list.join(', ')}`);
  if (report.symlinked.length) console.log(`  linked into ~/.claude/skills (${report.symlinked.length}): ${report.symlinked.join(', ')}`);
  if (report.keptRealDirs.length) console.log(`  kept real dirs in ~/.claude/skills: ${report.keptRealDirs.join(', ')}`);
  for (const p of report.plugins) console.log(`  plugins ${p}`);
  for (const w of report.warnings) console.log(`  warning: ${w}`);
  if (!DRY) console.log(`backup: ${tilde(backupRoot)}\nrollback: ./sync.sh --rollback ${ts}`);
  else fs.rmSync(backupRoot, { recursive: true, force: true });
}

// ------------------------------------------------------------------ rollback
function rollback() {
  let id = opt('--backup', 'latest');
  if (id === 'latest') id = fs.readdirSync(BACKUPS).filter((d) => statSafe(path.join(BACKUPS, d, 'journal.json'))).sort().pop();
  const dir = path.join(BACKUPS, id);
  const j = readJson(path.join(dir, 'journal.json')) || die(`no journal in ${dir}`);
  let n = 0;
  for (const e of [...j.journal].reverse()) {
    if (DRY) { console.log(`[dry-run] undo ${e.op} ${tilde(e.path || e.from)}`); n++; continue; }
    switch (e.op) {
      case 'installed': fs.rmSync(e.path, { recursive: true, force: true }); break;
      case 'symlinked': if (lstatSafe(e.path)?.isSymbolicLink()) fs.unlinkSync(e.path); break;
      case 'moved':
        if (lstatSafe(e.from)) die(`cannot restore ${tilde(e.from)}: path occupied`);
        fs.mkdirSync(path.dirname(e.from), { recursive: true });
        fs.renameSync(e.to, e.from);
        break;
      case 'file-backup': fs.copyFileSync(e.copy, e.path); break;
      case 'patched': case 'edited': break; // restored by the matching file-backup
      case 'wrote-manifest': if (!e.hadPrevious) fs.rmSync(e.path, { force: true }); break;
      case 'created-dir': try { fs.rmdirSync(e.path); } catch (err) { if (err.code !== 'ENOENT' && err.code !== 'ENOTEMPTY') throw err; } break;
      default: die(`unknown journal op ${e.op}`);
    }
    n++;
  }
  if (!DRY) fs.renameSync(dir, `${dir}.rolled-back`);
  console.log(`${DRY ? '[dry-run] ' : ''}rolled back ${n} steps from ${tilde(dir)}`);
}

function status() {
  const m = readJson(MANIFEST);
  if (!m) { console.log('no hub manifest on this host'); return; }
  console.log(`profile=${m.profile} syncedAt=${m.syncedAt} commit=${m.repo?.commit} backup=${m.backup}`);
  for (const [n, e] of Object.entries(m.managed)) {
    const p = path.join(STORE, n);
    const state = !statSafe(p) ? 'MISSING' : hashDir(p) === e.hash ? 'ok' : 'DRIFTED';
    console.log(`  ${n.padEnd(20)} ${e.kind.padEnd(9)} ${state}`);
  }
}

if (cmd === 'apply') apply();
else if (cmd === 'rollback') rollback();
else if (cmd === 'status') status();
else die('usage: node lib/sync.mjs apply --profile <p> [--dry-run] | rollback --backup <ts|latest> [--dry-run] | status');
