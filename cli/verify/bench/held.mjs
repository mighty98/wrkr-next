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

const [LOADS, KB] = [Number(process.argv[2] ?? 12), Number(process.argv[3] ?? 300)], many = Math.round(KB * 1024 / 190), CODE = `let n = 0;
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
const s = createServer((q, r) => { r.setHeader('content-type', q.url === '/a.js' ? 'text/javascript' : 'text/html').end(q.url === '/a.js' ? CODE : '<!doctype html><button id="b">More</button><p id="t">0</p><script src="/a.js"></script>'); }).listen(0, '127.0.0.1');
await new Promise((ok) => s.once('listening', ok));
const url = `http://127.0.0.1:${s.address().port}/`, one = (e) => String(e.message ?? e).split('\n')[0].slice(0, 160);

/** A browser whose windows say what they are given: send(method, params, on) -> what is sent instead, or undefined; script(n, text) -> is it put in? */
async function browserWith({ send = () => undefined, script = () => true } = {}) {
  const browser = await chromium.launch(launchOptions({ headless: true })), make = browser.newContext.bind(browser), scripts = [];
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

async function ours(name, { send, script, asks = true, before = () => {}, who = false } = {}) {
  const { browser, scripts } = await browserWith({ send, script });
  try {
    const l = CODE.split('\n'), ran = new Ran(new Map([['a.js', { head: new Set([4]) }]]), 'head', new Files(['a.js'], () => CODE));
    if (asks) { ran.questions = new Questions(() => CODE); ran.questions.add([{ path: 'a.js', code: 'n > 1', line: 4, col: l[3].indexOf('n > 1') + 1, endLine: 4, endCol: l[3].indexOf('n > 1') + 6 }]); }
    const v = await side(browser, { name: 'head', url, ours: true, ran, aim: { cuts: [0, 1], words: [], values: [] }, ears: null, outside: new Outside() }).window();
    await before(v); await enter(v, '/'); const times = [];
    for (let i = 0; i < LOADS; i++) { const t = Date.now(); await go(v, { kind: 'reload' }); v.tell(); const [seen] = await look([v]); times.push(Date.now() - t); if (i === LOADS - 1) console.log(`${name}: ${await numbers(v.cdp)}; the first ${times[0]} ms, the last ${times.at(-1)} ms; ran ${JSON.stringify(seen?.change?.ran ?? null)}`); }
    if (who) console.log(await holders(v.cdp));
    return scripts;
  } catch (e) { console.log(`${name}: did not work (${one(e)})`); return scripts; } finally { await browser.close().catch(() => {}); }
}
async function plain(name, more = async () => {}, who = false) {
  const { browser } = await browserWith();
  try {
    const c = await browser.newContext(), page = await c.newPage(), cdp = await c.newCDPSession(page), each = await more(cdp, page, c);
    await page.goto(url); for (let i = 0; i < LOADS; i++) { await page.reload(); await each?.(); }
    console.log(`plain, ${name}: ${await numbers(cdp)}`); if (who) console.log(await holders(cdp));
  } catch (e) { console.log(`plain, ${name}: did not work (${one(e)})`); } finally { await browser.close().catch(() => {}); }
}

const without = (re, gives = {}) => (m) => (re.test(m) ? gives : undefined);
console.log(`${LOADS} loads each, ${KB} KB of code; pages are counted after a sweep\n\nTAKEN AWAY, one at a time`);
const scripts = await ours('nothing taken away', { who: true });
await ours('no questions', { asks: false });
await ours('no count', { send: without(/^Profiler\./, { result: [] }), who: true });
await ours('no debugger', { send: without(/^Debugger\./) });
await ours('no debugger and no count', { send: without(/^(Debugger|Profiler)\./, { result: [] }), who: true });
await ours('the page never stands still', { send: (m, x, on) => (m === 'Debugger.setSkipAllPauses' ? on(m, { skip: true }) : undefined) });
await ours('no stacks of what was called later', { send: without(/^Debugger\.setAsyncCallStackDepth/) });
await ours('no Runtime.enable', { send: without(/^Runtime\.(enable|addBinding)/) });
await ours('no Network', { send: without(/^Network\./) });
for (const [n, text] of scripts.entries()) await ours(`without script ${n} (${text})`, { script: (i) => i !== n });
console.log('\nALONE, in a plain window');
await plain('nothing');
await plain('the count', async (d) => { await d.send('Profiler.enable'); await d.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); }, true);
await plain('the count, read after each load', async (d) => { await d.send('Profiler.enable'); await d.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); return () => d.send('Profiler.takePreciseCoverage'); });
await plain('the debugger', async (d) => { await d.send('Debugger.enable'); });
await plain('Runtime', async (d) => { await d.send('Runtime.enable'); });
await plain('the clock', async (d, p) => { await p.clock.install(); await p.clock.pauseAt(Date.now() + 1000); });

// The count is let go as the page is about to be left, and begun again in the next one before any of its code has run, when
// the one before has been swept away. (Begun while that one is still there it takes all its functions over again.)
console.log('\nA WAY OUT');
const BEGINS = () => { if (window === window.top) (function __wrkrBegins() { debugger; })(); };
for (const [name, sweep] of [['let go, and begun in the next page', false], ['let go, swept, and begun in the next page', true]]) await ours(name, { who: sweep, before: async (v) => {
  await v.context.addInitScript(BEGINS); const st = v.stopped.bind(v); let off = false;
  v.stopped = async (e) => {
    const f = e.callFrames[0]?.functionName;
    if (f === '__wrkrBegins') { if (off) { if (sweep) await v.cdp.send('HeapProfiler.collectGarbage'); await v.cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); off = false; } return; }
    await st(e); if (f === '__wrkrLeaves') { await v.cdp.send('Profiler.stopPreciseCoverage'); off = true; }
  };
} });
s.closeAllConnections(); s.close();
