// The main part of a page has to hold what the page is there for (browser test, two small pages):
//   node fix/parts.test.mjs
// Neither page has a main part. A scripted model gives it to the bread on the one, and to the copyright on the other. The
// finding is gone with either: that is all a second scan can see. A scripted reader, who gets what the parts say and not what
// was written, picks the bread and the bakers. So the first is proven, and the second is handed over.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFix } from './index.js';
import { MockProvider } from './agent/providers.js';

const app = mkdtempSync(join(tmpdir(), 'wrkr-parts-app-')), out = mkdtempSync(join(tmpdir(), 'wrkr-parts-'));
const page = (title, text) => `<!doctype html>
<html lang="en">
<head><title>${title}</title></head>
<body>
<div class="all">
<div class="top"><a href="index.html">Bread</a> <a href="about.html">Bakers</a></div>
<div class="middle"><h1>${title}</h1><p>${text}</p></div>
<div class="foot">Copyright by the bakery</div>
</div>
</body>
</html>
`;
writeFileSync(join(app, 'index.html'), page('Our bread', 'Rye and wheat, every morning.'));
writeFileSync(join(app, 'about.html'), page('Our bakers', 'Three of us, since 1990.'));
const asked = [], again = [];
const provider = new MockProvider((req) => {
  asked.push(req);
  const need = req.schema.required;
  if (need.includes('answer')) return { answer: /^(\d+)\. "Our (bread|bakers) /m.exec(req.user)[1], why: 'the rest is on every page' };
  if (/Your previous edit/.test(req.user)) { again.push(req.user); return { outcome: 'needs-human', edits: [], altConfidence: 'n/a', explanation: 'nothing better' }; }
  const right = /"Our bread /.test(req.user), file = right ? 'index.html' : 'about.html', [, line, text] = new RegExp(`^ *(\\d+)\\| (.*class="${right ? 'middle' : 'foot'}".*)$`, 'm').exec(req.user);
  if (need.includes('edits')) return { outcome: 'fixed', altConfidence: 'n/a', explanation: 'The main part.', edits: [{ file, startLine: Number(line), endLine: Number(line), replacement: text.replace('<div ', '<div role="main" ') }] };
  return { difficulty: 'easy', reason: 'a main part', risk: 'low', sites: [{ file, startLine: Number(line), endLine: Number(line), change: 'role="main"' }] };
});
try {
  const r = await runFix({ repo: app, out, paths: ['/index.html', '/about.html'], pages: 2, test: null, log: (s) => console.error(`  ${s}`), agent: { provider, memory: false } });
  const mains = r.fixes.filter((f) => f.rule === 'axe/landmark-one-main'), at = (file) => mains.find((f) => f.pages.includes(file));
  console.log(mains.map((f) => `${f.pages} ${f.status}: ${f.change ?? ''} ${f.why ?? ''} ${f.advice ?? ''} ${f.basis ?? ''}`).join('\n'));
  assert.equal(mains.length, 2);
  assert.equal(at('/index.html')?.status, 'proven');
  assert.match(at('/index.html').backing, /a second AI, not told which part was written as the main one, picked the same/);
  assert.equal(at('/about.html')?.status, 'finding-gone');
  assert.match(at('/about.html').advice, /its main part does not hold "Our bakers /);
  assert.equal(again.length, 1);
  assert.match(again[0], /picked other ones/, 'the model is told what is wrong with its first edit');
  const readers = asked.filter((q) => q.schema.required.includes('answer'));
  assert.equal(readers.length, 2);
  for (const q of readers) assert.doesNotMatch(q.user, /role=|class=|<div/, 'the reader gets the words, nothing of the markup');
  const plan = asked.find((q) => q.schema.required.includes('sites'));
  assert.match(plan.user, /inside <div>, written as <div> at (index|about)\.html:5/);
  assert.match(plan.user, /2\. <div>, written as <div> at (index|about)\.html:7: "Our /);
  assert.match(readFileSync(join(out, 'fixes.patch'), 'utf8'), /^\+<div role="main" class="middle"/m);
  assert.doesNotMatch(readFileSync(join(out, 'fixes.patch'), 'utf8'), /foot.*role|role="main" class="foot"/);
  assert.match(readFileSync(join(out, 'suggestions.patch'), 'utf8'), /^\+<div role="main" class="foot"/m);
  console.log('parts: the main part that holds the bread is proven, the one that holds the copyright is a suggestion');
} finally { for (const d of [app, out]) rmSync(d, { recursive: true, force: true }); }
