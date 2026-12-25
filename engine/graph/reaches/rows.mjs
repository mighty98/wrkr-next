// A list that is written out in the code, and who reads what the top of a file defines.
import { placeOf } from './names.mjs';

const ONE = '[]';
const LEAVES_OUT = new Set(['filter', 'slice', 'find', 'splice']);

/**
 * The lists a place is gone through for, the outermost first: `{#each settings as s}<input ...>`, `fields.map((f) => <Field />)`.
 * Each { list: { code, place }, rows: [{ place, fields }], open }: `fields` are the texts and numbers of an entry, or the
 * code of what is no plain value; `open` says why there can be others than those written here.
 */
export function rows(reach, path, line, col = null) {
  const sheet = reach.ways.sheetOf(path), out = [];
  if (!sheet) return out;
  const at = sheet.posAt(line, col);
  for (let fn = sheet.fnAt(at).id, pos = at; ;) {
    for (const g of reach.guards(sheet, fn, pos).filter((x) => x.of === 'list').reverse()) out.unshift(listed(reach, g.test, { sheet, fn, via: null }));
    const f = sheet.fns[fn], [x, ...more] = f.id ? reach.ways.runs(sheet, fn) : [];
    if (!x || more.length || x.sheet !== sheet || x.fn !== f.up) return out;
    if (x.list) out.unshift(listed(reach, x.list, { sheet, fn: x.fn, via: null }));
    fn = x.fn; pos = x.at;
  }
}
function listed(reach, list, cx) {
  const seen = new Set(), got = [], open = new Set();
  for (const o of reach.origins.from(list, cx, [ONE])) {
    for (const t of o.through || []) { const by = /\.(\w+)\([^]*$/.exec(t.code)?.[1]; if (LEAVES_OUT.has(by)) open.add(`${by} leaves some out`); }
    if (o.kind !== 'data' && !(o.kind === 'constant' && o.endLine && o.value !== undefined)) { open.add(o.why || `it comes from ${o.kind === 'constant' ? 'elsewhere' : o.kind}`); continue; }
    const key = `${o.path}:${o.line}:${o.col}`;
    if (o.row && !o.row.fields && !o.row.items) continue;   // the empty list it begins with
    if (o.row?.items && !o.row.items.length) continue;
    if (!seen.has(key)) { seen.add(key); got.push({ ...placeOf(o), fields: o.row?.fields ? Object.fromEntries(Object.entries(o.row.fields).map(([k, v]) => [k, said(v)])) : { '': o.value ?? null } }); }
  }
  return { list: { code: list.code, ...placeOf(list) }, rows: got, open: open.size ? [...open].join('; ') : null };
}
/** A text or a number as it is, anything else as its code. */
const said = (v) => (!v ? 'a function' : v.e?.k === 'lit' && v.e.v !== undefined ? v.e.v : /^-?[\d.]+$/.test(v.code) ? Number(v.code) : /^(true|false)$/.test(v.code) ? v.code === 'true' : v.code);

/**
 * The functions that read what a line at the top of a file defines, over imports, other names and other constants made of it:
 * [{ path, name, place, by }], `by` the names it went through. Code outside of any function goes by the name ''.
 */
export function readers(reach, path, line) {
  const { ways } = reach, { r } = ways, out = new Map(), done = new Set();
  const from = (sheet, name, by) => {
    for (const a of ways.aliases(sheet, name, 0)) {
      const key = `${a.sheet.path} ${a.name}`;
      if (done.has(key)) continue;
      done.add(key);
      for (const { x, mod } of r.sitesOf(a.sheet.path)) for (const e of x.refs || []) {
        if (e.k !== 'name' || e.n !== a.name) continue;
        const s = a.sheet, f = x === mod ? null : s.fns.find((y) => y.id && s.fact(y) === x), id = f ? f.id : s.made ? s.fnAt((e.line - 1) * 1e6 + 1).id : 0;
        if (!ways.inScope(s, id, a.fn, a.name)) continue;
        const whole = id ? null : s.writes.find((w) => w.op === 'is' && !w.each && !w.fn && w.line <= e.line && e.line <= w.endLine && !w.names.some((n) => n.name === a.name));
        if (whole) { for (const n of whole.names) from(s, n.name, [...by, a.name]); continue; }
        if (!id && s.writes.some((w) => w.op === 'is' && !w.each && !w.fn && w.line <= e.line && e.line <= w.endLine)) continue;   // where it is defined
        const g = s.fns[id], k = `${s.path} ${id}`;
        if (!out.has(k)) out.set(k, { path: s.path, name: g.name, ...(id ? placeOf(g.place) : { line: e.line, col: null }), by: [...by, a.name] });
      }
    }
  };
  const sheet = ways.sheetOf(path);
  for (const w of sheet?.writes || []) if (w.op === 'is' && !w.fn && w.line <= line && line <= w.endLine) for (const n of w.names) from(sheet, n.name, []);
  return [...out.values()];
}
