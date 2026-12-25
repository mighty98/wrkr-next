// An edit from the model is used only if it parses and stays inside its plan:
//   - every changed line is inside a planned range, inside a window of source
//     the model was shown;
//   - the file still parses (TypeScript's parser for scripts, tag balance for
//     templates, brace balance for CSS, JSON.parse for JSON), no worse than before;
//   - no visible text is added or removed, tags keep their names (headings
//     may change level, a container may become <main>), and existing
//     attributes change only if they are accessibility attributes (or style
//     and class, for the style rules);
//   - with an i18n function in the repo, new text goes through it.
// The result is the minimal character edit, in fix/plan.js's edit format.
import { readFileSync } from 'node:fs';
import { readTag } from '../source.js';
import { parseColor, ratio, sameTint } from '../color.js';
import { ours, own } from '../../engine/secrets/index.js';

const A11Y_ATTRS = /^(aria-[\w-]+|alt|role|for|htmlFor|id|tabindex|tabIndex|lang|title|autocomplete|autoComplete|scope|headers|type|i18n(-[\w-]+)?|focusable)$/;
const STYLE_ATTRS = /^(style|class|className|sx)$/;
const TEXT_ATTRS = /^(aria-label|aria-description|alt|title|placeholder)$/;
const STYLE_FAMILIES = new Set(['contrast', 'target', 'focus']);

let ts;
async function typescript() {
  if (ts === undefined) { try { ts = (await import('typescript')).default; } catch { ts = null; } }
  return ts;
}

function lineStarts(text) {
  const s = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') s.push(i + 1);
  return s;
}

// Problems a parser reports for a file of this kind (a count; lower is better).
async function parseProblems(rel, text) {
  const ext = /\.([\w]+)$/.exec(rel)?.[1]?.toLowerCase() ?? '';
  if (ext === 'json') { try { JSON.parse(text); return 0; } catch { return 1; } }
  if (/^(css|scss|less|sass)$/.test(ext)) return Math.abs(count(text, '{') - count(text, '}'));
  const t = await typescript();
  const scriptProblems = (code, kind) => {
    if (!t) return Math.abs(count(code, '{') - count(code, '}')) + Math.abs(count(code, '(') - count(code, ')'));
    return t.createSourceFile(`x.${kind}`, code, t.ScriptTarget.Latest, false, kind === 'tsx' ? t.ScriptKind.TSX : t.ScriptKind.TS).parseDiagnostics.length;
  };
  if (/^(jsx|tsx|js|mjs|cjs|ts|mts)$/.test(ext)) return scriptProblems(text, /^(ts|mts)$/.test(ext) ? 'ts' : 'tsx');
  let n = 0;
  if (/^(vue|svelte)$/.test(ext)) for (const m of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) n += scriptProblems(m[1], /lang=["']ts/.test(m[0]) ? 'ts' : 'tsx');
  return n;
}
const count = (s, c) => s.split(c).length - 1;

// Opening (not self-closing) minus closing tags, per name: unbalanced edits change this.
function tagBalance(text) {
  const b = new Map();
  for (let i = text.indexOf('<'); i >= 0; i = text.indexOf('<', i + 1)) {
    const t = readTag(text, i);
    if (t && !t.selfClosing && !/^(input|img|br|hr|meta|link|area|base|col|embed|source|track|wbr|param)$/i.test(t.name)) b.set(t.name, (b.get(t.name) ?? 0) + 1);
    const c = /^<\/([A-Za-z][\w.:-]*)\s*>/.exec(text.slice(i, i + 80));
    if (c) b.set(c[1], (b.get(c[1]) ?? 0) - 1);
  }
  return b;
}
const sameBalance = (a, b) => [...new Set([...a.keys(), ...b.keys()])].every((k) => (a.get(k) ?? 0) === (b.get(k) ?? 0));

function tagsIn(text) {
  const out = [];
  for (let i = text.indexOf('<'); i >= 0; i = text.indexOf('<', i + 1)) { const t = readTag(text, i); if (t) out.push(t); }
  return out;
}
// Text a sighted user reads: markup minus tags, {expressions} and {{ }}.
function visibleWords(text) {
  let s = text;
  for (const t of tagsIn(text).reverse()) s = s.slice(0, t.start) + ' ' + s.slice(t.end);
  s = s.replace(/<\/[\w.:-]+\s*>/g, ' ').replace(/\{\{[\s\S]*?\}\}/g, ' ').replace(/\{[^{}]*\}/g, ' ').replace(/\/\/.*$/gm, ' ');
  return s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
}
const attrKey = (a) => a.name ?? a.raw;
// Lines of a file with the tags they begin or end in: one attribute on a line of its own is no text, and what it belongs to
// says whether it may change.
function wholeTags(text, from, to) {
  let a = from, b = to;
  for (let i = text.lastIndexOf('<', from - 1); i >= 0 && i > from - 4000; i = i ? text.lastIndexOf('<', i - 1) : -1) { const t = readTag(text, i); if (t && t.end > from) a = i; }
  for (let i = text.lastIndexOf('<', to - 1); i >= a; i = i ? text.lastIndexOf('<', i - 1) : -1) { const t = readTag(text, i); if (t && t.end > b) b = t.end; }
  return text.slice(a, b);
}

function checkMarkup(oldText, newText, { family, conv }) {
  const ow = visibleWords(oldText), nw = visibleWords(newText);
  const srOnly = conv.srOnly && newText.includes(conv.srOnly.replace(/^MUI /, ''));
  if (ow.join(' ') !== nw.join(' ') && !(srOnly && ow.every((w) => nw.includes(w)))) return ours`it changes visible text ("${ow.join(' ').slice(0, 60)}" -> "${nw.join(' ').slice(0, 60)}")`;
  const ot = tagsIn(oldText), nt = tagsIn(newText);
  // Pair tags in order; tags left over in the new text are additions, and
  // only label/helper elements may be added.
  const pairs = [];
  let j = 0;
  for (const b of nt) {
    const a = ot[j];
    if (a && (b.name === a.name || sameRole(a.name, b.name))) { pairs.push([a, b]); j++; } else if (!/^(label|span|main|title|VisuallyHidden)$/.test(b.name)) return ours`it adds a <${b.name}> element`;
  }
  if (j < ot.length) return ours`it removes or renames <${ot[j].name}>`;
  for (const [a, b] of pairs) {
    const na = new Map(b.attrs.map((x) => [attrKey(x), x]));
    for (const x of a.attrs) {
      const k = attrKey(x);
      const y = na.get(k);
      const allowed = (x.name && A11Y_ATTRS.test(x.name)) || (STYLE_FAMILIES.has(family) && x.name && STYLE_ATTRS.test(x.name));
      if (!y && !allowed) return ours`it removes \`${x.raw}\``;
      if (y && y.raw !== x.raw && !allowed) return ours`it changes \`${x.raw}\` to \`${y.raw}\``;
    }
    if (conv.i18n) for (const y of b.attrs) {
      const x = a.attrs.find((z) => attrKey(z) === attrKey(y));
      if (y.name && TEXT_ATTRS.test(y.name) && !y.bound && y.value?.trim() && (!x || x.raw !== y.raw)) return ours`it adds the literal ${y.name}="${y.value}" but this repo puts text through ${conv.i18n.fn}`;
    }
  }
  return null;
}
// The same check on an edit given as offsets (a fix memory template applied to a file).
export function colourProblemOf(edit) {
  const text = readFileSync(edit.file, 'utf8');
  const a = text.lastIndexOf('\n', edit.start - 1) + 1;
  let b = text.indexOf('\n', edit.end);
  if (b < 0) b = text.length;
  const strip = (s) => s.replace(/\r/g, '');
  return checkColours(strip(text.slice(a, b)), strip(text.slice(a, edit.start) + edit.text + text.slice(edit.end, b)));
}

// Contrast fixes use the app's tokens: no inline style colour, no bare colour
// literal in a rule (a new token's definition is the one place for one), no
// new value for an existing token.
function checkColours(oldText, newText) {
  const had = new Set(oldText.split('\n').map((l) => l.trim()));
  const added = newText.split('\n').filter((l) => !had.has(l.trim()));
  const defs = (s) => new Map([...s.matchAll(/(--[\w-]+)\s*:\s*([^;}\n]+)/g)].map((m) => [m[1], m[2].trim()]));
  const before = defs(oldText);
  for (const [k, v] of defs(newText)) if (before.has(k) && before.get(k) !== v) return ours`it gives the existing token ${k} a new value (it changes every use)`;
  for (const l of added) {
    if (/^\s*--/.test(l)) continue;
    if (/\bstyle\s*=\s*["'{][^"'}]*color|\[style\.color\]|\bcolor\s*:\s*['"]/i.test(l)) return ours('it sets the colour in an inline style; use a token in a rule');
    const m = /(?:^|[\s;{])(?:color|background-color|fill)\s*:\s*([^;}]+)/i.exec(l);
    if (m && !/^\s*var\(/.test(m[1]) && /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\(/i.test(m[1])) return ours`it writes the colour literal "${m[1].trim()}" in a rule; use a token (or define one in the theme block)`;
  }
  return null;
}

// A fix memory template's edit held to the block rule above (templates
// learned before it: run 3's tagline rule split :root, and came back from
// memory in slot 71).
export function blockProblemOf(edit) {
  if (!/\.(css|scss|less|sass|vue|svelte)$/.test(edit.file)) return null;
  const text = readFileSync(edit.file, 'utf8');
  const a = text.lastIndexOf('\n', edit.start - 1) + 1;
  let b = text.indexOf('\n', edit.end);
  if (b < 0) b = text.length;
  return lowestDepth(text.slice(a, edit.start) + edit.text + text.slice(edit.end, b)) < lowestDepth(text.slice(a, b)) ? 'it closes the block it is in to insert a rule' : null;
}

// Before any scan: the planned set composed per file (every edit taken so far
// and this task's), and the lines this task changes read in it:
//   - every var(--token) there is defined somewhere, or was already used in
//     the file (vue3 slot 71: one task's "light" -> "muted-strong" and
//     another's "-strong" after "light" composed var(--text-muted-strong-strong));
//   - for a contrast fix, each link inside the element stays apart from the
//     new text colour (3:1, or underlined; WCAG 1.4.1), the colour resolved
//     through the tokens, when it was apart before.
// `known`: token -> value defined anywhere in the sources; `links`: the probe's
// { text, links: [{ name, color, underline }] }. Returns why, or null.
export function plannedProblem(all, mine, { known = new Map(), links = null } = {}) {
  const files = new Map();
  for (const e of all) files.set(e.file, [...(files.get(e.file) ?? []), e]);
  const composed = new Map(), original = new Map();
  for (const [file, es] of files) {
    const t = readFileSync(file, 'utf8');
    original.set(file, t);
    let c = t;
    for (const e of [...es].sort((x, y) => y.start - x.start || y.end - x.end)) c = c.slice(0, e.start) + e.text + c.slice(e.end);
    composed.set(file, c);
  }
  const defs = new Map(known);
  for (const c of composed.values()) for (const m of c.matchAll(/(--[\w-]+)\s*:\s*([^;}\n]+)/g)) defs.set(m[1], m[2].trim());
  const resolve = (v, n = 0) => {
    const m = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/.exec(v.trim());
    if (!m) return parseColor(v);
    return n > 5 ? null : defs.has(m[1]) ? resolve(defs.get(m[1]), n + 1) : m[2] ? resolve(m[2], n + 1) : null;
  };
  for (const e of mine) {
    const c = composed.get(e.file), t = original.get(e.file);
    if (c == null) continue;
    // (Where this edit landed in the composed text: shifted by the edits before it.)
    const at = e.start + (files.get(e.file) ?? []).filter((x) => x !== e && x.end <= e.start && !(x.start === e.start && x.end === e.end)).reduce((n, x) => n + x.text.length - (x.end - x.start), 0);
    const a = c.lastIndexOf('\n', at - 1) + 1;
    let b = c.indexOf('\n', at + e.text.length);
    if (b < 0) b = c.length;
    const lines = c.slice(a, b);
    for (const m of lines.matchAll(/var\(\s*(--[\w-]+)/g)) if (!defs.has(m[1]) && !t.includes(m[1])) return ours`the planned set uses ${m[1]}, defined nowhere (two edits composed a token name)`;
    if (links?.links?.length) {
      const decl = /(?:^|[\s;{])color\s*:\s*([^;}\n]+)/i.exec(lines);
      const now = decl && resolve(decl[1].replace(/\s*!important\s*$/, ''));
      const was = parseColor(links.text);
      if (now && was) for (const l of links.links) {
        const lc = parseColor(l.color);
        if (!lc || l.underline || ratio(was, lc) < 3) continue;
        const r = ratio(now, lc);
        if (r < 3) return ours`with the new text colour the link "${l.name}" is apart from its text by ${own(r.toFixed(2))}:1 only (3:1 needed, or an underline)`;
      }
    }
  }
  return null;
}

// The text colour a contrast fix ends with: { was, now, same }. same: it is the old one lighter or darker; 'grey turned green'
// passes every check and is another design. `now` is null when the edit does not say it plainly.
export function newColour(edits, was, known = new Map()) {
  const old = parseColor(was), text = edits.map((e) => e.newLines ?? e.text).join('\n'), defs = new Map([...known, ...[...text.matchAll(/(--[\w-]+)\s*:\s*([^;}\n]+)/g)].map((m) => [m[1], m[2].trim()])]);
  const value = (v, n = 0) => { const m = /^var\(\s*(--[\w-]+)/.exec(v); return !m ? v : n < 9 && defs.has(m[1]) ? value(defs.get(m[1]), n + 1) : null; };
  const set = [...text.matchAll(/(?:^|[\s;{"'])color\s*[:=]\s*["']?([^;}"'\n]+)/g)].map((m) => value(m[1].replace(/!important/, '').trim())), now = set.map((v) => v && parseColor(v));
  return { was, now: set.find(Boolean) ?? null, same: !!(old && now.length && now.every((c) => c && sameTint(old, c))) };
}

// The lowest brace depth reached reading the text (below 0: it closes a block opened before it).
function lowestDepth(text) {
  let d = 0, low = 0;
  for (const ch of text) { if (ch === '{') d++; else if (ch === '}') low = Math.min(low, --d); }
  return low;
}

// Edits from separate tasks may each define the same new token: keep the first
// definition and drop the repeats. A token defined twice with different values
// is a conflict (returned, the later edit is not used). `uses`: the earlier
// edits whose definitions the kept edits now rely on.
export function dropRepeatedTokens(edits, taken) {
  const defs = new Map(), by = new Map();
  for (const x of taken) for (const m of x.text.matchAll(/(--[\w-]+)\s*:\s*([^;}\n]+)/g)) { defs.set(`${x.rel}\0${m[1]}`, m[2].trim()); by.set(`${x.rel}\0${m[1]}`, x); }
  const out = [], uses = new Set(), renames = new Map();
  // (A new token with the value of one another fix just added is that token:
  // --text-light-strong and --text-muted-strong, both #757575, in slot 77.)
  const sameValue = (rel, name, v) => [...by.keys()].map((k) => k.split('\0')).find(([r, n]) => r === rel && n !== name && defs.get(`${r}\0${n}`)?.toLowerCase() === v.toLowerCase())?.[1];
  for (const e of edits) {
    const lines = e.text.split('\n');
    const keep = [];
    for (const l of lines) {
      const m = /^\s*(--[\w-]+)\s*:\s*([^;}\n]+);?\s*$/.exec(l);
      const had = m ? defs.get(`${e.rel}\0${m[1]}`) : undefined;
      if (had !== undefined) {
        if (had !== m[2].trim()) return { conflict: ours`it defines ${m[1]} as ${m[2].trim()}, another fix as ${had}` };
        if (by.has(`${e.rel}\0${m[1]}`)) uses.add(by.get(`${e.rel}\0${m[1]}`));
        continue;
      }
      const twin = m && sameValue(e.rel, m[1], m[2].trim());
      if (twin) { renames.set(m[1], twin); uses.add(by.get(`${e.rel}\0${twin}`)); continue; }
      keep.push(l);
    }
    const text = keep.join('\n');
    for (const m of text.matchAll(/(--[\w-]+)\s*:\s*([^;}\n]+)/g)) defs.set(`${e.rel}\0${m[1]}`, m[2].trim());
    if (text === e.text) out.push(e);
    else if (text.trim() || e.end > e.start) out.push({ ...e, text });
  }
  // Uses of a renamed token: the edit becomes its whole line, renamed (an edit
  // is a minimal change, "-strong" inserted, which a rename cannot be applied to).
  if (renames.size) for (const [i, e] of out.entries()) {
    if (!e.file) continue;
    const t = readFileSync(e.file, 'utf8');
    const a = t.lastIndexOf('\n', e.start - 1) + 1;
    let b = t.indexOf('\n', e.end);
    if (b < 0) b = t.length;
    const line = t.slice(a, e.start) + e.text + t.slice(e.end, b);
    let renamed = line;
    for (const [from, to] of renames) renamed = renamed.replace(new RegExp(ours`${from}(?![\\w-])`, 'g'), to);
    if (renamed !== line) out[i] = { ...e, start: a, end: b, text: renamed };
  }
  return { edits: out, uses: [...uses].filter((x) => !out.includes(x)) };
}

const sameRole =(a, b) => (/^h[1-6]$/.test(a) && /^(h[1-6]|p|div)$/.test(b)) || (/^(div|section|article)$/.test(a) && b === 'main');

// changes: [{ file (rel), startLine, endLine, replacement }]; sites: the plan;
// windows: [{ rel, file, from, to }] the model was shown.
export async function validateChange(changes, sites, windows, { family, conv }) {
  if (!changes.length) return { ok: false, why: ours('the answer has no edit') };
  const byFile = new Map();
  for (const c of changes) {
    const w = windows.find((x) => x.rel === c.file && c.startLine >= x.from && c.endLine <= x.to);
    if (!w) return { ok: false, why: ours`${c.file} lines ${own(c.startLine)}-${own(c.endLine)} are outside the source it was shown` };
    if (!sites.some((s) => s.file === c.file && c.startLine >= s.startLine && c.endLine <= s.endLine)) return { ok: false, why: ours`${c.file} lines ${own(c.startLine)}-${own(c.endLine)} are outside its plan` };
    if (c.endLine < c.startLine) return { ok: false, why: ours('an edit ends before it starts') };
    byFile.set(c.file, [...(byFile.get(c.file) ?? []), { ...c, abs: w.file }]);
  }
  const edits = [];
  for (const [rel, list] of byFile) {
    const file = list[0].abs;
    const text = readFileSync(file, 'utf8');
    const starts = lineStarts(text);
    const sorted = [...list].sort((a, b) => a.startLine - b.startLine);
    for (let i = 1; i < sorted.length; i++) if (sorted[i].startLine <= sorted[i - 1].endLine) return { ok: false, why: ours`two edits overlap in ${rel}` };
    let next = text;
    const local = [];
    for (const c of [...sorted].reverse()) {
      const s = starts[c.startLine - 1];
      const e = c.endLine < starts.length ? starts[c.endLine] - 1 : text.length; // before the newline
      const oldLines = text.slice(s, e).replace(/\r$/, '');
      const repl = c.replacement.replace(/\r?\n$/, '');
      if (repl === oldLines) continue;
      // Minimal edit: drop the common prefix and suffix.
      let p = 0;
      while (p < oldLines.length && p < repl.length && oldLines[p] === repl[p]) p++;
      let q = 0;
      while (q < oldLines.length - p && q < repl.length - p && oldLines[oldLines.length - 1 - q] === repl[repl.length - 1 - q]) q++;
      const edit = { file, rel, start: s + p, end: s + oldLines.length - q, text: repl.slice(p, repl.length - q), oldLines, newLines: repl, line: c.startLine };
      // A new rule goes after the block it is in, not inside it by closing
      // and reopening it (a rule dropped into :root splits the theme in two).
      if ((family === 'contrast' || /\.(css|scss|less|sass)$/.test(rel)) && lowestDepth(repl) < lowestDepth(oldLines)) return { ok: false, why: ours`${rel}:${own(c.startLine)}: it closes the block it is in to insert a rule; add a new rule after the block` };
      if (family === 'contrast') {
        const why = checkColours(oldLines, repl);
        if (why) return { ok: false, why: ours`${rel}:${own(c.startLine)}: ${why}` };
      }
      if (!/\.(css|scss|less|sass|json|ya?ml)$/.test(rel)) {
        const why = checkMarkup(wholeTags(text, s, e), wholeTags(text.slice(0, s) + repl + text.slice(e), s, s + repl.length), { family, conv });
        if (why) return { ok: false, why: ours`${rel}:${own(c.startLine)}: ${why}` };
      }
      next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
      local.push(edit);
    }
    if (!local.length) continue;
    if (await parseProblems(rel, next) > await parseProblems(rel, text)) return { ok: false, why: ours`${rel} no longer parses after the edit` };
    if (!/\.(css|scss|less|sass|json|ya?ml|[cm]?[jt]sx?)$/.test(rel) && !sameBalance(tagBalance(text), tagBalance(next))) return { ok: false, why: ours`${rel}: the edit leaves tags unbalanced` };
    edits.push(...local);
  }
  if (!edits.length) return { ok: false, why: ours('the edit changes nothing') };
  return { ok: true, edits };
}
