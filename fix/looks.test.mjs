// A repair may not take away what a look says about a state (browser test, one small page):
//   node fix/looks.test.mjs
// Three texts are too pale. A link in the menu is pale because its page is the open one (aria-current): a scripted model takes the
// paleness away, and the link looks like any other. That is a suggestion, and it says what is gone with it. The green that "Sign in"
// is written in is the ground of a button as well, which gets a little darker under the pointer: with the new green alone the button
// would get lighter there, so it is handed over too. The date is simply made darker: proven.
// Then the comparison by itself, for a class the code puts on a link that is switched off, and for a build that keeps every look.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFix } from './index.js';
import { MockProvider } from './agent/providers.js';
import { chromium } from 'playwright';
import { looksLost, takenBy } from './looks.js';

const app = mkdtempSync(join(tmpdir(), 'wrkr-looks-app-')), out = mkdtempSync(join(tmpdir(), 'wrkr-looks-'));
const css = `:root {
  --brand: #33aa44;
  --brand-hover: #2b8e3a;
}
body { color: #333; background: #fff; }
a { color: #333; }
.date { color: #aaa; }
.sign { color: var(--brand); }
.go { background: var(--brand); color: #000; border: 0; padding: 8px 16px; transition: background 0.3s; }
.go:hover { background: var(--brand-hover); }
.item[aria-current] { opacity: 0.4; }
`;
writeFileSync(join(app, 'page.css'), css);
writeFileSync(join(app, 'index.html'), `<!doctype html>
<html lang="en">
<head><title>Chat</title><link rel="stylesheet" href="page.css"></head>
<body>
<main>
<h1>Chat</h1>
<p><a class="item" href="#keys" aria-current="page">Your keys</a> <a class="item" href="#help">Help</a></p>
<p class="sign">Sign in to go on</p>
<button class="go" type="button">Start</button>
<p class="date">24 December</p>
</main>
</body>
</html>
`);
const line = (text, t) => text.split('\n').findIndex((l) => l.includes(t)) + 1;
const provider = new MockProvider((req) => {
  if (req.schema.required.includes('apart')) return { names: [{ name: '--brand', value: 'new value', lines: [1], why: 'the green of the app' }], steps: [], apart: [] };
  if (req.schema.required.includes('belongs')) return { belongs: 'none', why: 'nothing fits' };
  const keys = /^Rendered element: <a [^>]*aria-current/m.test(req.user), at = keys ? line(css, '[aria-current]') : line(css, '.sign');
  if (req.schema.required.includes('difficulty')) return { difficulty: 'easy', reason: 'a colour', risk: 'low', sites: [{ file: 'page.css', startLine: at, endLine: at, change: 'the colour' }] };
  if (/Your previous edit/.test(req.user)) { return { outcome: 'needs-human', edits: [], altConfidence: 'n/a', explanation: 'nothing better' }; }
  return { outcome: 'fixed', altConfidence: 'n/a', explanation: 'full strength', edits: [{ file: 'page.css', startLine: at, endLine: at, replacement: '.item[aria-current] { opacity: 1; }' }] };
});
try {
  const r = await runFix({ repo: app, out, test: null, visual: false, log: (s) => console.error(`  ${s}`), agent: { provider, memory: false } });
  const before = JSON.parse(readFileSync(join(out, 'reports', 'before', 'report.json'), 'utf8'));
  const of = (t) => r.fixes.find((f) => f.rule === 'axe/color-contrast' && before.findings.find((x) => x.fingerprint === f.fingerprint).evidence.excerpt.includes(t)), say = (f) => `${f?.status} ${f?.why ?? ''} ${f?.advice ?? ''}`;
  for (const t of ['24 December', 'Sign in', 'Your keys']) console.log(`${t}: ${say(of(t))}`);
  assert.equal(of('24 December').status, 'proven', say(of('24 December')));
  assert.equal(of('Sign in').status, 'finding-gone', say(of('Sign in')));
  assert.match(of('Sign in').advice, /a look that tells a state is gone with it\. On "Start" \(\/\), under the pointer .*background #33aa44 became #2b8e3a, now #298736 becomes #2b8e3a \(1\.\d+:1 apart, now 1\.\d+:1 and the other way round\)/);
  assert.equal(of('Your keys').status, 'finding-gone', say(of('Your keys')));
  assert.match(of('Your keys').advice, /On this element, the state aria-current cannot be seen any more: opacity none became 0\.4, now both are none\. .*does not say plainly which colour/);

  const at = (html) => `data:text/html,${encodeURIComponent(`<!doctype html><html lang="en"><head><style>a { color: #446 } .go { background: #3a4 } .go:hover { background: #2b8e3a } ${html}</style></head><body><a class="panel is-off" href="#x">Settings</a><button class="go">Start</button></body></html>`)}`;
  const place = { path: [1, 0], tag: 'a', excerpt: '<a class="panel is-off" href="#x">Settings</a>' }, browser = await chromium.launch();
  const lost = async (before, after) => (await looksLost([{ id: 'x', page: '/', place, but: ['class'], switched: ['is-off'] }], { before: at(before), after: at(after), pages: ['/'], open: async (url) => { const page = await browser.newPage(); await page.goto(url); return { page, close: () => page.close() }; } }));
  try {
    const gone = await lost('.is-off { opacity: 0.5 }', '.is-off { opacity: 1 }');
    assert.deepEqual([gone.unseen.size, gone.lost.map((x) => [x.id, x.why])], [0, [['x', 'the state `is-off` cannot be seen any more: opacity none became 0.5, now both are none']]]);
    // (Paler is not the only way to look switched off.)
    assert.deepEqual((await lost('.is-off { opacity: 0.5 }', '.is-off { text-decoration: line-through }')).lost, []);
    const hover = await lost('', '.go { background: #298736 }');
    assert.deepEqual(hover.lost.map((x) => [x.id, x.name]), [[null, 'Start']]);
    assert.deepEqual((await lost('', '.go { background: #298736 } .go:hover { background: #216e2d }')).lost, []);

    // What else takes the colour an edit changes: found in the two builds, each text of it read or not. What does not take it is not in the boxes.
    const shop = (soft, foot) => `data:text/html,${encodeURIComponent(`<!doctype html><html lang="en"><head><style>:root { --soft: ${soft} } body { background: #fff; color: #222; margin: 0 } p, input { display: block; height: 20px; margin: 0; padding: 0; border: 0 } .date { color: var(--soft) } .date::before { content: "on " } input::placeholder { color: var(--soft) } .foot { ${foot} color: var(--soft) }</style></head><body><p class="date">24 December</p><p>Bread</p><input placeholder="Search" aria-label="Search"><p class="foot">Closed</p></body></html>`)}`;
    const takes = async (foot) => (await takenBy({ before: shop('#aaa', foot), after: shop('#666', foot), pages: ['/'], open: async (url) => { const page = await browser.newPage(); await page.goto(url); return { page, close: () => page.close() }; } })).get('/');
    const read = await takes('');
    assert.deepEqual([read.why, read.unread, read.texts], [undefined, [], 4], JSON.stringify(read));
    assert.deepEqual([...new Set(read.boxes.map((b) => b.y0))].sort((a, b) => a - b), [0, 40, 60], 'the bread takes another colour');
    assert.deepEqual((await takes('background: #222;')).unread, ['"Closed" takes the colour too and is #666666 on #222222, 2.77:1, and needs 4.5:1']);
  } finally { await browser.close(); }
  console.log('looks: passed');
} finally { rmSync(app, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
