// Measuring only: what of what we do to a page brings its process down, where the code asked about runs very often.
//   node cli/verify/bench/crash.mjs [pages each]
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { launchOptions } from '../../../engine/browser.js';

const N = Number(process.argv[2] ?? 40);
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
for (const args of [['--disable-frame-rate-limit'], []]) for (const [name, v] of Object.entries(VARIANTS)) {
  const said = [], browser = await chromium.launch(launchOptions({ headless: true, args, logger: { isEnabled: (n) => n === 'browser', log: (n, s, m) => { if (/err\]/.test(m) && /FATAL|Check failed|signal|Received|#\d/.test(m)) said.push(m.slice(0, 260)); } } }));
  let crashed = 0, ms = 0, ran = 0;
  for (let i = 0; i < N; i++) {
    const c = await browser.newContext(), page = await c.newPage(), cdp = await c.newCDPSession(page), t = Date.now(); let down = false; page.on('crash', () => { down = true; });
    try {
      await page.addInitScript(`window.TAKE=${!!v.take};window.KEEP=${!!v.keep};${HOLD}`);
      await cdp.send('Debugger.enable'); if (v.depth) await cdp.send('Debugger.setAsyncCallStackDepth', { maxDepth: 8 });
      if (v.count) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); }
      if (v.ask) {
        const ids = new Map(); await cdp.send('Runtime.enable'); await cdp.send('Runtime.addBinding', { name: '__wrkrEnough' });
        cdp.on('Runtime.bindingCalled', ({ payload }) => { cdp.send('Debugger.removeBreakpoint', { breakpointId: ids.get(payload) }).catch(() => {}); });
        for (const [line, names] of [[2, 'rate,nperiod,pvif,pv'], [3, 'rate,pvif,pv']]) { const place = `m:${line}`; ids.set(place, (await cdp.send('Debugger.setBreakpointByUrl', { url: `${url}m.js`, lineNumber: line, condition: `globalThis.__wrkrHold&&!!((__wrkrHold.hit("${place}",{${names.split(',').map((n) => `${n}:()=>${n}`).join(',')},this:()=>this})))` })).breakpointId); }
      }
      const run = (async () => { await page.goto(url); await page.evaluate(() => window.done); if (v.count) { const r = await cdp.send('Profiler.takePreciseCoverage'); ran += r.result.length; } })(); run.catch(() => {});
      await Promise.race([run, new Promise((_, no) => setTimeout(() => no(new Error('60 s')), 60_000))]);
    } catch (e) { if (!down && !/crashed/i.test(e.message)) said.push(e.message.split('\n')[0]); down = true; }
    if (down) crashed++; ms += Date.now() - t; await Promise.race([c.close().catch(() => {}), new Promise((ok) => setTimeout(ok, 5000))]);
  }
  console.log(`${args.length ? 'fast frames' : 'as a screen'} | ${name}: ${crashed} of ${N} went down, ${(ms / N).toFixed(0)} ms each${said.length ? `\n    ${[...new Set(said)].slice(0, 12).join('\n    ')}` : ''}`);
  await browser.close().catch(() => {});
}
server.close(); process.exit(0);
