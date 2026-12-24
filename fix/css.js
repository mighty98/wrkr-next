// Just enough CSS reading to patch styles in place: rules with their
// selector, body offsets and declarations (property, value, offsets), from
// stylesheets and from <style> blocks of HTML, Vue and Svelte files. Nested
// rules (SCSS, @media) are read too; their selector is the innermost one.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

export function readRules(css, base = 0) {
  // Comments blanked to spaces so offsets stay true.
  const src = css.replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length));
  const rules = [];
  const stack = [];
  let segStart = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") { const k = src.indexOf(c, i + 1); if (k > 0) i = k; continue; }
    if (c === '{') {
      stack.push({ selector: src.slice(segStart, i).trim(), selStart: base + segStart + (src.slice(segStart, i).length - src.slice(segStart, i).trimStart().length), open: base + i, inner: [] });
      segStart = i + 1;
    } else if (c === '}') {
      const r = stack.pop();
      if (!r) continue;
      r.close = base + i;
      r.decls = readDecls(src, r.open - base + 1, i, base);
      if (!r.selector.startsWith('@')) rules.push(r);
      segStart = i + 1;
    } else if (c === ';') segStart = i + 1;
  }
  return rules;
}

// Declarations directly inside a rule body (nested rule bodies skipped).
function readDecls(src, from, to, base) {
  const out = [];
  let depth = 0, start = from;
  for (let i = from; i <= to; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}' && depth > 0) { depth--; start = i + 1; continue; }
    if (depth) continue;
    if (c === ';' || i === to) {
      const part = src.slice(start, i);
      const m = /^(\s*)([-\w]+)\s*:\s*([\s\S]*?)\s*$/.exec(part);
      if (m && !part.includes('{')) {
        const pStart = start + m[1].length;
        const vOff = part.indexOf(':') + 1;
        const lead = part.slice(vOff).length - part.slice(vOff).trimStart().length;
        out.push({ prop: m[2].toLowerCase(), value: m[3], start: base + pStart, vStart: base + start + vOff + lead, vEnd: base + start + vOff + lead + m[3].length, end: base + i });
      }
      start = i + 1;
    }
  }
  return out;
}

// Every stylesheet the app has: style files, and <style> blocks in templates.
export function styleSheets(root, styleFiles, templateFiles) {
  const sheets = [];
  for (const file of styleFiles) {
    const text = readFileSync(file, 'utf8');
    sheets.push({ file, rel: rel(root, file), text, rules: readRules(text) });
  }
  for (const { file, text } of templateFiles) {
    const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
    for (let m; (m = re.exec(text));) {
      const at = m.index + m[0].indexOf('>') + 1;
      sheets.push({ file, rel: rel(root, file), text, rules: readRules(m[1], at), inline: true, scoped: /\bscoped\b/.test(m[0].slice(0, m[0].indexOf('>'))) });
    }
    if (/\.[cm]?[jt]sx?$/.test(file)) for (const b of cssInJs(text)) sheets.push({ file, rel: rel(root, file), text, rules: b.rules, inline: true, cssInJs: true });
  }
  return sheets;
}

// CSS-in-JS tagged templates (styled-components, Emotion, Linaria):
// styled.p`…`, styled(Link)`…`, styled.a.attrs(…)`…`, css`…`,
// createGlobalStyle`…`. Interpolations are blanked to spaces (offsets stay
// true), so a value computed from props or a theme is never a written colour.
// The template's own declarations form one rule with selector `&`: it styles
// the component it creates, which no selector names.
const TAG = /\b(?:styled(?:\.[\w$]+|\((?:[^()]|\([^()]*\))*\))(?:\.attrs\((?:[^()]|\([^()]*\))*\))?|css|createGlobalStyle|injectGlobal)\s*`/g;
export function cssInJs(text) {
  const out = [];
  for (let m; (m = TAG.exec(text));) {
    const start = m.index + m[0].length;
    let i = start, body = '';
    while (i < text.length && text[i] !== '`') {
      if (text[i] === '\\') { body += '  '; i += 2; continue; }
      if (text[i] === '$' && text[i + 1] === '{') {
        let depth = 0, j = i + 1;
        for (; j < text.length; j++) { if (text[j] === '{') depth++; else if (text[j] === '}' && --depth === 0) break; }
        body += ' '.repeat(j + 1 - i);
        i = j + 1;
        continue;
      }
      body += text[i++];
    }
    TAG.lastIndex = i + 1;
    const rules = readRules(body, start);
    const decls = readDecls(body, 0, body.length, start);
    if (decls.length) rules.push({ selector: '&', selStart: start, open: start - 1, close: i, decls });
    out.push({ start, end: i, rules });
  }
  return out;
}

const rel = (root, f) => relative(root, f).replace(/\\/g, '/');

// Does a selector (one compound list) plausibly target this element? Only
// the last compound of each complex selector is compared, against the
// element's tag, id and classes; pseudo-classes are ignored.
export function selectorTargets(selector, el) {
  return selector.split(',').some((part) => {
    const last = part.trim().split(/\s*[\s>+~]\s*/).pop() ?? '';
    const compound = last.replace(/::?[\w-]+(\([^)]*\))?/g, '');
    if (!compound || compound === '*') return last.includes(':') || compound === '*';
    const tag = /^[a-zA-Z][\w-]*/.exec(compound)?.[0];
    if (tag && tag.toLowerCase() !== el.tag) return false;
    const classes = [...compound.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
    if (classes.some((c) => !el.classes.includes(c))) return false;
    const id = /#([\w-]+)/.exec(compound)?.[1];
    if (id && id !== el.id) return false;
    return Boolean(tag || classes.length || id);
  });
}
