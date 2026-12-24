// What a page announces in its alert and live regions is captured whole, a
// fading-in toast at opacity 0 too (render.js alerts):
//   node engine/state/alerts.test.mjs
// The visible text leaves out what is transparent; a toast caught at the
// start of its enter transition said nothing there. Its alert region is read
// whole: coverage-from-run brokenReason judges the error it announces.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const { Renderer } = await import('./render.js');
const app = () => {
  document.body.innerHTML = '<main><h1>Projects</h1><p>Your projects are listed here</p></main>'
    + '<div role="alert" style="opacity:0">State does not match, refusing to continue!</div>'
    + '<div aria-live="polite">3 results</div>'
    + '<div role="alert" style="display:none">Hidden, never shown</div>';
};
const server = createServer((req, res) => {
  if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(`(${app})();`);
  res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const r = await new Renderer(`http://127.0.0.1:${server.address().port}/`, { log: () => {} }).start();
try {
  const m = await r.render('/', { bodies: {}, storage: null, override: null });
  assert.deepEqual(m.alerts, ['State does not match, refusing to continue!', '3 results'], JSON.stringify(m.alerts));
  assert.ok(!/refusing/.test(m.screen), 'the transparent toast is not in the visible text');
  const { brokenReason } = await import('../static/coverage-from-run.mjs');
  assert.match(brokenReason({ at: '/', screen: m.screen, text: m.screen, textLength: m.textLength, errors: [], alerts: m.alerts }), /^announces an error/);
  console.log('alerts: ok');
} finally {
  await r.close();
  server.close();
}
