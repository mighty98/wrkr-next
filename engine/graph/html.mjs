// The scripts written into a page: an .html file, or a template that becomes one. Each on the line it stands on, so that the
// graph and whoever reads a line of it take the file for one of JavaScript. What a template puts in between is not code of
// the page: a value there is a value nobody knows, `null`, and a tag that decides or repeats is blank.

/** Files that are, or become, a page of html. */
export const HTML = /\.(html?|xhtml|ejs|erb|hbs|handlebars|mustache|njk|twig|liquid|jinja2?|j2|jsp|ftl)$/i;
/** Types of a script a browser runs; anything else is data or a template of its own. */
const RUNS = /^\s*(|module|(text|application)\/(java|ecma|x-java)script|text\/(babel|jsx))\s*$/i;
/** What a template writes in place of itself, and what it only does: `{{ name }}` and `<%= name %>`, `{% if %}` and `<% if %>`. */
const GIVES = /^(\{\{(?![#\/^!>])|<%[=-]|<\?=)/;

const blank = (t) => t.replace(/[^\n]/g, ' ');
/** Script text without the tags of a template: what stands in a text stays text. */
function withoutTags(code) {
  if (!/\{\{|\{%|\{#|<%|<\?/.test(code)) return code;
  let out = '', quote = null;
  for (let i = 0; i < code.length;) {
    const m = /^(\{\{\{[^]*?\}\}\}|\{\{[^]*?\}\}|\{%[^]*?%\}|\{#[^]*?#\}|<%[^]*?%>|<\?[^]*?\?>)/.exec(code[i] === '{' || code[i] === '<' ? code.slice(i, i + 4000) : '');
    if (m) {
      const t = m[0], flat = blank(t);
      out += quote ? flat.replace(/ /g, '_') : GIVES.test(t) && flat.length >= 4 ? `null${flat.slice(4)}` : flat;
      i += t.length; continue;
    }
    const c = code[i];
    if (quote) { if (c === '\\') { out += code.slice(i, i + 2); i += 2; continue; } if (c === quote || (c === '\n' && quote !== '`')) quote = null; } else if (c === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) { const e = code[i + 1] === '/' ? code.indexOf('\n', i) : code.indexOf('*/', i) + 2; const end = e <= 1 ? code.length : e; out += blank(code.slice(i, end)); i = end; continue; } else if (c === '"' || c === "'" || c === '`') quote = c;
    out += c; i++;
  }
  return out;
}

const ATTR = /([^\s=>"'\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const TAG = /<([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const plain = (t) => t.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attrsOf = (t) => [...t.matchAll(ATTR)].map((a) => ({ n: a[1].toLowerCase(), v: a[2] ?? a[3] ?? a[4] ?? '', at: a.index }));

/** The scripts of a page: [{ attrs, code, at }], `at` where the code begins. */
export function scriptsOf(html) {
  const out = [], calm = html.replace(/<!--[^]*?-->/g, blank);
  for (const m of calm.matchAll(/<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([^]*?)<\/script\s*>/gi)) out.push({ attrs: Object.fromEntries(attrsOf(m[1]).map((a) => [a.n, a.v])), code: m[2], at: m.index + m[0].indexOf('>', m[1].length) + 1, from: m.index, to: m.index + m[0].length });
  return out;
}

/** Where each element that is closed ends: Map of where it begins -> the place behind its closing tag. */
function closing(html) {
  const out = new Map(), up = [];
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
    const tag = m[2].toLowerCase();
    if (!m[1]) { up.push([tag, m.index]); continue; }
    const k = up.findLastIndex(([t]) => t === tag);
    if (k >= 0) { out.set(up[k][1], m.index + m[0].length); up.length = k; }
  }
  return out;
}

/**
 * @param say (offset, code) puts code on the line of an offset
 * @param els filled with the elements of the page when it is given, as markup.mjs does it
 */
export function scriptsInto(html, say, els = null) {
  const scripts = scriptsOf(html), run = scripts.filter((x) => RUNS.test(x.attrs.type ?? '') && x.attrs.src === undefined);
  const modules = run.filter((x) => /module/i.test(x.attrs.type ?? ''));
  for (const x of run) {
    // each module has names of its own; one that imports has to stand at the top
    const apart = modules.length > 1 && modules.includes(x) && !/\bimport\b/.test(x.code);
    if (apart) say(x.at, '{');
    say(x.at, withoutTags(x.code));
    say(x.to - 1, apart ? ';}' : ';');
  }
  // the rest of the page: what an element does when something happens to it
  let rest = html.replace(/<!--[^]*?-->/g, blank);
  for (const x of scripts) rest = rest.slice(0, x.at) + blank(rest.slice(x.at, x.to)) + rest.slice(x.to);
  rest = rest.replace(/<style\b[^>]*>[^]*?<\/style\s*>/gi, blank).replace(/\{%[^]*?%\}|\{#[^]*?#\}|<%[^]*?%>|<\?[^]*?\?>/g, blank);
  const ends = els ? closing(rest) : null;
  for (const m of rest.matchAll(TAG)) {
    const attrs = attrsOf(m[2]), start = m.index + 1 + m[1].length, open = m.index + m[0].length;
    const n = els ? els.push({ tag: m[1].toLowerCase(), attrs: Object.fromEntries(attrs.filter((a) => !/^on[a-z]+$/.test(a.n)).map((a) => [a.n, plain(a.v)])), text: /^[^<]*/.exec(rest.slice(m.index + m[0].length, m.index + m[0].length + 200))[0].replace(/\s+/g, ' ').trim(), offset: m.index, open, end: ends.get(m.index) ?? open }) - 1 : -1;
    if (els) say(m.index, `;wrkrEl(${n});`);
    for (const a of attrs) if (/^on[a-z]+$/.test(a.n) && a.v) { const code = withoutTags(plain(a.v)); say(start + a.at, els ? `;wrkrOn(${n}, '${a.n.slice(2)}', (event) => {${code}});` : `;((event) => {${code}});`); }
  }
}
