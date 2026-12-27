// Measuring only: what a window keeps of the pages it has left, when one page is loaded again and again.
//   node cli/verify/bench/reload.mjs [loads] [kilobytes of code]
// Each line: ms of a load, and what the browser holds, every ten loads; for each way of letting go.
import { chromium } from 'playwright';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { launchOptions } from '../../../engine/browser.js';
import { Outside } from '../outside.js';
import { side } from '../drive.js';
import { Files, Ran } from '../ran.js';
import { Questions } from '../questions.js';
import { enter, go, look } from '../walk.js';

const [LOADS, KB] = [Number(process.argv[2] ?? 60), Number(process.argv[3] ?? 800)];
// (As an app is: many small functions, half of them run, things kept, a listener for each row.)
const many = Math.round(KB * 1024 / 190), CODE = `let n = 0;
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
const url = `http://127.0.0.1:${s.address().port}/`;
/** What is done as a page is about to be left, after what it ran was read. */
const WAYS = {
  'nobody looks (a plain window)': 'plain',
  'our looking, no questions': 'mute',
  'our looking as it is': null,
  'the count is let go': async (v) => { await v.cdp.send('Profiler.stopPreciseCoverage'); await v.cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); },
  'the debugger is let go too': async (v) => { await v.cdp.send('Profiler.stopPreciseCoverage'); await v.cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); v.offOn = true; },
  'everything is swept (GC)': async (v) => { await v.cdp.send('Profiler.stopPreciseCoverage'); await v.cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); v.sweep = true; },
};
/** Memory of the largest page process, from outside (Linux), in MB. */
const outside = () => { try { return Math.max(...readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map((p) => { try { return /--type=renderer/.test(readFileSync(`/proc/${p}/cmdline`, 'utf8')) ? Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p}/status`, 'utf8'))[1]) / 1024 : 0; } catch { return 0; } })).toFixed(0); } catch { return '?'; } };
const numbers = async (cdp, i, t, n, more = '') => { const m = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value])); return `${i}: ${((Date.now() - t) / n).toFixed(0)} ms, process ${outside()} MB, script memory ${(m.JSHeapUsedSize / 2 ** 20).toFixed(0)} of ${(m.JSHeapTotalSize / 2 ** 20).toFixed(0)} MB, ${m.Documents} pages, ${m.Nodes} nodes${more}`; };
for (const [name, more] of Object.entries(WAYS)) {
  if (more === 'plain') {
    const browser = await chromium.launch(launchOptions({ headless: true })), page = await browser.newPage(), cdp = await page.context().newCDPSession(page), out = [];
    await cdp.send('Performance.enable'); await page.goto(url);
    for (let i = 1, t = Date.now(); i <= LOADS; i++) { await page.reload(); if (i === 1 || i % 10 === 0) { out.push(await numbers(cdp, i, t, i === 1 ? 1 : i === 10 ? 9 : 10)); t = Date.now(); } }
    console.log(`${name}\n    ${out.join('\n    ')}`); await browser.close(); continue;
  }
  const browser = await chromium.launch(launchOptions({ headless: true }));
  const ran = new Ran(new Map([['a.js', { head: new Set([4]) }]]), 'head', new Files(['a.js'], () => CODE)), l = CODE.split('\n');
  ran.questions = new Questions(() => CODE); ran.questions.add([{ path: 'a.js', code: 'n > 1', line: 4, col: l[3].indexOf('n > 1') + 1, endLine: 4, endCol: l[3].indexOf('n > 1') + 6 }]);
  if (more === 'mute') ran.questions = null;
  const v = await side(browser, { name: 'head', url, ours: true, ran, aim: { cuts: [0, 1], words: [], values: [] }, ears: null, outside: new Outside() }).window(), out = [];
  if (typeof more === 'function') { const keep = v.count.keep.bind(v.count); v.count.keep = async () => { await keep(); if (v.leavingNow) await more(v).catch((e) => out.push(e.message.split('\n')[0])); }; const st = v.stopped.bind(v); v.stopped = async (e) => { v.leavingNow = e.callFrames[0]?.functionName === '__wrkrLeaves'; try { return await st(e); } finally { v.leavingNow = false; } }; }
  await v.cdp.send('Performance.enable');
  let down = null; v.page.on('crash', () => { down ??= out.length; });
  try {
    await enter(v, '/');
    for (let i = 1, t = Date.now(); i <= LOADS; i++) {
      await go(v, { kind: 'reload' }); v.tell(); await look([v]);
      if (v.offOn) { await v.cdp.send('Debugger.disable'); await v.cdp.send('Debugger.enable'); }
      if (v.sweep) await v.cdp.send('HeapProfiler.collectGarbage');
      if (i !== 1 && i % 10) continue;
      out.push(await numbers(v.cdp, i, t, i === 1 ? 1 : i === 10 ? 9 : 10, `, ${v.scripts.size} scripts`)); t = Date.now();
    }
  } catch (e) { out.push(`ended: ${e.message.split('\n')[0]}`); }
  console.log(`${name}${down === null ? '' : ' (the page went down)'}\n    ${out.join('\n    ')}`);
  await browser.close().catch(() => {});
}
s.closeAllConnections(); s.close();
