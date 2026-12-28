// A whole project as one version of the graph sees it. It compiles, or runs, as it is: each missing method and each wrong call that
// is told as certain is invented. And the other way: how many calls, and how many names that a file takes in from another one, would
// be told as certain if their name were wrong, and what stops the others?
// node whole.mjs <folder of the engine> <folder of the project> <commit> <language> <which files, a pattern>
import { execFileSync } from 'node:child_process';
const [, , root, repo, ref, lang, under] = process.argv, from = (p) => import(new URL(`file://${process.platform === 'win32' ? '/' : ''}${root.replaceAll('\\', '/')}/engine/graph/${p}`));
const { openGraph } = await from('index.mjs'), { absent } = await from('proofs.mjs'), { isConfig, languageOf } = await from('load.mjs'), project = await from('project.mjs');

/** No source, no settings: nothing in them says anything about a name. */
const PICTURES = /\.(png|jpe?g|svg|gif|ico|pdf|woff2?|ttf|snap|po|mo|zip|gz|jar|mp4|webp)$/i;
/** What yarn leaves in a project: files that the graph does not take for the project's own. */
const YARNS = /(^|\/)\.yarn\//;
/** Longer files are left out by the graph too. */
const LONG = 1e6;
/** What is put behind a name to make it wrong. */
const WRONG = 'Zz';

const git = (args, input) => execFileSync('git', ['-C', repo, ...args], { input, maxBuffer: 2e9 });
const tree = git(['ls-tree', '-r', '-l', ref]).toString().split('\n').filter(Boolean).map((l) => { const [a, path] = l.split('\t'); return { path, size: Number(a.trim().split(/\s+/)[3]) }; }).filter((f) => !PICTURES.test(f.path) && !/(^|\/)node_modules\//.test(f.path));
const pattern = new RegExp(under), wanted = tree.filter((f) => f.size < LONG && !YARNS.test(f.path) && (isConfig(f.path) || (languageOf(f.path) === lang && pattern.test(f.path)))), in_ = new Set(wanted.map((f) => f.path));
const own = (await from('ours.mjs')).YARN;   // (an engine that knows yarn's folder does not ask for it)
const left = tree.filter((f) => !in_.has(f.path) && !own?.test(f.path) && (YARNS.test(f.path) || !languageOf(f.path))).map((f) => f.path), size = new Map(tree.map((f) => [f.path, f.size]));
function read(paths) {
  const out = new Map(); if (!paths.length) return out;
  const b = git(['cat-file', '--batch'], paths.map((p) => `${ref}:${p}`).join('\n') + '\n'); let at = 0;
  for (const p of paths) { const end = b.indexOf(10, at), n = Number(b.toString('utf8', at, end).split(' ')[2]); out.set(p, b.toString('utf8', end + 1, end + 1 + n)); at = end + n + 2; }
  return out;
}
const texts = read([...in_]), beside = read(left.filter((p) => size.get(p) < LONG || YARNS.test(p))), files = [...texts].map(([path, text]) => ({ path, text }));
let peak = 0, t = Date.now();
const began = t, look = () => { peak = Math.max(peak, process.memoryUsage().rss / 1e6); }, lap = () => { const s = Math.round((Date.now() - t) / 100) / 10; t = Date.now(); look(); return s; };
// (a wrong name is written nowhere)
const everything = [...texts, ...beside], at = new Map(), kept = new Map();
// (which files have a word, once for all words: a file is a number)
everything.forEach(([, x], k) => { if (x) for (const w of new Set(x.match(/\w+/g))) { const had = at.get(w); if (had) had.push(k); else at.set(w, [k]); } });
const search = (w) => {
  if (w.endsWith(WRONG)) return [];
  if (!kept.has(w)) {
    const is = new RegExp(`(?<!\\w)${w.replace(/[^\w]/g, '\\$&')}(?!\\w)`), l = (w.match(/\w+/g) || []).map((x) => at.get(x) || []).sort((a, b) => a.length - b.length)[0] || everything.keys().toArray();
    kept.set(w, (/^\w+$/.test(w) ? l : l.filter((k) => is.test(everything[k][1]))).map((k) => everything[k][0]));
  }
  return kept.get(w);
};
// (what git leaves out counts too, as in the product: a version that does not ask for it has no such function)
const g = await openGraph(files, { search, ...(project.ignored ? { ignored: project.ignored(repo, ref) } : {}), rest: { paths: () => left, read: (l) => new Map([...l.filter((p) => beside.has(p)).map((p) => [p, beside.get(p)]), ...read(l.filter((p) => !beside.has(p)))]) } }), r = g.resolver, u = r.understood;
const out = { files: files.length, opening: lap() }, mine = files.filter((f) => languageOf(f.path) === lang && pattern.test(f.path));

const invented = [], open = [];
for (const f of mine) { const x = g.proofs(f.path); for (const [k, l] of [['method', x.missing], ['name', x.loose], ['call', x.calls], ['name', x.unsure || []]]) for (const m of l) (m.why ? open : invented).push({ kind: k, file: f.path, line: m.line, name: m.name || m.to?.name, ...(m.why ? { why: m.why.what ?? m.why } : {}) }); look(); }
Object.assign(out, { proofs: lap(), invented, open: open.slice(0, 200), openAll: open.length });

/** Counts how often each stop is met; the place is where the first one of them stands. */
class Stops {
  constructor() { this.by = new Map(); }
  add(why) { const k = why?.what ?? String(why), had = this.by.get(k); if (had) had.n++; else this.by.set(k, { n: 1, at: why?.file ? `${why.file}:${why.line}` : '' }); }
  list() { return [...this.by].map(([what, x]) => ({ what, ...x })).sort((a, b) => b.n - a.n).slice(0, 2000); }
}
const calls = { calls: 0, ofTheProject: 0, certain: 0, notDecided: 0 }, names = { names: 0, certain: 0, notDecided: 0, there: 0 }, callStops = new Stops(), nameStops = new Stops();
u?.ask(lang, 'absent', 'nothing', 1, 'nothing');   // (opens its reader)
// (a file that cannot be read in full is not tried again for every question: yarn's own is long)
const reader = u?.readers?.get(lang), books = [u?.files, ...[reader?.names, reader?.packages, reader?.types, reader?.modules].map((x) => x?.files)].find((x) => x?.of), lost = new Map();
if (books) { const of = books.of; books.of = function (path, ...more) { if (lost.has(path)) throw lost.get(path); try { return of.call(this, path, ...more); } catch (e) { if (e.path === path) lost.set(path, e); throw e; } }; }
const opened = (p) => (reader.names || reader.packages || reader.types || reader.modules).file(p);
for (const f of mine) for (const s of r.sitesOf(f.path)) for (const e of s.x.refs || []) if (e.k === 'attr' && e.call) {
  calls.calls++;
  if (!r.targets(e, s.env()).size) continue;
  calls.ofTheProject++;
  const name = e.n + WRONG, bent = [];
  // (the second reading sees the wrong name too)
  if (reader) try { for (const n of opened(f.path).root.all()) if (n.named && !n.kids.length && n.text === e.n && (n.line === e.line || n.up.line === e.line)) { Object.defineProperty(n, 'text', { value: name, configurable: true }); bent.push(n); } } catch { /* it cannot be read: then it is not decided */ }
  const z = absent(r, { ...e, n: name }, s);
  for (const n of bent) delete n.text;
  u?.kept.clear();
  if (z && !z.why) calls.certain++; else if (z) { calls.notDecided++; callStops.add(z.why); }
  if (calls.ofTheProject % 500 === 0) look();
}
Object.assign(out, { calls, callStops: callStops.list(), callsTook: lap() });
if (u) for (const f of mine) { const m = r.mods.get(f.path); for (const i of !m ? [] : lang === 'ecma' ? m.imports : r.sitesOf(f.path).flatMap((s) => (s.x.imports || []).filter((x) => !x.soft))) {
  if (!i.name || i.name === '*' || i.name === 'default' || !i.from) continue;
  let to; try { to = r.langs[lang].module(r, i, m); } catch { continue; }
  if (to?.length !== 1) continue;
  names.names++;
  const w = u.ask(lang, 'notGiven', to[0].path, i.name + WRONG, f.path, i.line, i.from); u.kept.clear();
  if (w === null) names.certain++; else if (w === false) names.there++; else { names.notDecided++; nameStops.add(w); }
} look(); }
Object.assign(out, { names, nameStops: nameStops.list(), namesTook: lap(), s: Math.round((Date.now() - began) / 1000), MB: Math.round(Math.max(peak, process.resourceUsage().maxRSS / 1024)) });
// (ended only when all of it is written: a pipe takes 64 KB at a time)
process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
