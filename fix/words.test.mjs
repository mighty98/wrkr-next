// A fix whose words nobody checked is not delivered as proven (browser test, one small page):
//   node fix/words.test.mjs
// The page has a button that lowers a number, drawn as a minus, and a text that is too pale. A
// scripted model names the button "Remove", which is wrong. The finding is gone all the same: that is
// what the proof sees. So the name goes to suggestions.patch as something to read, the colour is
// measured again without it and delivered.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFix } from './index.js';
import { MockProvider } from './agent/providers.js';

const app = mkdtempSync(join(tmpdir(), 'wrkr-words-app-'));
const out = mkdtempSync(join(tmpdir(), 'wrkr-words-'));
const button = '<button class="less" onclick="n.textContent--"><svg width="24" height="24"><path d="M4 12h16" stroke="#000"/></svg></button>';
writeFileSync(join(app, 'index.html'), `<!doctype html>
<html lang="en">
<head><title>Counter</title>
<style>
.note { color: #aaa; }
</style>
</head>
<body>
<main>
<h1>Tickets</h1>
${button}
<span id="n">2</span>
<p class="note">You can order up to ten tickets.</p>
</main>
</body>
</html>
`);
const line = readFileSync(join(app, 'index.html'), 'utf8').split('\n').indexOf(button) + 1;
const provider = new MockProvider((req) => (req.schema.required.includes('difficulty')
  ? { difficulty: 'easy', reason: 'a name', risk: 'low', sites: [{ file: 'index.html', startLine: line, endLine: line, change: 'aria-label' }] }
  : { outcome: 'fixed', altConfidence: 'n/a', explanation: 'the icon is a minus', edits: [{ file: 'index.html', startLine: line, endLine: line, replacement: button.replace('<button', '<button aria-label="Remove"') }] }));
try {
  const r = await runFix({ repo: app, out, test: null, log: (s) => console.error(`  ${s}`), agent: { provider, memory: false } });
  const of = (rule) => r.fixes.find((f) => f.rule === rule);
  assert.equal(of('axe/button-name').status, 'finding-gone', JSON.stringify(of('axe/button-name')));
  assert.match(of('axe/button-name').advice, /nobody checked/);
  assert.equal(of('axe/color-contrast').status, 'proven', JSON.stringify(of('axe/color-contrast')));
  const patch = readFileSync(join(out, 'fixes.patch'), 'utf8');
  assert.doesNotMatch(patch, /aria-label/);
  assert.match(patch, /^-\.note \{ color: #aaa; \}/m);
  assert.match(readFileSync(join(out, 'suggestions.patch'), 'utf8'), /^\+<button aria-label="Remove"/m);
  assert.equal(r.summary.measurements.at(-1).label, 'delivered', 'measured as delivered: without the name');
  assert.deepEqual([r.summary.proven, r.summary.findingGone, r.summary.provenBy.agent], [1, 1, 0]);
  assert.match(readFileSync(join(out, 'FIXES.md'), 'utf8'), /## To read before use/);
  console.log('words: the wrong name is a suggestion, the colour is proven without it');
} finally { for (const d of [app, out]) rmSync(d, { recursive: true, force: true }); }
