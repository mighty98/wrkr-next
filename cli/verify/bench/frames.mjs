// What does a page cost that moves without an end, when the browser draws as often as it can? verify opens the browser with
// --disable-frame-rate-limit. The page of fixtures/small/gallery turns and swells for ever; the other one stands still.
//   node cli/verify/bench/frames.mjs [seconds for each, 8]
import { chromium } from 'playwright';
import { cpus, freemem } from 'node:os';
import { launchOptions } from '../../../engine/browser.js';

const SECONDS = Number(process.argv[2] ?? 8), wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const MOVES = '<!doctype html><style>@keyframes turn { to { transform: rotate(1turn) } } .busy { animation: turn 1s linear infinite; display: inline-block }</style><h1>Gallery</h1><svg class="busy" width="20" height="20"><circle cx="10" cy="10" r="8"><animate attributeName="r" values="4;8;4" dur="1s" repeatCount="indefinite"/></circle></svg>', RESTS = '<!doctype html><h1>Gallery</h1>';
const spent = () => cpus().reduce((s, { times: t }) => ({ idle: s.idle + t.idle, all: s.all + t.user + t.nice + t.sys + t.idle + t.irq }), { idle: 0, all: 0 });
console.log(`${process.platform}, ${cpus().length} processors`);
for (const free of [false, true]) for (const [name, html] of [['stands still', RESTS], ['moves', MOVES]]) for (const many of [1, 4, 8]) {
  const browser = await chromium.launch(launchOptions({ headless: true, args: free ? ['--disable-frame-rate-limit'] : [] }));
  try {
    const pages = []; for (let i = 0; i < many; i++) { const p = await (await browser.newContext({ reducedMotion: 'reduce' })).newPage(); await p.setContent(html); pages.push(p); }
    await wait(1000); const a = spent(), slow = [], end = Date.now() + SECONDS * 1000;
    // What a check waits for all the time: an answer of a page that is there, and a new page.
    let made = 0; while (Date.now() < end) { let t = Date.now(); await pages[0].evaluate('1'); slow.push(Date.now() - t); t = Date.now(); const c = await browser.newContext(); await c.newPage(); made = Math.max(made, Date.now() - t); await c.close(); await wait(200); }
    const b = spent(), frames = await pages[0].evaluate('new Promise((ok) => { let n = 0; const t = performance.now(), on = () => { n++; if (performance.now() - t > 1000) ok(n); else requestAnimationFrame(on); }; on(); })');
    console.log(`${free ? 'as often as it can' : 'as a screen does '}, ${many} page${many > 1 ? 's' : ' '} that ${name}: ${Math.round(100 * (1 - (b.idle - a.idle) / (b.all - a.all)))}% of the machine at work, ${frames} frames in a second, an answer at most ${Math.max(...slow)} ms, a new page at most ${made} ms, ${Math.round(freemem() / 1048576)} MB free`);
  } catch (e) { console.log(`${free ? 'as often as it can' : 'as a screen does '}, ${many} that ${name}: ${e.message.split('\n')[0]}`); } finally { await browser.close().catch(() => {}); }
}
