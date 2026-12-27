// Measuring only: every event the browser and Playwright give for a page with a worker, raw and in order.
//   node cli/verify/bench/told.mjs
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../../../engine/browser.js';

const js = 'onmessage = (e) => postMessage(e.data + 1);';
const pages = { '/file': "const w = new Worker('/w.js'); w.onmessage = () => {}; w.postMessage(1);", '/text': `const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(js)}]))); w.onmessage = () => {}; w.postMessage(1);` };
const s = createServer((q, r) => { r.setHeader('content-type', q.url === '/w.js' ? 'text/javascript' : 'text/html').end(q.url === '/w.js' ? js : pages[q.url] ? `<!doctype html><script>${pages[q.url]}</script>` : ''); }).listen(0, '127.0.0.1');
await new Promise((ok) => s.once('listening', ok));
for (const path of Object.keys(pages)) {
  const browser = await chromium.launch(launchOptions({ headless: true })), context = await browser.newContext(), page = await context.newPage(), t0 = Date.now(), say = (who, what) => console.log(`${String(Date.now() - t0).padStart(5)} ${who} ${what}`);
  console.log(`\n${path}`);
  for (const e of ['request', 'requestfinished', 'requestfailed']) page.on(e, (q) => say('playwright', `${e} ${q.resourceType()} ${q.url()}`));
  page.on('worker', (w) => { say('playwright', `worker ${w.url()}`); w.on('close', () => say('playwright', `worker over ${w.url()}`)); });
  const raw = (who, d) => { for (const e of ['requestWillBeSent', 'responseReceived', 'dataReceived', 'loadingFinished', 'loadingFailed'].map((k) => `Network.${k}`).concat('Target.attachedToTarget', 'Target.targetCreated', 'Target.targetInfoChanged', 'Target.targetDestroyed', 'Target.receivedMessageFromTarget')) d.on(e, (x) => say(who, `${e} ${JSON.stringify({ id: x.requestId, type: x.type, url: x.request?.url ?? x.response?.url, frame: x.frameId, loader: x.loaderId, target: x.targetInfo && { type: x.targetInfo.type, url: x.targetInfo.url }, said: x.message?.slice(0, 200), ...(x.canceled ? { canceled: true, error: x.errorText } : {}) })}`)); };
  const cdp = await context.newCDPSession(page), all = await browser.newBrowserCDPSession(); raw('page   ', cdp); raw('browser', all);
  await cdp.send('Network.enable'); await all.send('Target.setDiscoverTargets', { discover: true });
  await page.goto(`http://127.0.0.1:${s.address().port}${path}`); await page.waitForTimeout(3000); await browser.close();
}
s.closeAllConnections(); s.close();
