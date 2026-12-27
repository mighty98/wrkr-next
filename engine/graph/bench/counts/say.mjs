// The counts in words: before and after, and what stops the answer most often, by its shape.
import { extname } from 'node:path';

/** How many shapes are shown. */
const SHOWN = 10;
/** A stop without the names of this one place: files, addresses and what stands in quotes are X. */
export const shape = (what) => String(what).replace(/^[\w@.[\]()/-]+\.\w+:\d+: /, '').replace(/'[^']*'|"[^"]*"|`[^`]*`/g, 'X').replace(/(^|\s)[@.\w[\]()$-]*\/[^\s,;]*/g, '$1X').replace(/^\S+ (?=(is|says|can|stands|asks|has|stops|could|does|gives|hangs)\b)/, 'X ').replace(/\b[\w$]+(\.[\w$]+)+\b/g, 'X').replace(/\b\d+(\.\d+)*\b/g, 'N');
const key = (f) => `${f.kind} ${f.file}:${f.line} ${f.symbol}`, sum = (l, f) => l.reduce((n, x) => n + f(x), 0);

/** Prints the most frequent shapes of [{ what, n, at, of }]: how often, in how many projects or pull requests, and one place. */
function top(stops) {
  const by = new Map();
  for (const s of stops) { const k = shape(s.what), o = by.get(k) || { n: 0, of: new Set(), at: s.at }; o.n += s.n; o.of.add(s.of); by.set(k, o); }
  for (const [k, o] of [...by].sort((a, b) => b[1].n - a[1].n).slice(0, SHOWN)) console.log(`  ${o.n} in ${o.of.size}: ${k}   e.g. ${o.at}`);
}

export function say(lines) {
  for (const l of lines.filter((x) => x.failed)) console.log('FAILED', l.what, l.name, l.at, l.failed.split('\n').find((x) => /Error/.test(x)) || l.failed.slice(-200));
  const good = lines.filter((x) => !x.failed), versions = [...new Set(good.map((l) => l.at))], last = versions.at(-1);
  for (const l of good.filter((x) => x.what === 'whole').sort((a, b) => a.name.localeCompare(b.name))) console.log(l.name, l.at, `invented ${l.invented.length}`, `open ${l.openAll}`, `calls ${JSON.stringify(l.calls)}`, `names ${JSON.stringify(l.names)}`, `seconds: opening ${l.opening} proofs ${l.proofs} calls ${l.callsTook} names ${l.namesTook}`, `${l.MB} MB`);
  for (const v of versions) {
    const whole = good.filter((x) => x.what === 'whole' && x.at === v);
    if (whole.length) { console.log(`\nwhole projects, ${v}: what stops a wrong call`); top(whole.flatMap((l) => l.callStops.map((s) => ({ ...s, of: l.name })))); console.log(`whole projects, ${v}: what stops a wrong name`); top(whole.flatMap((l) => l.nameStops.map((s) => ({ ...s, of: l.name })))); }
    for (const l of whole) for (const i of l.invented) console.log('INVENTED', v, l.name, `${i.kind} ${i.file}:${i.line} ${i.name}`);
  }
  const changes = good.filter((x) => x.what === 'changes');
  for (const v of versions) {
    const l = changes.filter((x) => x.at === v); if (!l.length) continue;
    const ms = l.map((x) => x.s).sort((a, b) => a - b), open = l.flatMap((x) => x.undecided.map((f) => ({ ...f, of: x.name })));
    console.log(`\npull requests, ${v}: ${l.length}, certain ${sum(l, (x) => x.facts.length)}, not decided ${open.length} in ${new Set(open.map((f) => f.of)).size}, not checked ${sum(l, (x) => x.unchecked.length)}, seconds in all ${sum(l, (x) => x.s)}, middle ${ms[ms.length >> 1]}, longest ${ms.at(-1)}, most memory ${Math.max(...l.map((x) => x.MB))} MB`);
    for (const [e, m] of Map.groupBy(open, (f) => extname(f.file))) console.log(`  ${e}: ${m.length} not decided, ${new Set(m.map((f) => `${f.of} ${f.file}`)).size} files, ${new Set(m.map((f) => f.of)).size} pull requests`);
    top(open.map((f) => ({ what: f.stops?.[0]?.what || f.why, n: 1, at: `${f.of} ${f.stops?.[0] ? `${f.stops[0].file}:${f.stops[0].line}` : f.file}`, of: f.of })));
  }
  const now = new Map(changes.filter((x) => x.at === last).map((x) => [x.name, x]));
  for (const old of changes.filter((x) => x.at === versions[0] && x.at !== last)) {
    const x = now.get(old.name); if (!x) { console.log('MISSING', old.name); continue; }
    const here = new Set(x.facts.map(key)), had = new Set(old.facts.map(key)), open = new Map(x.undecided.map((f) => [key(f), f]));
    for (const f of old.facts) if (!here.has(key(f))) console.log(open.has(key(f)) ? 'NOW NOT DECIDED' : 'GONE', old.name, f.detail, '|', open.get(key(f))?.why || '');
    for (const f of x.facts) if (!had.has(key(f))) console.log('NEW', old.name, f.detail);
  }
}
