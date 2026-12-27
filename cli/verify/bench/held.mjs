// Measuring only: who holds the pages a window has left, when one page is loaded again and again.
//   node cli/verify/bench/held.mjs [loads] [kilobytes of code]
// Each thing we put into a window is taken away by itself, then put alone into a plain one; and the browser's own picture of
// its memory says who points at an old page.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { launchOptions } from '../../../engine/browser.js';
import { Outside } from '../outside.js';
import { side, SWEPT } from '../drive.js';
import { Files, Ran } from '../ran.js';
import { Questions } from '../questions.js';
import { enter, go, look } from '../walk.js';

const LOADS = 60; let CODE = ''; const codeOf = (KB, many = Math.round(KB * 1024 / 190)) => `let n = 0;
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


for (const KB of [1, 10, 800]) for (const [name, args] of [['as it was (nothing swept)', []], ['swept', SWEPT]]) {
  CODE = codeOf(KB);
  const browser = await chromium.launch(launchOptions({ headless: true, args })), out = [];
  try {
    const l = CODE.split('\n'), ran = new Ran(new Map([['a.js', { head: new Set([4]) }]]), 'head', new Files(['a.js'], () => CODE));
    ran.questions = new Questions(() => CODE); ran.questions.add([{ path: 'a.js', code: 'n > 1', line: 4, col: l[3].indexOf('n > 1') + 1, endLine: 4, endCol: l[3].indexOf('n > 1') + 6 }]);
    const v = await side(browser, { name: 'head', url, ours: true, ran, aim: { cuts: [0, 1], words: [], values: [] }, ears: null, outside: new Outside() }).window(), swept = [];
    const does = v.recount.bind(v); v.recount = async (f) => { const t = performance.now(); await does(f); swept.push(performance.now() - t); };
    await enter(v, '/');
    for (let i = 1, t = Date.now(), n = 0; i <= LOADS; i++) { await go(v, { kind: 'reload' }); v.tell(); await look([v]); n++; if (![3, 10, 30, LOADS].includes(i)) continue; const ms = (Date.now() - t) / n, d = swept.splice(0); await v.cdp.send('Performance.enable'); const m = Object.fromEntries((await v.cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value])); out.push(`   ${i}: ${ms.toFixed(0)} ms a load, of it ${(d.reduce((a, b) => a + b, 0) / d.length).toFixed(1)} for letting go; ${m.Documents} pages, ${(m.JSHeapUsedSize / 2 ** 20).toFixed(0)} MB`); t = Date.now(); n = 0; }
    const say = async (f) => { const t = Date.now(); for (let i = 0; i < 10; i++) await f(); return `${((Date.now() - t) / 10).toFixed(0)} ms`; };
    out.push(`   opened by its address: ${await say(() => enter(v, '/'))}`);
  } catch (e) { out.push(`   did not work: ${one(e)}`); } finally { console.log(`${KB} KB, ${name}\n${out.join('\n')}`); await browser.close(); }
}
s.closeAllConnections(); s.close();
