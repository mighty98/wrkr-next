// Pages that a server fills in: HTML with the marks of a template language in it, whatever that language is. The elements
// somebody can act on, as the standard has them, with where they stand and the words on them. Nothing of the template
// language is worked out: what it says stays in the text, for whoever asks.

/** Elements without an end. */
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
/** Marks of template languages: their inside is no HTML. */
const MARKS = [['{%', '%}'], ['{{', '}}'], ['{#', '#}'], ['<%', '%>'], ['<?', '?>']];

/** The end of a mark that starts here, or 0. */
const past = (s, i) => { for (const [a, b] of MARKS) if (s.startsWith(a, i)) { const e = s.indexOf(b, i + a.length); return e < 0 ? s.length : e + b.length; } return 0; };

/** Every element of a page: [{ tag, attrs, says, line, col, span: [from, to], up }], `up` the one around it. */
export function elementsOf(source) {
  const s = source.replace(/\r\n/g, '\n'), out = [], up = [], rows = [0];
  for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) rows.push(i + 1);
  const at = (o) => { let a = 0, b = rows.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (rows[m] <= o) a = m; else b = m - 1; } return [a + 1, o - rows[a] + 1]; }, spot = (o) => { const [l, c] = at(o); return l * 1e6 + c; };
  const close = (el, end) => { el.span[1] = spot(end); el.says = words(s.slice(el.open, end)); };
  for (let i = 0; i < s.length;) {
    if (s.startsWith('<!--', i)) { const e = s.indexOf('-->', i); i = e < 0 ? s.length : e + 3; continue; }
    const mark = past(s, i);
    if (mark) { i = mark; continue; }
    if (s[i] !== '<') { i++; continue; }
    const end = /^<\/([A-Za-z][\w:-]*)[^>]*>/.exec(s.slice(i, i + 200));
    if (end) { const k = up.findLastIndex((x) => x.tag === end[1].toLowerCase()); if (k >= 0) for (const x of up.splice(k)) close(x, i); i += end[0].length; continue; }
    const m = /^<([A-Za-z][\w:-]*)/.exec(s.slice(i, i + 80));
    if (!m) { i++; continue; }
    const tag = m[1].toLowerCase(), [line, col] = at(i), attrs = {}, from = i;
    let closed = false;
    for (i += m[0].length; i < s.length;) {
      const t = past(s, i);
      if (t) { i = t; continue; }
      if (/\s/.test(s[i])) { i++; continue; }
      if (s[i] === '>') { i++; break; }
      if (s[i] === '/' && s[i + 1] === '>') { closed = true; i += 2; break; }
      const p = i;
      while (i < s.length && !/[\s=>]/.test(s[i]) && !(s[i] === '/' && s[i + 1] === '>') && !past(s, i)) i++;
      const n = s.slice(p, i).toLowerCase();
      if (i === p) { i++; continue; }
      let w = i, v = '';
      while (/\s/.test(s[w] ?? '')) w++;
      if (s[w] === '=') {
        i = w + 1;
        while (/\s/.test(s[i] ?? '')) i++;
        const q = s[i];
        if (q === '"' || q === "'") { const a = ++i; while (i < s.length && s[i] !== q) i = past(s, i) || i + 1; v = s.slice(a, i); i++; } else { const a = i; while (i < s.length && !/[\s>]/.test(s[i])) i = past(s, i) || i + 1; v = s.slice(a, i); }
      }
      attrs[n] = v;
    }
    const el = { tag, attrs, says: '', line, col, open: i, span: [spot(from), spot(i)], up: up.at(-1) ?? null };
    out.push(el);
    if (tag === 'script' || tag === 'style') { const e = s.indexOf(`</${tag}`, i); i = e < 0 ? s.length : e; }
    if (!closed && !VOID.has(tag)) up.push(el);
  }
  for (const x of up) close(x, s.length);
  return out;
}
/** What somebody reads there: without elements and marks. */
function words(s) {
  let out = '';
  for (let i = 0; i < s.length;) { const t = past(s, i); if (t) { out += ' '; i = t; continue; } if (s[i] === '<') { for (let q = null; i < s.length;) { const m = past(s, i); if (m) { i = m; continue; } const c = s[i++]; if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === '>') break; } out += ' '; continue; } out += s[i++]; }
  return out.replace(/\s+/g, ' ').trim();
}

/** Writing for people who read the code, and drawings: they have elements in them and are no pages. */
const WRITING = /\.(md|mdx|markdown|rst|adoc|txt|csv|tsv|json|svg|xml|xsl|xsd|plist|csproj|props|targets|resx)$/i;
/** Pages a framework shows by their name, as its manual has it. */
const BY_NAME = /(^|\/)(400|403|403_csrf|404|500)\.html$/;
/**
 * Which files are pages: those with elements in them. `named` says whether the project names it, takes it into another page
 * or gives it out as it is; one that it does not name can be shown by a library, or be left over.
 * @param texts Map path -> text of the files no language is read of; @param read (paths) => the same of those the code is in
 */
export function pagesOf(texts, read, code) {
  const all = [...texts].filter(([p, t]) => t && !WRITING.test(p) && !t.includes('\0') && /<([a-z][a-z0-9]*)[\s>][^]*<\/\1\s*>/i.test(t)), names = new Set();
  if (!all.length) return [];
  const said = (t) => { for (const [, s] of t.matchAll(/["'`]((?:[\w@~-]|\.(?!\.))[\w@~./-]{0,200})["'`]/g)) names.add(s.replace(/^\.?\//, '')); };
  for (const t of read(code).values()) said(t);
  for (const [, t] of all) said(t);
  const ends = (p) => { const l = p.split('/'); return l.flatMap((_, i) => { const s = l.slice(i).join('/'); return [s, s.replace(/(\.\w+)+$/, '')]; }); };
  return all.map(([path, text]) => ({ path, text, named: /(^|\/)index\.html?$/.test(path) || BY_NAME.test(path) || ends(path).some((s) => names.has(s)) }));
}
