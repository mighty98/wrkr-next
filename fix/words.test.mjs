// A name has to say what its control does, and a reader has to find that out from the name alone (browser test, one small page):
//   node fix/words.test.mjs
// Two buttons without a name, drawn as a minus and a plus, count tickets. A scripted model calls the minus "Remove", which
// is wrong, and the plus "One ticket more". The finding is gone with either: that is all a second scan can see. The
// scripted reader takes "Remove" for the button that empties the order. So that name goes to suggestions.patch with what it
// was taken for; the other is proven, and so is the colour of a text that was too pale, measured again as delivered.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFix } from './index.js';
import { MockProvider } from './agent/providers.js';

const app = mkdtempSync(join(tmpdir(), 'wrkr-words-app-')), out = mkdtempSync(join(tmpdir(), 'wrkr-words-'));
writeFileSync(join(app, 'index.html'), `<!doctype html>
<html lang="en">
<head><title>Tickets</title>
<style>
.note { color: #aaa; }
</style>
</head>
<body>
<main>
<h1>Your order</h1>
<button class="less" onclick="n.textContent--"><svg width="24" height="24"><path d="M4 12h16" stroke="#000"/></svg></button>
<span id="n">2</span>
<button class="more" onclick="n.textContent++"><svg width="24" height="24"><path d="M4 12h16M12 4v16" stroke="#000"/></svg></button>
<p><button onclick="n.textContent = 'none'">Empty the order</button></p>
<p class="note">You can order up to ten tickets.</p>
</main>
</body>
</html>
`);
const asked = [];
const provider = new MockProvider((req) => {
  asked.push(req);
  if (req.schema.required.includes('names')) return { names: [...req.user.matchAll(/^Control (\d+):[\s\S]*?both times it (.*)$/gm)].map((m) => ({ control: Number(m[1]), name: /to "3"/.test(m[2]) ? 'One ticket more' : 'Remove', why: 'the icon' })) };
  const things = [...req.user.matchAll(/^([A-Z])\. (.*)$/gm)], of = (text) => things.find((x) => x[2].includes(text))[1];
  return { picks: [...req.user.matchAll(/^(\d+)\. "(.*)"$/gm)].map((m) => ({ name: Number(m[1]), does: m[2] === 'Remove' ? of('to "none"') : of('to "3"') })) };
});
try {
  const r = await runFix({ repo: app, out, test: null, log: (s) => console.error(`  ${s}`), agent: { provider, memory: false } });
  const names = r.fixes.filter((f) => f.rule === 'axe/button-name'), less = names.find((f) => f.change?.includes('Remove')), more = names.find((f) => f.change?.includes('more'));
  assert.equal(less.status, 'finding-gone', JSON.stringify(less));
  assert.match(less.advice, /changes the text "2" to "1".*expected something else: changes the text "2" to "none"/);
  assert.equal(more.status, 'proven', JSON.stringify(more));
  assert.match(more.basis, /found that among 3 things/);
  const again = asked.filter((q) => q.schema.required.includes('names'));
  assert.equal(again.length, 2, 'the name that failed is asked for once more');
  assert.match(again[1].user, /The name "Remove" was tried/);
  for (const q of asked.filter((x) => x.schema.required.includes('picks'))) assert.doesNotMatch(q.user, /svg|class=|aria-label|Pressed/, 'the reader gets the names and the list, nothing of the controls');
  assert.equal(r.fixes.find((f) => f.rule === 'axe/color-contrast').status, 'proven', JSON.stringify(r.summary.visual));
  const patch = readFileSync(join(out, 'fixes.patch'), 'utf8');
  assert.match(patch, /^\+<button aria-label="One ticket more"/m);
  assert.doesNotMatch(patch, /Remove/);
  assert.match(patch, /^-\.note \{ color: #aaa; \}/m);
  assert.match(readFileSync(join(out, 'suggestions.patch'), 'utf8'), /^\+<button aria-label="Remove"/m);
  assert.equal(r.summary.measurements.at(-1).label, 'delivered', 'measured as delivered: without the name that failed');
  console.log('words: the name that was taken for something else is a suggestion, the one that says it is proven');
} finally { for (const d of [app, out]) rmSync(d, { recursive: true, force: true }); }
