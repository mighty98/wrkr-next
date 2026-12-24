// A value the engine didn't know, printed as JSON, is garbage on the page:
// on a local page (no network):
//   node --test engine/state/printed-unknown.test.mjs
// An unknown is the engine's placeholder object; printed with
// JSON.stringify it shows "{}" (Vikunja's admin overview: "USERS {} PROJECTS
// {} TASKS {} TEAMS {}"), which no garbage check saw, so the state counted
// as clean. A page that prints "{}" itself (a JSON field's empty value, a
// code sample) is not garbage: only a render that printed one of the
// engine's unknowns counts its "{}".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Renderer } from './render.js';
import { brokenReason } from '../static/coverage-from-run.mjs';

const page = (script) => `<!doctype html><html lang="en"><head><title>t</title></head><body><main></main><script>${script}</script></body></html>`;
const PRINTS = page(`fetch('/api/overview').then((r) => r.json()).then((d) => {
  document.querySelector('main').textContent = 'Overview Users ' + JSON.stringify(d.users) + ' Projects ' + JSON.stringify(d.projects);
});`);
const LITERAL = page(`fetch('/api/overview').then((r) => r.json()).then((d) => {
  document.querySelector('main').textContent = 'Settings JSON field default value {} for ' + d.name;
});`);

test('an unknown printed as JSON is counted, and the state is degraded; a page\'s own {} is not', async () => {
  const pages = { '/prints': PRINTS, '/literal': LITERAL };
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(pages[req.url] ?? PRINTS));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const renderer = await new Renderer(`http://127.0.0.1:${port}/prints`, { concurrency: 1, log: () => {} }).start();
  try {
    const unknown = await renderer.render('/prints', { bodies: { [`GET 127.0.0.1:${port}/api/overview`]: { users: { __wrkrp: 1 }, projects: { __wrkrp: 1 } } }, storage: null });
    assert.match(unknown.screen, /Users \{\} Projects \{\}/);
    assert.equal(unknown.garbage['{}'], 2, JSON.stringify(unknown.garbage));
    const known = await renderer.render('/literal', { bodies: { [`GET 127.0.0.1:${port}/api/overview`]: { name: 'zq-name' } }, storage: null });
    assert.match(known.screen, /default value \{\} for zq-name/);
    assert.ok(!known.garbage['{}'], JSON.stringify(known.garbage));
  } finally {
    await renderer.close();
    server.close();
  }
  // Coverage: a state that printed unknowns is degraded; the same text without that is a page.
  const text = 'Overview Users {} Projects {} and the rest of the admin page';
  assert.match(brokenReason({ at: '/admin', text, screen: text, textLength: text.length, printedUnknown: 2 }) ?? '', /\{\}/);
  assert.equal(brokenReason({ at: '/admin', text, screen: text, textLength: text.length }), null);
});
