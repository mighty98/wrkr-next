// Measuring only: what of what we do to a page brings its process down, where the code asked about runs very often.
//   node cli/verify/bench/crash.mjs [pages each] [minutes each]  [fast: frames without a limit]
// A browser that ends is replaced, and its last words are told. The last two are verify's own way of asking.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { launchOptions } from '../../../engine/browser.js';
import { side } from '../drive.js';
import { Outside } from '../outside.js';
import { Questions } from '../questions.js';
import { Files, Ran } from '../ran.js';
import { enter } from '../walk.js';

const N = Number(process.argv[2] ?? 40), MOST_MS = Number(process.argv[3] ?? 6) * 60_000;
const CODE = `export function PMT(rate, nperiod, pv) {
  if (rate === 0) return -pv / nperiod;
  const pvif = Math.pow(1 + rate, nperiod);
  return (rate / (pvif - 1)) * -(pv * pvif);
}
export function PPMT(rate, per, nper, pv) { const pmt = PMT(rate, nper, pv); return pmt - rate; }
function all(l) { let paid = 0; return Array(360).fill(0).map((v, i) => { const b = Math.max(l - paid, 0), a = PMT(0.0035, 360 - i, b), p = -PPMT(0.0035, 1, 360 - i, b); paid += p; return { a, p, paid }; }); }
function draw() { let s = 0; for (let r = 0; r < 60; r++) s += all(300000 + r).at(-1).paid; document.body.append(String(s), document.createElement('p')); }
draw(); setTimeout(draw, 5); setTimeout(draw, 20); window.done = new Promise((ok) => setTimeout(ok, 60));
`;
const HOLD = `(() => { const runs = new Map(), kept = new Map(); window.__wrkrHold = {
  hit(place, get) { const n = (runs.get(place) ?? 0) + 1; runs.set(place, n); if (n === 201 && window.TAKE) window.__wrkrEnough?.(place); if (n > 200) return false; for (const k in get) { try { kept.set(place + k, window.KEEP ? get[k] : typeof get[k]()); } catch { } } return false; } }; })()`;
const server = createServer((q, r) => { r.setHeader('content-type', q.url === '/m.js' ? 'text/javascript' : 'text/html'); r.end(q.url === '/m.js' ? CODE : '<body><script type=module src=/m.js></script>'); }).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
const url = `http://127.0.0.1:${server.address().port}/`;
const VARIANTS = {
  nothing: {}, coverage: { count: true }, ask: { ask: true }, 'ask, taken away after 200': { ask: true, take: true }, 'ask, closures kept': { ask: true, keep: true },
  'ask + coverage': { ask: true, count: true }, 'ask + coverage, taken away': { ask: true, count: true, take: true }, 'as verify does it': { ask: true, count: true, take: true, keep: true, depth: true }, 'as verify does it, never taken away': { ask: true, count: true, keep: true, depth: true },
};
/** Memory of all processes of the browser, and what the machine has left (Linux), in MB. */
const memory = () => { try { const l = readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map((p) => { try { return /chrom|headless_shell/.test(readFileSync(`/proc/${p}/cmdline`, 'utf8')) ? Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p}/status`, 'utf8'))[1]) / 1024 : 0; } catch { return 0; } }); return `${l.reduce((a, b) => a + b, 0).toFixed(0)} MB, the largest ${Math.max(...l).toFixed(0)}, free ${(Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))[1]) / 1024).toFixed(0)}`; } catch { return ''; } };
const LINES = CODE.split('\n'), piece = (code, line) => ({ path: 'm.js', code, line, col: LINES[line - 1].indexOf(code) + 1, endLine: line, endCol: LINES[line - 1].indexOf(code) + 1 + code.length });
const PRODUCT = { 'verify itself, no questions': [], 'verify itself': [piece('rate === 0', 2), piece('pvif - 1', 4), piece('pv * pvif', 4), piece('pmt - rate', 6)] };

/** One variant: page after page, in one browser as long as it lives. open(browser): one page, from nothing to closed. */
async function tried(name, open) {
  const said = [], ends = []; let browser = null, last = [], crashed = 0, ms = 0, n = 0, most = '';
  const begun = Date.now();
  for (; n < N && Date.now() - begun < MOST_MS; n++) {
    if (!browser?.isConnected()) {
      last = [];
      const words = last;
      browser = await chromium.launch(launchOptions({ headless: true, args: process.argv[4] === 'fast' ? ['--disable-frame-rate-limit'] : [], logger: { isEnabled: (x) => x === 'browser', log: (x, y, m) => { words.push(String(m).slice(0, 300)); if (words.length > 40) words.shift(); } } }));
      const page = n; browser.on('disconnected', () => ends.push([page, words]));
    }
    const t = Date.now();
    try { const why = await open(browser); if (why) { crashed++; said.push(why); } } catch (e) { crashed++; said.push(e.message.split('\n')[0]); }
    ms += Date.now() - t; most = memory();
    await new Promise((ok) => setTimeout(ok, 100));   // (its end is told a little later)
  }
  const lost = ends.length;
  console.log(`${name}: ${n} pages, ${crashed} did not come through, the browser ended ${lost} times, ${(ms / n).toFixed(0)} ms each; memory at the end ${most}${said.length ? `\n    ${[...new Set(said)].slice(0, 6).join('\n    ')}` : ''}${ends.slice(0, 2).map(([at, l]) => `\n    begun for page ${at}, its last words:\n        ${l.slice(-14).join('\n        ')}`).join('')}`);
  await browser?.close().catch(() => {});
}
for (const [name, v] of Object.entries(VARIANTS)) await tried(name, async (browser) => {
  const c = await browser.newContext(), page = await c.newPage(), cdp = await c.newCDPSession(page); let down = null; page.on('crash', () => { down = 'the page went down'; });
  try {
      await page.addInitScript(`window.TAKE=${!!v.take};window.KEEP=${!!v.keep};${HOLD}`);
      await cdp.send('Debugger.enable'); if (v.depth) await cdp.send('Debugger.setAsyncCallStackDepth', { maxDepth: 8 });
      if (v.count) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); }
      if (v.ask) {
        const ids = new Map(); await cdp.send('Runtime.enable'); await cdp.send('Runtime.addBinding', { name: '__wrkrEnough' });
        cdp.on('Runtime.bindingCalled', ({ payload }) => { cdp.send('Debugger.removeBreakpoint', { breakpointId: ids.get(payload) }).catch(() => {}); });
        for (const [line, names] of [[2, 'rate,nperiod,pvif,pv'], [3, 'rate,pvif,pv']]) { const place = `m:${line}`; ids.set(place, (await cdp.send('Debugger.setBreakpointByUrl', { url: `${url}m.js`, lineNumber: line, condition: `globalThis.__wrkrHold&&!!((__wrkrHold.hit("${place}",{${names.split(',').map((n) => `${n}:()=>${n}`).join(',')},this:()=>this})))` })).breakpointId); }
      }
      const run = (async () => { await page.goto(url); await page.evaluate(() => window.done); if (v.count) await cdp.send('Profiler.takePreciseCoverage'); })(); run.catch(() => {});
      await Promise.race([run, new Promise((_, no) => setTimeout(() => no(new Error('60 s')), 60_000))]);
  } catch (e) { down ??= e.message.split('\n')[0]; }
  await Promise.race([c.close().catch(() => {}), new Promise((ok) => setTimeout(ok, 5000))]);
  return down;
});
for (const [name, asks] of Object.entries(PRODUCT)) {
  const ran = new Ran(new Map([['m.js', { head: new Set([2]) }]]), 'head', new Files(['m.js'], () => CODE)); ran.questions = new Questions(() => CODE); ran.questions.add(asks);
  await tried(name, async (browser) => {
    const s = side(browser, { name: 'head', url, ours: true, ran, aim: { cuts: [0, 1], words: [], values: [] }, ears: null, outside: new Outside() }), v = await s.window({ fresh: true }); let down = null; v.page.on('crash', () => { down = 'the page went down'; });
    try { await enter(v, '/'); } catch (e) { down ??= e.message.split('\n')[0]; }
    await s.back(v); return down;
  });
}
server.close(); process.exit(0);
