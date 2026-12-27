// What still moves in a page that verify has brought to rest, and what that costs: the page is opened as a walk opens it, then
// nobody asks it for anything. With the browser drawing as often as it can (--disable-frame-rate-limit), and as a screen does.
//   node cli/verify/bench/movers.mjs
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../../../engine/browser.js';
import { side } from '../drive.js';
import { enter, level, look } from '../walk.js';

const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const CSS = '<style>@keyframes turn { to { transform: rotate(1turn) } } .busy { animation: turn 1s linear infinite; display: inline-block }</style>', SMIL = '<svg width="40" height="20"><circle cx="10" cy="10" r="5"><animate attributeName="cx" values="5;35;5" dur="1s" repeatCount="indefinite"/></circle></svg>';
const lzw = (i) => [0x21, 0xf9, 4, 0, 2, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, i ? 0x4c : 0x44, 1, 0];
const GIF = Buffer.from([...Buffer.from('GIF89a'), 1, 0, 1, 0, 0x80, 0, 0, 255, 0, 0, 0, 0, 255, 0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0, ...lzw(0), ...lzw(1), 0x3b]);
const files = {
  '/still': '<p>still</p>', '/css': `${CSS}<b class="busy">x</b>`,
  '/shadow-css': `<div id="h"></div><script>document.getElementById('h').attachShadow({mode:'open'}).innerHTML = ${JSON.stringify(`${CSS}<b class="busy">x</b>`)}</script>`,
  '/closed-css': `<div id="h"></div><script>document.getElementById('h').attachShadow({mode:'closed'}).innerHTML = ${JSON.stringify(`${CSS}<b class="busy">x</b>`)}</script>`,
  '/smil': SMIL, '/shadow-smil': `<div id="h"></div><script>document.getElementById('h').attachShadow({mode:'open'}).innerHTML = ${JSON.stringify(SMIL)}</script>`,
  '/img-smil': '<img src="/smil.svg">', '/img-css': '<img src="/css.svg">', '/gif': '<img src="/x.gif" width="50" height="50">',
  '/frame': '<iframe src="/css"></iframe>', '/marquee': '<marquee>round and round</marquee>',
  '/worker': `<canvas id="c"></canvas><script>const o = document.getElementById('c').transferControlToOffscreen(); new Worker(URL.createObjectURL(new Blob(["onmessage = (e) => { const x = e.data.getContext('2d'); let n = 0; const on = () => { x.fillStyle = n++ % 2 ? 'red' : 'blue'; x.fillRect(0, 0, 50, 50); requestAnimationFrame(on); }; on(); }"]))).postMessage(o, [o]);</script>`,
  '/video': `<video id="v" muted autoplay></video><script>const c = document.createElement('canvas'), x = c.getContext('2d'); x.fillRect(0,0,9,9); document.getElementById('v').srcObject = c.captureStream();</script>`,
};
const svg = (b) => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">${b}</svg>`;
const server = createServer((q, r) => { const p = q.url; if (p === '/x.gif') return r.setHeader('content-type', 'image/gif').end(GIF); if (p === '/smil.svg') return r.setHeader('content-type', 'image/svg+xml').end(svg('<circle cx="10" cy="10" r="5"><animate attributeName="cx" values="5;35;5" dur="1s" repeatCount="indefinite"/></circle>')); if (p === '/css.svg') return r.setHeader('content-type', 'image/svg+xml').end(svg('<style>@keyframes t { to { transform: translate(20px) } } .b { animation: t 1s linear infinite }</style><circle class="b" cx="10" cy="10" r="5"/>')); r.setHeader('content-type', 'text/html').end(files[p] ? `<!doctype html>${files[p]}` : ''); }).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
for (const free of [true, false]) {
  const browser = await chromium.launch(launchOptions({ headless: true, args: free ? ['--disable-frame-rate-limit'] : [] })), cdp = await browser.newBrowserCDPSession();
  const spent = async () => (await cdp.send('SystemInfo.getProcessInfo')).processInfo.reduce((n, p) => n + p.cpuTime, 0);
  try {
    for (const path of Object.keys(files)) {
      const v = await side(browser, { name: 'a', url: `http://127.0.0.1:${server.address().port}/`, ours: true }).window();
      try {
        const t0 = Date.now(); await enter(v, path); await level([v]); await look([v]); const took = Date.now() - t0; const a = await spent(), t = Date.now(); await wait(2000); const b = await spent();
        const drawn = []; for (let i = 0; i < 20; i++) { const t = performance.now(); await v.drawn(); drawn.push(performance.now() - t); }
        console.log(`${free ? 'free ' : '60/s '} ${path.padEnd(12)} ${((b - a) / ((Date.now() - t - drawn.reduce((x, y) => x + y, 0)) / 1000)).toFixed(2)} processors at rest; opened in ${took} ms; drawn() ${(drawn.reduce((x, y) => x + y, 0) / 20).toFixed(1)} ms`);
      } catch (e) { console.log(path, e.message.split('\n')[0]); }
      await v.page.context().close().catch(() => {});
    }
  } finally { await browser.close(); }
}
server.close();
