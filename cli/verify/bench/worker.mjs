// Measuring only: what a page with a worker waits for when it is opened, by name and second by second.
//   node cli/verify/bench/worker.mjs
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../../../engine/browser.js';
import { side } from '../drive.js';
import { enter, go, level, look } from '../walk.js';

const DRAWS = "onmessage = (e) => { const x = e.data.getContext('2d'); let n = 0; const on = () => { x.fillStyle = n++ % 2 ? 'red' : 'blue'; x.fillRect(0, 0, 50, 50); requestAnimationFrame(on); }; on(); }";
const blob = (code) => `new Worker(URL.createObjectURL(new Blob([${JSON.stringify(code)}])))`, b = '<button onclick="document.title = Date.now()">press</button>';
const files = {
  '/none': b,
  '/blob-told': `${b}<script>const w = ${blob('onmessage = () => {}')}; w.postMessage(1);</script>`,
  '/blob-idle': `${b}<script>const w = ${blob('onmessage = () => {}')};</script>`,
  '/blob-answers': `${b}<script>const w = ${blob('onmessage = () => postMessage(1)')}; w.postMessage(1);</script>`,
  '/blob-draws': `${b}<canvas id="c"></canvas><script>const o = document.getElementById('c').transferControlToOffscreen(); ${blob(DRAWS)}.postMessage(o, [o]);</script>`,
  '/file-told': `${b}<script>const w = new Worker('/told.js'); w.postMessage(1);</script>`,
  '/file-draws': `${b}<canvas id="c"></canvas><script>const o = document.getElementById('c').transferControlToOffscreen(); new Worker('/draws.js').postMessage(o, [o]);</script>`,
  '/canvas-only': `${b}<canvas id="c"></canvas><script>window.o = document.getElementById('c').transferControlToOffscreen();</script>`,
};
const js = { '/told.js': 'onmessage = () => {}', '/draws.js': DRAWS };
const server = createServer((q, r) => { r.setHeader('content-type', js[q.url] ? 'text/javascript' : 'text/html').end(js[q.url] ?? (files[q.url] ? `<!doctype html>${files[q.url]}` : '')); }).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
const browser = await chromium.launch(launchOptions({ headless: true }));
for (const path of Object.keys(files)) {
  const s = side(browser, { name: 'a', url: `http://127.0.0.1:${server.address().port}/`, ours: true }), v = await s.window(), t0 = Date.now(), on = [];
  const waiting = v.waiting.bind(v); let was = null;
  v.waiting = (p) => { const l = waiting(p), now = l.join(' + ') || 'nothing'; if (now !== was) { on.push(`${((Date.now() - t0) / 1000).toFixed(1)} s ${now}`); was = now; } return l; };
  try {
    await enter(v, path); const opened = Date.now() - t0; await level([v]); const [seen] = await look([v]); v.tell(); const all = Date.now() - t0, t1 = Date.now();
    await go(v, { kind: 'reload' }); const again = Date.now() - t1;
    console.log(`${path.padEnd(14)} opened ${opened} ms, ${all} ms until looked at, once more ${again} ms; at the end it waits for: ${seen?.waits || 'nothing'}; never: ${[...s.never].join(', ') || 'none'}; a silent worker: ${!!s.mute}\n    ${on.slice(0, 20).join('\n    ')}`);
  } catch (e) { console.log(path, e.message.split('\n')[0], '\n   ', on.join('\n    ')); }
  await v.page.context().close().catch(() => {});
}
await browser.close(); server.close();
