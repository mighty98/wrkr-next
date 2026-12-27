// Measuring only: who holds the pages a window has left, when one page is loaded again and again.
//   node cli/verify/bench/held.mjs [loads] [kilobytes of code]
// Each thing we put into a window is taken away by itself, then put alone into a plain one; and the browser's own picture of
// its memory says who points at an old page.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { launchOptions } from '../../../engine/browser.js';
import { Outside } from '../outside.js';
import { side } from '../drive.js';
import { Files, Ran } from '../ran.js';
import { Questions } from '../questions.js';
import { enter, go, look } from '../walk.js';

const [LOADS, KB] = [Number(process.argv[2] ?? 60), Number(process.argv[3] ?? 800)], many = Math.round(KB * 1024 / 190), CODE = `let n = 0;
function more() {
  n++;
  if (n > 1) document.title = 'more';
  document.getElementById('t').textContent = n;
}
const kept = [];
${Array.from({ length: many }, (_, i) => `function part${i}(a) { const l = [a, ${i}]; if (a > ${i}) { l.push({ at: a, text: 'part ${i} of the app' }); } return l.map((x) => (typeof x === 'number' ? x + 1 : x)); }`).join('\n')}
${Array.from({ length: many }, (_, i) => (i % 2 ? '' : `kept.push(part${i}(${i + 1}));`)).join('')}
for (let i = 0; i < 300; i++) { const b = document.createElement('p'); b.textContent = 'row ' + i; b.onclick = () => kept[i]; document.body.append(b); }
document.getElementById('b').onclick = more;
`;
const s = createServer((q, r) => { r.setHeader('content-type', q.url === '/a.js' ? 'text/javascript' : 'text/html').end(q.url === '/a.js' ? CODE : '<!doctype html><button id="b">More</button><a id="n" href="/?next">Next</a><p id="t">0</p><script src="/a.js"></script>'); }).listen(0, '127.0.0.1');
await new Promise((ok) => s.once('listening', ok));
const url = `http://127.0.0.1:${s.address().port}/`, one = (e) => String(e.message ?? e).split('\n')[0].slice(0, 160);

/** A browser whose windows say what they are given: send(method, params, on) -> what is sent instead, or undefined; script(n, text) -> is it put in? */
async function browserWith({ send = () => undefined, script = () => true, args = [] } = {}) {
  const browser = await chromium.launch(launchOptions({ headless: true, args })), make = browser.newContext.bind(browser), scripts = [];
  browser.newContext = async (...a) => {
    const c = await make(...a), add = c.addInitScript.bind(c), session = c.newCDPSession.bind(c);
    c.addInitScript = async (f, arg) => { const text = String(f?.content ?? f).replace(/\s+/g, ' ').slice(0, 70), n = scripts.push(text) - 1; if (script(n, text)) return add(f, arg); };
    c.newCDPSession = async (p) => { const d = await session(p), on = d.send.bind(d); d.send = (m, x) => { const r = send(m, x, on); return r === undefined ? on(m, x) : Promise.resolve(r); }; return d; };
    return c;
  };
  return { browser, scripts };
}
const numbers = async (cdp) => { await cdp.send('HeapProfiler.collectGarbage'); await cdp.send('Performance.enable'); const m = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value])); return `${m.Documents} pages, ${m.Nodes} nodes, ${(m.JSHeapUsedSize / 2 ** 20).toFixed(0)} MB of script`; };

/** Who points at the pages: the shortest chain from the roots of the memory to each, weak ones left out. */
async function holders(cdp) {
  const l = [], take = ({ chunk }) => l.push(chunk); cdp.on('HeapProfiler.addHeapSnapshotChunk', take);
  await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }); cdp.off('HeapProfiler.addHeapSnapshotChunk', take);
  const { snapshot: { meta }, nodes, edges, strings } = JSON.parse(l.join('')), N = meta.node_fields.length, E = meta.edge_fields.length, at = (k) => meta.node_fields.indexOf(k), ed = (k) => meta.edge_fields.indexOf(k), kinds = meta.edge_types[0], first = [];
  for (let i = 0, e = 0; i < nodes.length; i += N) { first.push(e); e += nodes[i + at('edge_count')] * E; }
  const name = (i) => strings[nodes[i + at('name')]].slice(0, 60), from = new Map([[0, null]]);
  for (let now = [0]; now.length;) {
    const next = [];
    for (const i of now) for (let k = 0, e = first[i / N]; k < nodes[i + at('edge_count')]; k++, e += E) { const kind = kinds[edges[e + ed('type')]], to = edges[e + ed('to_node')]; if (kind === 'weak' || from.has(to)) continue; const x = edges[e + ed('name_or_index')]; from.set(to, [i, kind === 'element' || kind === 'hidden' ? `[${x}]` : strings[x]]); next.push(to); }
    now = next;
  }
  const out = new Map();
  for (const i of from.keys()) if (/^(Window|HTMLDocument|Document)\b/.test(name(i))) { const way = []; for (let x = i, f; (f = from.get(x)); x = f[0]) way.unshift(`${f[1]} -> ${name(x)}`); const t = way.slice(0, 14).join(' | ').replace(/\d{3,}/g, '#').replace(/part\d+/g, 'part'); out.set(t, (out.get(t) ?? 0) + 1); }
  return [...out].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t, n]) => `      ${n}x ${t}`).join('\n');
}


const PART_MS = 240_000, late = () => new Promise((_, no) => setTimeout(() => no(new Error(`its ${PART_MS / 1000} s were over`)), PART_MS).unref());
/** by: how the next page is come to. ready(v): what is done once before; before(v): what is done each time before it. */
async function ours(name, by, { ready = () => {}, before = () => {}, args } = {}) {
  const { browser } = await browserWith({ args }), out = [];
  try {
    const l = CODE.split('\n'), ran = new Ran(new Map([['a.js', { head: new Set([4]) }]]), 'head', new Files(['a.js'], () => CODE));
    ran.questions = new Questions(() => CODE); ran.questions.add([{ path: 'a.js', code: 'n > 1', line: 4, col: l[3].indexOf('n > 1') + 1, endLine: 4, endCol: l[3].indexOf('n > 1') + 6 }]);
    const v = await side(browser, { name: 'head', url, ours: true, ran, aim: { cuts: [0, 1], words: [], values: [] }, ears: null, outside: new Outside() }).window();
    await Promise.race([late(), (async () => {
      await ready(v); await enter(v, '/');
      const press = { kind: 'click', path: 'button#b', text: 'More' }, went = async () => { const l = []; for (let i = 0; i < 2; i++) { await go(v, press); const [x] = await look([v]); l.push(...x.change.ran, ...x.did.went ? [[...x.did.went].map(([k, is]) => `${k}: ${[...is]}`).join()] : []); } return l.join(' '); };
      out.push(`      at first, pressed twice: ${await went()}`);
      for (let i = 1, t = Date.now(), n = 0; i <= LOADS; i++) { await before(v); await go(v, by === 'link' ? { kind: 'click', path: 'a#n', text: 'Next' } : { kind: 'reload' }); v.tell(); await look([v]); n++; if (![3, 10, 30, LOADS].includes(i)) continue; const ms = (Date.now() - t) / n; out.push(`      ${i}: ${ms.toFixed(0)} ms a time; ${(await v.cdp.send('Performance.enable'), await Promise.resolve(v.cdp.send('Performance.getMetrics')).then(({ metrics }) => { const m = Object.fromEntries(metrics.map((x) => [x.name, x.value])); return `${m.Documents} pages, ${m.Nodes} nodes, ${(m.JSHeapUsedSize / 2 ** 20).toFixed(0)} MB of script`; }))}`); t = Date.now(); n = 0; }
      out.push(`      at last, pressed twice: ${await went()}`);
    })()]);
  } catch (e) { out.push(`      did not work (${one(e)})`); } finally { console.log(`${name}, by ${by}\n${out.join('\n')}`); await Promise.race([browser.close(), new Promise((ok) => setTimeout(ok, 5000).unref())]).catch(() => {}); }
}
const COUNT = { callCount: true, detailed: true }, on = (v) => v.cdp.send('Profiler.startPreciseCoverage', COUNT), off = (v) => v.cdp.send('Profiler.stopPreciseCoverage');
const BEGINS = () => { if (window === window.top) (function __wrkrBegins() { debugger; })(); };
const at = (v, name, does) => { const st = v.stopped.bind(v); v.stopped = async (e) => { const f = e.callFrames[0]?.functionName; if (f === '__wrkrBegins') { if (name === f) await does(e); return; } await st(e); if (f === name) await does(e); }; };
for (const by of ['reload', 'link']) {
  await ours('as it is', by);
  await ours('a) before it: read, let go, swept, begun', by, { before: async (v) => { await v.count.keep(); await off(v); await v.cdp.send('HeapProfiler.collectGarbage'); await on(v); } });
  await ours('b) as the next page begins: let go, swept by the engine itself, begun', by, { args: ['--js-flags=--expose-gc-as=__wrkrSweep'], ready: async (v) => { await v.context.addInitScript(BEGINS); at(v, '__wrkrBegins', async (e) => { await v.count.keep(); await off(v); await v.cdp.send('Debugger.evaluateOnCallFrame', { callFrameId: e.callFrames[0].callFrameId, expression: 'globalThis.__wrkrSweep()' }); await on(v); }); } });
  await ours('c) let go as the page is left, swept on the way, begun in the next', by, { ready: async (v) => { await v.context.addInitScript(BEGINS); let gone = false; at(v, '__wrkrBegins', async () => { if (gone) { gone = false; await on(v); } }); const st = v.stopped.bind(v); v.stopped = async (e) => { await st(e); if (e.callFrames[0]?.functionName === '__wrkrLeaves') { gone = true; await off(v); v.cdp.send('HeapProfiler.collectGarbage').catch(() => {}); } }; } });
}
s.closeAllConnections(); s.close();
