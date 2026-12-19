// Shared global-rule marker helpers for sync.mjs and browser-setup.mjs.
// Node built-ins only.
import fs from 'node:fs';
import path from 'node:path';

export function upsertMarkedBlock(text, beginMarker, endMarker, block, { prepend = false } = {}) {
  const full = `${beginMarker}\n${block.trim()}\n${endMarker}`;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${esc(beginMarker)}[\\s\\S]*?${esc(endMarker)}`, 'm');
  if (re.test(text)) return text.replace(re, full);
  if (!text.trim()) return `${full}\n`;
  if (prepend) {
    if (text.startsWith('#!')) {
      const nl = text.indexOf('\n');
      return nl === -1 ? `${text}\n${full}\n` : `${text.slice(0, nl + 1)}\n${full}\n${text.slice(nl + 1)}`;
    }
    return `${full}\n\n${text}`;
  }
  return `${text.replace(/\s*$/, '')}\n\n${full}\n`;
}

export function loadRuleTemplate(rootDir, ruleName) {
  const filePath = path.join(rootDir, 'templates', `${ruleName}.md`);
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  const lines = raw.split('\n');
  const beginMarker = `<!-- BEGIN agent-skill-hubs:${ruleName} -->`;
  const endMarker = `<!-- END agent-skill-hubs:${ruleName} -->`;
  if (lines[0]?.trim() !== beginMarker || lines[lines.length - 1]?.trim() !== endMarker) {
    throw new Error(`templates/${ruleName}.md must be wrapped in ${beginMarker} ... ${endMarker}`);
  }
  const innerBody = lines.slice(1, -1).join('\n');
  return { name: ruleName, filePath, beginMarker, endMarker, innerBody, fullBlock: raw };
}

export function orcaRootsForPlatform(home, platform = process.platform) {
  return platform === 'darwin'
    ? [path.join(home, 'Library/Application Support/orca')]
    : [path.join(home, '.orca'), path.join(home, '.config/orca')];
}
