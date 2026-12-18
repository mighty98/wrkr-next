// Where in its component's source a finding's element was written.
//
// The owner (attribute.js) is the app component that rendered the element, but
// the element itself is usually library markup (MUI, react-admin). Production
// React keeps no record of which component created which element, so the
// fibers between the element and its owner are matched against the owner's
// source: each is a JSX tag in the owner (a component by its name, a host
// element by its tag) or library internals. The deepest fiber whose tag is
// written in the owner, told apart from other uses of that tag by its props,
// is the site: one line to fix, for every instance the component renders.
// Elements a component is handed as children were written by a component
// further out (NewCustomers passes its list into CardWithIcon), so the path is
// matched in each enclosing app component, and the match nearest the element wins.

// In page (eval'd string): for each of the innermost OUTER app components, the
// fibers from an element up to (not including) it, outermost first: { t: type id } for components,
// { h: tag } for host elements, each with its string, number and boolean props
// (a class name too: an author's is written in the source, a library's generated one is not).
export const SITE_FN = `(el) => {
  const FIBER_DEPTH = 400, PROPS = 8, OUTER = 3;
  const S = window.__wrkrCmp;
  const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$'));
  if (!k || !S?.typeKeys) return null;
  const fnOf = (t) => (typeof t === 'function' ? t : t && typeof t === 'object' ? (typeof t.render === 'function' ? t.render : typeof t.type === 'function' ? t.type : null) : null);
  const propsOf = (p) => {
    const out = {};
    let n = 0;
    for (const [a, v] of Object.entries(p ?? {})) {
      if (n >= PROPS || a === 'children' || a === 'style') continue;
      if ((typeof v === 'string' && v.length <= 80) || typeof v === 'number' || typeof v === 'boolean') { out[a] = v; n++; }
    }
    return out;
  };
  const path = [], segments = [];
  for (let f = el[k], i = 0; f && i < FIBER_DEPTH && segments.length < OUTER; f = f.return, i++) {
    if (typeof f.type === 'string') { path.push({ h: f.type, p: propsOf(f.memoizedProps) }); continue; }
    const fn = fnOf(f.type);
    if (!fn) continue;
    let id = S.ids.get(fn);
    if (id === undefined) { id = S.types.length; S.ids.set(fn, id); S.types.push(fn); }
    if (S.typeKeys[id]) segments.push({ owner: S.typeKeys[id], path: [...path].reverse() });
    path.push({ t: id, p: propsOf(f.memoizedProps) });
  }
  return segments.length ? { owner: segments[0].owner, segments } : null;
}`;

// Node side: type ids of the paths -> names (the name the app writes in JSX).
export async function nameSites(page, resolver, sites, FN_TEXT = 20000) {
  const ids = [...new Set(sites.flatMap((s) => (s?.segments ?? []).flatMap((g) => g.path)).filter((e) => e.t !== undefined).map((e) => e.t))];
  if (!ids.length) return sites;
  const types = await page.evaluate(([ids, FN_TEXT]) => ids.map((id) => { const fn = window.__wrkrCmp.types[id]; return { name: fn?.displayName || fn?.name || '', text: String(fn).slice(0, FN_TEXT) }; }), [ids, FN_TEXT]);
  const name = new Map(ids.map((id, i) => { const r = resolver.resolve(types[i]); return [id, (r.app ? r.name : r.libName) || types[i].name || null]; }));
  return sites.map((s) => s && { owner: s.owner, segments: s.segments.map((g) => ({ owner: g.owner, path: g.path.map((e) => (e.t === undefined ? e : { n: name.get(e.t), p: e.p })) })) });
}

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A top-level declaration starts the next component (the owner's body ends there).
const DECL = /^(export\s+)?(default\s+)?(const|let|var|function|class)\s+\w/;

// The lines of a component's body: from its declaration line to the next top-level declaration.
export function bodyOf(text, line) {
  const lines = text.split('\n');
  let end = lines.length;
  for (let i = line; i < lines.length; i++) if (DECL.test(lines[i])) { end = i; break; }
  return { lines, start: line - 1, end };
}

// How well an opening tag's text matches a fiber's props: one point per prop written with the same value.
function score(tag, props) {
  let s = 0;
  for (const [a, v] of Object.entries(props ?? {})) {
    if (typeof v === 'boolean') { if (v && new RegExp(`\\s${esc(a)}(?=[\\s/>=])`).test(tag)) s += 0.5; continue; }
    const vv = esc(v);
    if (new RegExp(`\\s${esc(a)}=(?:"${vv}"|'${vv}'|\\{\\s*(?:"${vv}"|'${vv}'|\`${vv}\`|${vv})\\s*\\})`).test(tag)) { s++; continue; }
    // A template (to={`/customers/${record.id}`}) matches a value its fixed parts fit.
    const t = new RegExp(`\\s${esc(a)}=\\{\\s*\`([^\`]*)\`\\s*\\}`).exec(tag)?.[1];
    if (t && /\$\{/.test(t) && new RegExp(`^${t.split(/\$\{[^}]*\}/).map(esc).join('.*')}$`).test(String(v))) s++;
  }
  return s;
}

// The opening tags of a name in a body: [{ line, text }].
function tagsOf(body, name) {
  const text = body.lines.slice(body.start, body.end).join('\n');
  const out = [];
  // (<SimpleList<Customer>: a type argument may follow the name.)
  const re = new RegExp(`<${esc(name)}(?=[\\s/><])`, 'g');
  for (let m = re.exec(text); m; m = re.exec(text)) {
    // (The opening tag: up to the first > outside braces.)
    let depth = 0, i = m.index + 1;
    for (; i < text.length && i < m.index + 2000; i++) { const c = text[i]; if (c === '{') depth++; else if (c === '}') depth--; else if (c === '>' && depth <= 0) break; }
    out.push({ line: body.start + 1 + text.slice(0, m.index).split('\n').length - 1, text: text.slice(m.index, i + 1) });
  }
  return out;
}

// Names imported under another name (import { Link as RaLink }): original -> [alias].
function aliasesOf(text) {
  const out = new Map();
  for (const m of text.matchAll(/import\s*(?:\w+\s*,\s*)?\{([^}]*)\}\s*from/g)) {
    for (const part of m[1].split(',')) {
      const [a, b] = part.trim().split(/\s+as\s+/);
      if (a && b) (out.get(a) ?? out.set(a, []).get(a)).push(b);
    }
  }
  return out;
}

// -> { how: 'jsx', line, tag, depth, candidates? } | { how: 'component', line } | null
// path: outermost first, from nameSites (depth: fibers between the match and the element).
// owner: { file, line } of the owner's declaration.
export function locateSite(text, ownerLine, path) {
  if (!text || !ownerLine) return null;
  const body = bodyOf(text, ownerLine);
  const aliases = aliasesOf(text);
  let best = null;
  for (const [idx, e] of (path ?? []).entries()) {
    // (A library often names the function behind a component TextFieldImpl or TextFieldView.)
    const base = e.n ? [e.n, e.n.replace(/(Impl|View|Inner|Component)$/, '')] : [];
    const names = e.h ? [e.h] : [...new Set(base.flatMap((n) => [n, ...(aliases.get(n) ?? [])]))];
    // (Every name at once: Link may be MUI's under its own name and react-admin's as RaLink; the props tell.)
    const tags = names.flatMap((n) => tagsOf(body, n).map((t) => ({ ...t, name: n })));
    // (A fiber below a match is written inside it: at or after its line. A tag above is
    // library internals that share a name with the owner's own tags.)
    const scored = tags.filter((t) => !best || t.line >= best.line).map((t) => ({ ...t, s: score(t.text, e.p) })).sort((a, b) => b.s - a.s);
    if (!scored.length) continue;
    const name = scored[0].name;
    const top = scored.filter((t) => t.s === scored[0].s);
    // A host element is the owner's own only when its props say so (library markup uses the same tags);
    // a component name written once in the owner is its use there.
    if (e.h && scored[0].s < 1) continue;
    const depth = path.length - 1 - idx;
    if (top.length === 1 && (scored[0].s > 0 || tags.length === 1)) best = { how: 'jsx', line: top[0].line, tag: name, depth };
    else if (!best) best = { how: 'jsx', line: top[0].line, tag: name, depth, candidates: top.map((t) => t.line) };
  }
  return best ?? { how: 'component', line: ownerLine };
}

// The site over the enclosing app components: the JSX match nearest the element
// (a clean match before one with candidates; on a tie the innermost component).
// declared: key -> { file, line }; textOf: file -> source text.
export function locateIn(segments, declared, textOf) {
  let best = null, first = null;
  for (const [k, g] of (segments ?? []).entries()) {
    const at = declared[g.owner];
    if (!at?.file) continue;
    const r = locateSite(textOf(at.file), at.line, g.path);
    if (!r) continue;
    const s = { file: at.file, ...r };
    first ??= s;
    if (r.how !== 'jsx') continue;
    // An outer component's match counts only inside the owner's subtree (children it
    // hands down), not at the tag that renders the owner or anywhere above it.
    if (k > 0 && r.depth >= segments[0].path.length) continue;
    const rank = (x) => [x.depth, x.candidates ? 1 : 0];
    if (!best || rank(s)[0] < rank(best)[0] || (rank(s)[0] === rank(best)[0] && rank(s)[1] < rank(best)[1])) best = s;
  }
  return best ?? first;
}
