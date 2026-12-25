// What a check presses, it presses in a second copy of the page, and that has to be the page (browser test, small pages):
//   node --test engine/copies.test.mjs
// An app draws itself after "load", and listens at its buttons or at the document; a page can be another one each time it is
// opened. The same fault is found every time, what did not come is named, and a check that got to nothing says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { check } from './check.js';

const page = (body, script) => `<!doctype html><html lang="en"><head><title>Words</title><style>#d { position: fixed; top: 100px; left: 100px }</style></head><body>${body}<script>${script}</script></body></html>`;
const APP = '<header><button id="t">?</button></header><a href="#a">First</a><a href="#b">Second</a><div id="word">Guess</div><div id="d" hidden>How to play <a href="#more">More</a></div><p id="out"></p>';
const OPEN = "document.getElementById('d').hidden = false", TURN = "document.getElementById('out').textContent += 'x'";
/** Drawn by a script, some time after "load". */
const later = (html, then, ms = 300) => page('<div id="app"></div>', `addEventListener('load', () => setTimeout(() => { document.getElementById('app').innerHTML = ${JSON.stringify(html)}; ${then} }, ${ms}));`);
const OWN = `document.getElementById('t').onclick = () => { ${OPEN} }; document.getElementById('word').onclick = () => { ${TURN} };`;
const AT_DOCUMENT = `document.addEventListener('click', (e) => { if (e.target.closest('#t')) ${OPEN}; });`;

const LAYER = 'wrkr/layer-opens-without-focus', WORD = 'wrkr/click-not-keyboard-accessible';
/** Each page as the server gives it the nth time it is asked for it. -> what was found, what was left out. */
async function run(give, only = ['pointer', 'layers']) {
  let n = 0;
  const server = createServer((req, res) => { if (req.url !== '/') { res.writeHead(404); return void res.end(); } res.writeHead(200, { 'content-type': 'text/html' }); res.end(give(n++)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch();
  try {
    const p = await (await browser.newContext()).newPage();
    await p.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'networkidle' });
    await check(p, { only });
    return await p.evaluate(() => ({ rules: [...new Set(window.__wrkr.findings.map((f) => f.rule))].sort(), all: window.__wrkr.findings.map((f) => [f.rule, f.el.id, f.kind]), tried: window.__wrkr.tried ?? [], errors: window.__wrkr.checkErrors }));
  } finally { await browser.close(); server.close(); }
}

test('an app that draws itself after "load" is tried every time, wherever it listens', async () => {
  for (let i = 0; i < 3; i++) {
    const own = await run(() => later(APP, OWN));
    assert.ok(own.rules.includes(LAYER) && own.rules.includes(WORD), `its buttons listen, run ${i + 1}: ${JSON.stringify(own)}`);
    // (The buttons are there from the start, and the document begins to listen later: a press before that does nothing.)
    const doc = await run(() => page(APP, `addEventListener('load', () => setTimeout(() => { ${AT_DOCUMENT} }, 300));`), ['layers']);
    assert.ok(doc.rules.includes(LAYER), `the document listens, run ${i + 1}: ${JSON.stringify(doc)}`);
    for (const r of [own, doc]) assert.deepEqual([r.tried.filter((t) => t.check === 'copy'), r.errors], [[], []]);
  }
});

test('a page that is never the same twice is tried as far as it comes, and says what did not come', async () => {
  const t0 = Date.now();
  const r = await run((n) => later(`${APP.replace('Guess', ['Crane', 'Slate', 'Audio'][n % 3])}${n ? '<a href="#c">Third</a>' : '<button>Only once</button><button>Never again</button>'}`, OWN));
  assert.ok(r.rules.includes(LAYER) && r.rules.includes(WORD), JSON.stringify(r));
  const copy = r.tried.find((t) => t.check === 'copy');
  assert.match(copy.why, /^2 did not come.*<button> "Only once", <button> "Never again"/);
  assert.equal(copy.tried, copy.of - 2);
  assert.deepEqual([copy.rules, r.errors], [[], []], 'no check failed for it');
  console.log(`  never the same twice: ${Math.round((Date.now() - t0) / 100) / 10} s`);
});

test('a check that got to nothing says so, for its own rules', async () => {
  const r = await run((n) => (n ? page('<p>Closed for today</p>', '') : later(APP, OWN)));
  assert.deepEqual(r.rules, []);
  assert.deepEqual(r.errors.map((e) => [e.check, /^tried 0 of \d+: /.test(e.error), e.rules.includes(e.check === 'layers' ? LAYER : WORD)]).sort(), [['layers', true, true], ['pointer', true, true]], JSON.stringify(r));
});

test('what the walk with the keyboard has answered is not asked again, and one control nobody can tab to is told once', async () => {
  const r = await run(() => page('<a id="a" href="#x">One</a> <button id="b">Two</button> <div id="c" role="button">Three</div>', ''), ['ibm', 'dom', 'keyboard']);
  const of = (id) => r.all.filter(([, x]) => x === id).map(([rule]) => rule);
  for (const id of ['a', 'b']) assert.deepEqual(of(id).filter((x) => /style_focus_visible|unobscured/.test(x)), [], JSON.stringify(r.all));
  assert.equal(of('c').filter((x) => /role-not-focusable|widget_tabbable_exists/.test(x)).length, 1, JSON.stringify(r.all));
});
