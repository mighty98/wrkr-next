// Finding -> source: find the tag in the repository's source that renders a
// finding's element. Works on template text, so one scanner covers plain
// HTML, JSX/TSX, Vue SFC templates, Svelte and Angular templates:
//   - every `<tag ...>` in a source file is read with its attributes
//     (quoted values, JSX/Svelte `{…}` expressions, Vue `:x`/`v-bind:x`,
//     Angular `[x]`/`[attr.x]`, Svelte `bind:x` are told apart: static values
//     can be compared, bound ones only by name);
//   - each candidate is scored against the rendered element as Chrome
//     produced it (tag, attribute names and values, first text);
//   - a unique best candidate is "mapped"; candidates that score the same in
//     different places are "ambiguous" and every one is listed, never one
//     picked; nothing that agrees is "unmapped".
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, extname, basename } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', '.wrkr', 'dist', 'build', 'out', 'coverage', '.svelte-kit', '.angular', '.next', '.nuxt', '.output', '.cache', 'wrkr-report', 'wrkr-fix', '.vite', 'vendor']);
// wrkr fix marks its output directory (wherever --out puts it, e.g. inside
// the repository in the GitHub Action): the working copies in it are not
// source, and reading them would make every tag ambiguous.
export const OUTPUT_MARK = '.wrkr-output';
export const isOutputDir = (p) => existsSync(join(p, OUTPUT_MARK));
const TEMPLATE_EXT = new Set(['.html', '.htm', '.jsx', '.tsx', '.js', '.ts', '.mjs', '.vue', '.svelte', '.astro']);
const STYLE_EXT = new Set(['.css', '.scss', '.sass', '.less', '.pcss']);
// Files longer per line than this are generated (bundles, minified vendor code).
const MINIFIED_LINE = 1000;
const MAX_FILE_BYTES = 512 * 1024;

export function listSources(root) {
  const templates = [], styles = [];
  const walk = (dir) => {
    let names;
    try { names = readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (n.startsWith('.') && n !== '.storybook') continue;
      const p = join(dir, n);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (!SKIP_DIRS.has(n) && !isOutputDir(p)) walk(p); continue; }
      if (st.size > MAX_FILE_BYTES) continue;
      const ext = extname(n).toLowerCase();
      if (TEMPLATE_EXT.has(ext)) templates.push(p);
      else if (STYLE_EXT.has(ext)) styles.push(p);
    }
  };
  walk(root);
  return { templates, styles };
}

export const fileKind = (file) => {
  const ext = extname(file).toLowerCase();
  if (ext === '.vue') return 'vue';
  if (ext === '.svelte') return 'svelte';
  if (ext === '.jsx' || ext === '.tsx' || ext === '.js' || ext === '.mjs' || ext === '.ts') return 'jsx';
  if (/\.component\.html$/i.test(file)) return 'angular';
  return 'html';
};

const isGenerated = (text) => text.split('\n', 50).some((l) => l.length > MINIFIED_LINE);

// Read one opening tag starting at `<` (index i). Returns null when this is
// not a tag (a comparison in code, a closing tag, a comment).
export function readTag(text, i) {
  const m = /^<([A-Za-z][\w.:-]*)/.exec(text.slice(i, i + 64));
  if (!m) return null;
  const name = m[1];
  let j = i + m[0].length;
  const attrs = [];
  const n = text.length;
  while (j < n) {
    while (j < n && /\s/.test(text[j])) j++;
    if (text[j] === '>') return { name, start: i, nameEnd: i + m[0].length, end: j + 1, selfClosing: false, attrs };
    if (text[j] === '/' && text[j + 1] === '>') return { name, start: i, nameEnd: i + m[0].length, end: j + 2, selfClosing: true, attrs };
    // JSX spread or Svelte shorthand: {…}
    if (text[j] === '{') {
      const k = matchBrace(text, j);
      if (k < 0) return null;
      attrs.push({ raw: text.slice(j, k + 1), name: null, start: j, end: k + 1, dynamic: true });
      j = k + 1;
      continue;
    }
    const an = /^[^\s=/>"'{}]+/.exec(text.slice(j, j + 200));
    if (!an) return null;
    const aStart = j;
    j += an[0].length;
    let value = null, quote = null, dynamic = false, vStart = null, vEnd = null;
    let k = j;
    while (k < n && /[ \t]/.test(text[k])) k++;
    if (text[k] === '=') {
      k++;
      while (k < n && /\s/.test(text[k])) k++;
      if (text[k] === '"' || text[k] === "'" || text[k] === '`') {
        quote = text[k];
        const close = text.indexOf(quote, k + 1);
        if (close < 0) return null;
        vStart = k + 1; vEnd = close;
        value = text.slice(vStart, vEnd);
        j = close + 1;
      } else if (text[k] === '{') {
        const close = matchBrace(text, k);
        if (close < 0) return null;
        vStart = k; vEnd = close + 1;
        value = text.slice(vStart, vEnd);
        dynamic = true;
        j = close + 1;
        // A literal in braces on an HTML attribute (tabIndex={1}, role={"button"}) is static.
        const lit = /^\{\s*(?:(-?\d+(?:\.\d+)?)|"([^"]*)"|'([^']*)')\s*\}$/.exec(value);
        if (lit && /^(tabIndex|tabindex|role|type|id|name|title|alt|href|htmlFor|aria-[\w-]+|colSpan|rowSpan|maxLength)$/.test(an[0])) { value = lit[1] ?? lit[2] ?? lit[3]; dynamic = false; }
      } else {
        const uv = /^[^\s>]+/.exec(text.slice(k, k + 500));
        if (!uv) return null;
        vStart = k; vEnd = k + uv[0].length;
        value = uv[0];
        j = vEnd;
      }
    }
    attrs.push({ ...normalizeAttr(an[0], value, quote, dynamic), raw: text.slice(aStart, j), start: aStart, end: j, vStart, vEnd, quote });
  }
  return null;
}

function matchBrace(text, i) {
  let depth = 0;
  for (let k = i; k < text.length; k++) {
    const c = text[k];
    if (c === '"' || c === "'" || c === '`') {
      const close = text.indexOf(c, k + 1);
      if (close < 0) return -1;
      k = close;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return k;
  }
  return -1;
}

const JSX_NAMES = { className: 'class', htmlFor: 'for', tabIndex: 'tabindex', readOnly: 'readonly', autoComplete: 'autocomplete', autoFocus: 'autofocus', maxLength: 'maxlength', srcSet: 'srcset', crossOrigin: 'crossorigin' };
// Framework-only attributes that never reach the DOM.
const NON_DOM = /^(key|ref|v-(if|else|else-if|for|show|model|slot|html|text|once|cloak|pre|memo)|#.*|@.*|on:.*|use:.*|transition:.*|in:.*|out:.*|animate:.*|let:.*|\(.*\)|\*.*|on[A-Z].*|slot|dangerouslySetInnerHTML|suppressHydrationWarning|children|client:.*|is:.*|set:.*)$/;

function normalizeAttr(raw, value, quote, dynamic) {
  let name = raw, bound = dynamic;
  if (name.startsWith('v-bind:')) { name = name.slice(7); bound = true; } else if (name.startsWith(':')) { name = name.slice(1); bound = true; } else if (/^\[attr\.(.+)\]$/.test(name)) { name = name.slice(6, -1); bound = true; } else if (/^\[(.+)\]$/.test(name)) { name = name.slice(1, -1); bound = true; } else if (name.startsWith('bind:')) { name = name.slice(5); bound = true; }
  name = JSX_NAMES[name] ?? name;
  if (/^on[a-z]+$/.test(name)) return { name, value, bound: true, event: true };
  if (NON_DOM.test(raw)) return { name, value, bound: true, framework: true };
  // Interpolation inside a quoted value (Vue/Angular {{ }}, Svelte/JSX template `{}` or `${}`).
  if (!bound && value != null && /\{\{|\{|\$\{/.test(value) && quote) bound = true;
  return { name: name.toLowerCase().startsWith('aria-') ? name.toLowerCase() : name, value: bound ? null : value, bound };
}

// The rendered element's opening tag and first text, from the evidence excerpt.
export function parseRendered(finding) {
  const ex = finding.evidence?.excerpt ?? '';
  const tag = readTag(ex, 0);
  const attrs = {};
  for (const a of tag?.attrs ?? []) if (a.name) attrs[a.name] = a.value ?? '';
  const after = tag ? ex.slice(tag.end) : '';
  const text = after.replace(/<[^>]*>?/g, ' ').replace(/\s+/g, ' ').trim().replace(/\s*…$/, '').slice(0, 60);
  return { tag: (finding.tag ?? tag?.name ?? '').toLowerCase(), attrs, text, complete: !ex.includes('…') };
}

// Static text at the start of an element in source: its markup after the
// opening tag with tags and expressions removed (nested option labels,
// spans…), up to the first expression, which renders unknown text.
function firstText(text, tag) {
  if (tag.selfClosing) return '';
  const rest = text.slice(tag.end, tag.end + 400).split(/\{/)[0];
  const close = rest.search(new RegExp(`</${tag.name}[\\s>]`, 'i'));
  return (close >= 0 ? rest.slice(0, close) : rest).replace(/<[^>]*>?/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

// Bundlers rename assets (./img/a.gif -> /assets/a-3f9c1d2e.gif): compare
// by file name without content hash.
const assetKey = (v) => {
  const b = basename(String(v).split(/[?#]/)[0]);
  return b.replace(/[-.][A-Za-z0-9_]{8,}(?=\.\w+$)/, '').toLowerCase();
};
const IDENTITY = new Set(['id', 'name', 'type', 'href', 'src', 'for', 'role', 'value', 'action', 'alt', 'title', 'placeholder', 'aria-label', 'color', 'lang']);

// Styled components (styled-components, emotion): `const BuyButton = styled.button` renders a
// <button>; `styled(Base)` renders what Base does. Each definition's position among the file's
// styled calls is what the compiler plugin writes into the class (sc-<file hash>-<position>).
const STYLED = /\b(?:const|let|var)\s+(\w+)\s*=\s*styled(?:\.(\w+)|\(\s*(?:['"](\w+)['"]|([\w.]+))\s*\))/g;
export function styledComponents(files) {
  const defs = new Map();
  for (const { text } of files) {
    const calls = [...text.matchAll(/\bstyled(?:\.(\w+)\s*(?:`|\.attrs|\.withConfig|<)|\()/g)].map((m) => m.index);
    for (const m of text.matchAll(STYLED)) {
      const at = text.indexOf('styled', m.index + m[0].indexOf('='));
      const position = calls.indexOf(at);
      const list = defs.get(m[1]) ?? [];
      list.push({ tag: m[2] ?? m[3] ?? null, base: m[4] ?? null, position: position >= 0 ? position : null });
      defs.set(m[1], list);
    }
  }
  const tagOf = (name, seen = new Set()) => {
    const out = new Set();
    for (const d of defs.get(name) ?? []) {
      if (d.tag) out.add(d.tag.toLowerCase());
      else if (d.base && !seen.has(d.base)) { seen.add(d.base); for (const t of tagOf(d.base.split('.').pop(), seen)) out.add(t); }
    }
    return out;
  };
  return { defs, tagOf };
}

// Library components whose element is known: router links render <a>.
const LIBRARY = { routerlink: 'a', 'router-link': 'a', nuxtlink: 'a', 'nuxt-link': 'a', navlink: 'a', link: 'a', inertialink: 'a', 'inertia-link': 'a' };
const kebab = (n) => n.replace(/([a-z\d])([A-Z])/g, '$1-$2').toLowerCase();

// A component used where an element renders: its own markup's root element (a Vue SFC's
// template root), followed through other components and library links to the HTML tag.
// -> { tag, root: { file, rel, kind, text, tag } } | null
function componentOf(name, components, seen = new Set()) {
  const c = components.get(name) ?? components.get(kebab(name));
  if (!c || seen.has(c.file)) return null;
  seen.add(c.file);
  const root = c.tags[0];
  if (!root) return null;
  const lower = root.name.toLowerCase();
  if (/^[a-z][a-z0-9]*$/.test(root.name)) return { tag: lower, root: { ...c, tag: root } };
  if (LIBRARY[lower]) return { tag: LIBRARY[lower], root: { ...c, tag: root } };
  const inner = componentOf(root.name, components, seen);
  return inner && { tag: inner.tag, root: { ...c, tag: root } };
}

// A component's usage site, scored on positive evidence only: its props are not rendered
// attributes (name="article" becomes aria-label="article" inside), so nothing missing counts.
function scoreUsage(rendered, cand, text) {
  let s = 1;
  const reasons = [];
  const cls = cand.attrs.find((a) => a.name === 'class' && !a.bound);
  if (cls && rendered.attrs.class) {
    const want = new Set(rendered.attrs.class.split(/\s+/).filter(Boolean));
    const hit = cls.value.split(/\s+/).filter((c) => want.has(c)).length;
    if (hit) { s += 2 + hit; reasons.push('class matches'); } else s -= 2;
  }
  for (const a of cand.attrs) {
    if (!a.name || a.bound || a.name === 'class') continue;
    if (rendered.attrs[a.name] != null && rendered.attrs[a.name] === a.value) { s += IDENTITY.has(a.name) ? 4 : 2; reasons.push(`${a.name} matches`); }
  }
  if (rendered.text) {
    const t = firstText(text, cand);
    if (t && (t === rendered.text || rendered.text.startsWith(t) || t.startsWith(rendered.text))) { s += 4; reasons.push('text matches'); } else if (t.length >= 3) s -= 2;
  }
  return { s, reasons };
}

function score(rendered, cand, text, styled, components) {
  let s = 1;
  const reasons = [];
  if (cand.name.toLowerCase() !== rendered.tag && components && /^[A-Z]|-/.test(cand.name) && !cand.name.includes('.')) {
    const comp = componentOf(cand.name, components);
    if (comp?.tag === rendered.tag) {
      const r = scoreUsage(rendered, cand, text);
      return { ...r, reasons: [...r.reasons, `<${cand.name}> renders <${rendered.tag}> (${comp.root.rel})`], component: comp.root };
    }
  }
  if (cand.name.toLowerCase() !== rendered.tag) {
    // <S.BuyButton> / <BuyButton>: a styled component that renders this tag.
    const local = cand.name.split('.').pop();
    if (!styled || !/^[A-Z]/.test(local) || !styled.tagOf(local).has(rendered.tag)) return null;
    // The compiler plugin's class (sc-<file>-<position>, one per styled layer) names the
    // definition that rendered it: a matching position is strong evidence, none is a different component.
    const pos = [...(rendered.attrs.class ?? '').matchAll(/(?:^|\s)(?:[\w-]*-)?sc-[a-z0-9]+-(\d+)(?=\s|$)/gi)].map((x) => Number(x[1]));
    if (pos.length) {
      const hit = styled.defs.get(local).find((d) => pos.includes(d.position));
      if (hit) { s += 3; reasons.push(`styled component ${local} (position ${hit.position} in its file)`); } else s -= 4;
    }
  }
  const src = new Map(cand.attrs.filter((a) => a.name && !a.event && !a.framework).map((a) => [a.name.toLowerCase(), a]));
  const renderedNames = new Set(Object.keys(rendered.attrs).map((k) => k.toLowerCase()));
  for (const [rawName, value] of Object.entries(rendered.attrs)) {
    const name = rawName.toLowerCase();
    if (name.startsWith('data-v-') || name.startsWith('_ng') || name.startsWith('ng-') || name === 'style') continue;
    const a = src.get(name);
    if (!a) {
      // Class names added by CSS-in-JS/scoped styles are noise; others count a little.
      if (name !== 'class' && IDENTITY.has(name)) s -= 1;
      continue;
    }
    if (a.bound) { s += 1; continue; }
    if (name === 'class') {
      const want = new Set(value.split(/\s+/).filter(Boolean));
      const have = (a.value ?? '').split(/\s+/).filter(Boolean);
      const hit = have.filter((c) => want.has(c)).length;
      s += hit ? 2 + hit : -2;
      continue;
    }
    if (name === 'src' || name === 'href') {
      if (a.value === value || assetKey(a.value) === assetKey(value) || value.endsWith(a.value.replace(/^\.?\//, ''))) { s += 4; reasons.push(`${name} matches`); } else s -= 5;
      continue;
    }
    if (a.value === value || (a.value === '' && value === name)) { s += IDENTITY.has(name) ? 4 : 2; reasons.push(`${name} matches`); } else s -= IDENTITY.has(name) ? 6 : 1;
  }
  // A static attribute in source the element does not have: a different element.
  for (const [name, a] of src) {
    if (a.bound || name === 'class' || name === 'style' || name.startsWith('xmlns')) continue;
    if (!renderedNames.has(name)) s -= 3;
  }
  if (rendered.text) {
    const t = firstText(text, cand);
    if (t && (t === rendered.text || rendered.text.startsWith(t) || t.startsWith(rendered.text))) { s += 4; reasons.push('text matches'); } else if (t.length >= 3) s -= 2;
  }
  return { s, reasons };
}

// Line and column (1-based) of an offset.
export const lineOf = (text, off) => {
  const before = text.slice(0, off);
  const line = before.split('\n').length;
  return { line, col: off - before.lastIndexOf('\n') };
};

// Template part of a file: a Vue SFC's <template>, the whole file otherwise.
function templateRange(text, kind) {
  if (kind !== 'vue') return [0, text.length];
  const open = /<template(\s[^>]*)?>/.exec(text);
  const close = text.lastIndexOf('</template>');
  return open && close > open.index ? [open.index + open[0].length, close] : [0, 0];
}

export class SourceIndex {
  constructor(root) {
    this.root = root;
    const { templates, styles } = listSources(root);
    this.styles = styles;
    this.files = [];
    // Script files without markup can still hold styles (styled.p`…` in style.ts).
    this.scriptStyles = [];
    for (const file of templates) {
      const text = readFileSync(file, 'utf8');
      if (isGenerated(text)) continue;
      if (!text.includes('<')) { if (text.includes('`') && /\.[cm]?[jt]sx?$/.test(file)) this.scriptStyles.push({ file, text }); continue; }
      const kind = fileKind(file);
      const [a, b] = templateRange(text, kind);
      const tags = [];
      for (let i = text.indexOf('<', a); i >= 0 && i < b; i = text.indexOf('<', i + 1)) {
        const t = readTag(text, i);
        if (t) tags.push(t);
      }
      this.files.push({ file, rel: relative(root, file).replace(/\\/g, '/'), kind, text, tags });
    }
    this.styled = styledComponents([...this.files, ...this.scriptStyles]);
    // Vue single-file components by name (AppLink.vue -> AppLink, app-link): their template's tags.
    this.components = new Map();
    for (const f of this.files) if (f.kind === 'vue') { const n = basename(f.file, '.vue'); this.components.set(n, f); this.components.set(kebab(n), f); }
  }

  // Where is this finding's element written? -> { status, ...location } | { status: 'ambiguous', candidates } | { status: 'unmapped', reason }
  locate(finding) {
    const rendered = parseRendered(finding);
    if (!rendered.tag) return { status: 'unmapped', reason: 'no element markup recorded for this finding' };
    const scored = [];
    for (const f of this.files) {
      for (const t of f.tags) {
        const r = score(rendered, t, f.text, this.styled, this.components);
        if (r && r.s > 0) scored.push({ f, t, ...r });
      }
    }
    if (!scored.length) return { status: 'unmapped', reason: `no <${rendered.tag}> in the source agrees with the rendered element (it may come from a library component or be created by script)` };
    scored.sort((x, y) => y.s - x.s);
    const best = scored[0];
    // Needs positive evidence beyond the tag name.
    if (best.s < 3) return { status: 'unmapped', reason: `only weak matches for <${rendered.tag}> (best score ${best.s})`, candidates: scored.slice(0, 3).map(loc) };
    const ties = scored.filter((c) => c.s >= best.s - 1);
    if (ties.length > 1) return { status: 'ambiguous', reason: `${ties.length} places in the source match the rendered element equally well`, candidates: ties.slice(0, 6).map(loc) };
    return { status: 'mapped', ...loc(best), file: best.f.file, kind: best.f.kind, tag: best.t, text: best.f.text, rendered, ...(best.component && { component: best.component }) };
  }
}

const loc = (c) => ({ rel: c.f.rel, ...lineOf(c.f.text, c.t.start), score: c.s, why: c.reasons });
