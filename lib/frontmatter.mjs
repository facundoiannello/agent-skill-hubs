// Strict YAML-subset parser for SKILL.md frontmatter. Node built-ins only.
//
// Supports what skill frontmatter uses in practice: block mappings (nested by
// indentation), block sequences, plain / single-quoted / double-quoted scalars,
// multi-line plain scalars, block scalars (| and > with chomping), simple flow
// sequences/mappings, and comments. Anything it does not understand is an
// error, so "parses here" is a conservative proxy for "valid YAML".

export class FrontmatterError extends Error {}

export function splitFrontmatter(text) {
  const src = text.replace(/^﻿/, '');
  if (!src.startsWith('---\n') && !src.startsWith('---\r\n')) {
    return { hasFrontmatter: false, yaml: '', body: src, raw: '' };
  }
  const lines = src.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---' || lines[i] === '...') {
      const yaml = lines.slice(1, i).join('\n');
      const body = lines.slice(i + 1).join('\n');
      const raw = lines.slice(0, i + 1).join('\n');
      return { hasFrontmatter: true, yaml, body, raw };
    }
  }
  throw new FrontmatterError('frontmatter opened with --- but never closed');
}

function stripComment(s) {
  // Remove a trailing " # comment" outside quotes.
  let inS = false, inD = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS && s[i - 1] !== '\\') inD = !inD;
    else if (c === '#' && !inS && !inD && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trimEnd();
  }
  return s;
}

function parseDoubleQuoted(s, ctx) {
  // s starts with " ; returns [value, rest]
  let out = '';
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      const n = s[++i];
      const map = { n: '\n', t: '\t', '"': '"', '\\': '\\', '/': '/', r: '\r', '0': '\0', ' ': ' ', b: '\b', e: '\x1b', a: '\x07' };
      if (n in map) out += map[n];
      else if (n === 'u') { out += String.fromCharCode(parseInt(s.slice(i + 1, i + 5), 16)); i += 4; }
      else if (n === 'x') { out += String.fromCharCode(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
      else throw new FrontmatterError(`${ctx}: invalid escape \\${n} in double-quoted scalar`);
    } else if (c === '"') {
      return [out, s.slice(i + 1)];
    } else out += c;
  }
  throw new FrontmatterError(`${ctx}: unterminated double-quoted scalar`);
}

function parseSingleQuoted(s, ctx) {
  let out = '';
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      if (s[i + 1] === "'") { out += "'"; i++; continue; }
      return [out, s.slice(i + 1)];
    }
    out += c;
  }
  throw new FrontmatterError(`${ctx}: unterminated single-quoted scalar`);
}

function coercePlain(v) {
  if (/^(true|True|TRUE)$/.test(v)) return true;
  if (/^(false|False|FALSE)$/.test(v)) return false;
  if (/^(null|Null|NULL|~)$/.test(v) || v === '') return null;
  if (/^-?\d+$/.test(v)) return Number(v);
  if (/^-?\d+\.\d+$/.test(v)) return Number(v);
  return v;
}

function parseFlow(s, ctx) {
  // Minimal flow collections: [a, "b", c] and {k: v, k2: v2} (no nesting beyond one level of scalars)
  const open = s[0], close = open === '[' ? ']' : '}';
  if (!s.endsWith(close)) throw new FrontmatterError(`${ctx}: unterminated flow collection`);
  const inner = s.slice(1, -1).trim();
  const parts = [];
  let cur = '', inS = false, inD = false, depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS && inner[i - 1] !== '\\') inD = !inD;
    else if (!inS && !inD && (c === '[' || c === '{')) depth++;
    else if (!inS && !inD && (c === ']' || c === '}')) depth--;
    if (c === ',' && !inS && !inD && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (inS || inD) throw new FrontmatterError(`${ctx}: unterminated quote in flow collection`);
  if (cur.trim()) parts.push(cur.trim());
  const scalar = (p) => {
    if (p.startsWith('"')) { const [v, r] = parseDoubleQuoted(p, ctx); if (r.trim()) throw new FrontmatterError(`${ctx}: junk after quoted scalar`); return v; }
    if (p.startsWith("'")) { const [v, r] = parseSingleQuoted(p, ctx); if (r.trim()) throw new FrontmatterError(`${ctx}: junk after quoted scalar`); return v; }
    if (p.startsWith('[') || p.startsWith('{')) return parseFlow(p, ctx);
    return coercePlain(p);
  };
  if (open === '[') return parts.map(scalar);
  const obj = {};
  for (const p of parts) {
    const m = p.match(/^("[^"]*"|'[^']*'|[^:]+):\s*(.*)$/);
    if (!m) throw new FrontmatterError(`${ctx}: bad flow mapping entry "${p}"`);
    obj[m[1].replace(/^["']|["']$/g, '').trim()] = scalar(m[2]);
  }
  return obj;
}

function indentOf(line) {
  const m = line.match(/^( *)/);
  if (/^ *\t/.test(line)) throw new FrontmatterError('tab used for indentation');
  return m[1].length;
}

export function parseYamlSubset(yaml, ctx = 'frontmatter') {
  const lines = yaml.split('\n');
  let i = 0;

  const isBlank = (l) => /^\s*(#.*)?$/.test(l);
  const skipBlank = () => { while (i < lines.length && isBlank(lines[i])) i++; };

  function parseScalarValue(rest, parentIndent, lineNo) {
    const where = `${ctx}:${lineNo + 1}`;
    rest = rest.trim();
    if (rest.startsWith('"')) {
      // may span lines
      let acc = rest;
      while (true) {
        try {
          const [v, after] = parseDoubleQuoted(acc, where);
          if (stripComment(after).trim()) throw new FrontmatterError(`${where}: unexpected text after quoted scalar`);
          return v;
        } catch (e) {
          if (/unterminated/.test(e.message) && i < lines.length) { acc += ' ' + lines[i].trim(); i++; continue; }
          throw e;
        }
      }
    }
    if (rest.startsWith("'")) {
      let acc = rest;
      while (true) {
        try {
          const [v, after] = parseSingleQuoted(acc, where);
          if (stripComment(after).trim()) throw new FrontmatterError(`${where}: unexpected text after quoted scalar`);
          return v;
        } catch (e) {
          if (/unterminated/.test(e.message) && i < lines.length) { acc += ' ' + lines[i].trim(); i++; continue; }
          throw e;
        }
      }
    }
    const bs = rest.match(/^([|>])([+-]?)(\d?)\s*(#.*)?$/);
    if (bs) {
      const [, style, chomp] = bs;
      const block = [];
      let blockIndent = null;
      while (i < lines.length) {
        const l = lines[i];
        if (/^\s*$/.test(l)) { block.push(''); i++; continue; }
        const ind = indentOf(l);
        if (ind <= parentIndent) break;
        if (blockIndent === null) blockIndent = ind;
        if (ind < blockIndent) break;
        block.push(l.slice(blockIndent));
        i++;
      }
      while (block.length && block[block.length - 1] === '' && chomp !== '+') block.pop();
      let text = style === '|' ? block.join('\n') : block.reduce((acc, l, idx) => {
        if (idx === 0) return l;
        if (l === '') return acc + '\n';
        return acc.endsWith('\n') ? acc + l : acc + ' ' + l;
      }, '');
      if (chomp !== '-') text += '\n';
      return text;
    }
    if (rest.startsWith('[') || rest.startsWith('{')) {
      let acc = stripComment(rest);
      const close = rest[0] === '[' ? ']' : '}';
      while (!acc.trimEnd().endsWith(close) && i < lines.length) { acc += ' ' + stripComment(lines[i].trim()); i++; }
      return parseFlow(acc.trim(), where);
    }
    if (/^[&*!%@`]/.test(rest)) throw new FrontmatterError(`${where}: unsupported YAML indicator "${rest[0]}" at start of plain scalar`);
    let plain = stripComment(rest);
    if (/: /.test(plain) || plain.endsWith(':')) throw new FrontmatterError(`${where}: plain scalar contains ": " (mapping values are not allowed here) — quote the value`);
    // multi-line plain scalar continuation
    while (i < lines.length && !isBlank(lines[i]) && indentOf(lines[i]) > parentIndent && !/^\s*-\s/.test(lines[i]) ) {
      const cont = stripComment(lines[i].trim());
      if (/^[^\s:]+:(\s|$)/.test(cont)) break;
      if (/: /.test(cont)) throw new FrontmatterError(`${ctx}:${i + 1}: continuation line contains ": " — quote the value`);
      plain += ' ' + cont;
      i++;
    }
    return coercePlain(plain.trim());
  }

  function parseBlock(indent) {
    skipBlank();
    if (i >= lines.length) return null;
    const first = lines[i];
    const ind = indentOf(first);
    if (ind < indent) return null;
    if (/^\s*-(\s|$)/.test(first)) return parseSeq(ind);
    const t = first.trim();
    const looksLikeKey = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"][^:#]*?)\s*:(\s|$)/.test(t);
    if (!looksLikeKey) {
      // Indented scalar on the following line(s), e.g. "description:\n  some text\n  more text"
      const lineNo = i;
      i++;
      return parseScalarValue(t, indent - 1, lineNo);
    }
    return parseMap(ind);
  }

  function parseSeq(indent) {
    const arr = [];
    while (true) {
      skipBlank();
      if (i >= lines.length) break;
      const l = lines[i];
      const ind = indentOf(l);
      if (ind < indent) break;
      if (ind > indent) throw new FrontmatterError(`${ctx}:${i + 1}: bad indentation in sequence`);
      const m = l.match(/^\s*-(?:\s+(.*))?$/);
      if (!m) break;
      const lineNo = i;
      i++;
      const rest = (m[1] || '').trim();
      if (!rest) { arr.push(parseBlock(indent + 1)); continue; }
      if (/^[^\s"'{\[][^:]*:(\s|$)/.test(rest) && !/^https?:/.test(rest)) {
        // "- key: value" starts an inline mapping item
        const sub = {};
        const km = rest.match(/^([^:]+):\s*(.*)$/);
        sub[km[1].trim()] = km[2] ? parseScalarValue(km[2], indent + 1, lineNo) : parseBlock(indent + 2);
        const more = parseMap(indent + 2, true);
        if (more) Object.assign(sub, more);
        arr.push(sub);
        continue;
      }
      arr.push(parseScalarValue(rest, indent, lineNo));
    }
    return arr;
  }

  function parseMap(indent, optional = false) {
    const obj = {};
    let any = false;
    while (true) {
      skipBlank();
      if (i >= lines.length) break;
      const l = lines[i];
      const ind = indentOf(l);
      if (ind < indent) break;
      if (ind > indent) throw new FrontmatterError(`${ctx}:${i + 1}: unexpected indentation`);
      const m = l.match(/^\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"][^:#]*?)\s*:(?:\s+(.*)|\s*)$/);
      if (!m) {
        if (optional && !any) return null;
        throw new FrontmatterError(`${ctx}:${i + 1}: cannot parse line: ${JSON.stringify(l.slice(0, 120))}`);
      }
      const key = m[1].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
      if (Object.prototype.hasOwnProperty.call(obj, key)) throw new FrontmatterError(`${ctx}:${i + 1}: duplicate key "${key}"`);
      const lineNo = i;
      i++;
      any = true;
      const rest = m[2] !== undefined ? stripComment(m[2]).trim() === '' && m[2].trim().startsWith('#') ? '' : m[2] : '';
      if (rest && rest.trim()) obj[key] = parseScalarValue(rest, indent, lineNo);
      else {
        skipBlank();
        if (i < lines.length && indentOf(lines[i]) > indent) obj[key] = parseBlock(indent + 1);
        else if (i < lines.length && indentOf(lines[i]) === indent && /^\s*-(\s|$)/.test(lines[i])) obj[key] = parseSeq(indent);
        else obj[key] = null;
      }
    }
    return obj;
  }

  skipBlank();
  if (i >= lines.length) return {};
  const result = parseMap(0);
  skipBlank();
  if (i < lines.length) throw new FrontmatterError(`${ctx}:${i + 1}: trailing content not parsed: ${JSON.stringify(lines[i].slice(0, 80))}`);
  return result;
}

export function parseSkillFile(text, ctx = 'SKILL.md') {
  const { hasFrontmatter, yaml, body, raw } = splitFrontmatter(text);
  if (!hasFrontmatter) return { hasFrontmatter, data: {}, body, raw };
  return { hasFrontmatter, data: parseYamlSubset(yaml, ctx), body, raw };
}

// Serialize a flat-ish frontmatter object back to YAML deterministically.
export function quoteIfNeeded(v) {
  if (typeof v !== 'string') return String(v);
  if (v === '' || /^\s|\s$/.test(v) || /^[\[\]{},&*!|>'"%@`#?:-]/.test(v) || /: |\s#|:$/.test(v) ||
      /^(true|false|null|yes|no|on|off|~)$/i.test(v) || /^-?\d+(\.\d+)?$/.test(v) || /\n/.test(v)) {
    return JSON.stringify(v);
  }
  return v;
}

export function dumpFrontmatter(obj) {
  const out = ['---'];
  const emit = (k, v, pad) => {
    if (Array.isArray(v)) {
      out.push(`${pad}${k}:`);
      for (const item of v) out.push(`${pad}  - ${quoteIfNeeded(item)}`);
    } else if (v && typeof v === 'object') {
      out.push(`${pad}${k}:`);
      for (const [k2, v2] of Object.entries(v)) emit(k2, v2, pad + '  ');
    } else out.push(`${pad}${k}: ${quoteIfNeeded(v)}`);
  };
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) emit(k, v, '');
  out.push('---');
  return out.join('\n');
}
