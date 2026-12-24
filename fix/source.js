// Reading the tag a finding's element is written with. Which tag that is, the running page says (places.js); here it is read
// with its attributes, so that they can be changed: quoted values, JSX/Svelte `{...}` expressions, Vue `:x`/`v-bind:x`,
// Angular `[x]`/`[attr.x]` and Svelte `bind:x` told apart, static ones with their value, bound ones by name.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, extname } from 'node:path';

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
  if (ext === '.jsx' || ext === '.tsx' || ext === '.js' || ext === '.mjs') return 'jsx';
  if (/\.component\.html$/i.test(file) || ext === '.ts') return 'angular'; // (no JSX in a .ts file: a component's own template)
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

// Line and column (1-based) of an offset.
export const lineOf = (text, off) => {
  const before = text.slice(0, off);
  const line = before.split('\n').length;
  return { line, col: off - before.lastIndexOf('\n') };
};

// The project's files with markup or styles in them, as text.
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
      this.files.push({ file, rel: relative(root, file).replace(/\\/g, '/'), kind: fileKind(file), text });
    }
  }

  // The tag at a place ({ path, start }), with the file around it.
  at({ path, start }) {
    const file = join(this.root, path), text = this.files.find((f) => f.rel === path)?.text ?? readFileSync(file, 'utf8');
    return { rel: path, ...lineOf(text, start), file, kind: fileKind(file), tag: readTag(text, start), text };
  }
}
