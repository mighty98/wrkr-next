// A colour is repaired for every way somebody meets the text, and one repair is not blamed for another (browser test, one page):
//   node fix/colour.test.mjs
// Four texts are too pale. The note is simply made darker. The link has a colour of its own under the pointer that nobody
// can read: its repair is handed over, with that said. The word on the pill changes what is behind it when it is tabbed to.
// The date and the hint get one new colour name from a scripted model; beside the hint stands a link that its darker text
// would hide, so the hint's repair goes and the date's stays, though both need the edit that defines the name.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFix } from './index.js';
import { MockProvider } from './agent/providers.js';

const app = mkdtempSync(join(tmpdir(), 'wrkr-colour-app-')), out = mkdtempSync(join(tmpdir(), 'wrkr-colour-'));
const css = `:root {
  --pale: #aaa;
  --ink: #333;
}
body { color: var(--ink); background: #fff; }
.note { color: #aaa; }
.more { color: #aaa; }
.more:hover { color: #bbb; }
.pill { color: #999; border: 0; background: #fff; }
.pill:focus-visible { background: #777; }
.date { color: var(--pale); }
.hint { color: var(--pale); }
.line a { color: #333; text-decoration: none; }
`;
writeFileSync(join(app, 'page.css'), css);
writeFileSync(join(app, 'index.html'), `<!doctype html>
<html lang="en">
<head><title>News</title><link rel="stylesheet" href="page.css"></head>
<body>
<main>
<h1>News</h1>
<p class="note">Three new articles this week.</p>
<p><a class="more" href="#all">All articles</a></p>
<button class="pill" type="button">Follow</button>
<p class="date">24 December</p>
<p class="line"><span class="hint">You can read all of these offline, see</span> <a href="#how">how that works</a></p>
</main>
</body>
</html>
`);
const rows = css.split('\n'), at = (t) => rows.findIndex((l) => l.includes(t)) + 1;
const provider = new MockProvider((req) => {
  const cls = /^Rendered element: <\w+ class="(\w+)"/m.exec(req.user)?.[1], own = at(`.${cls} {`), name = at('--pale:');
  if (req.schema.required.includes('difficulty')) return { difficulty: 'hard', reason: 'a colour', risk: 'low', sites: [name, own].map((l) => ({ file: 'page.css', startLine: l, endLine: l, change: 'the colour' })) };
  return { outcome: 'fixed', altConfidence: 'n/a', explanation: 'a darker step', edits: [{ file: 'page.css', startLine: name, endLine: name, replacement: '  --pale: #aaa;\n  --pale-strong: #737373;' }, { file: 'page.css', startLine: own, endLine: own, replacement: `.${cls} { color: var(--pale-strong); }` }] };
});
try {
  const r = await runFix({ repo: app, out, test: null, log: (s) => console.error(`  ${s}`), agent: { provider, memory: false } });
  const before = JSON.parse(readFileSync(join(out, 'reports', 'before', 'report.json'), 'utf8'));
  const of = (cls) => r.fixes.find((f) => f.rule === 'axe/color-contrast' && before.findings.find((x) => x.fingerprint === f.fingerprint).evidence.excerpt.includes(`class="${cls}"`));
  const say = (f) => `${f?.status} ${f?.why ?? ''} ${f?.advice ?? ''}`;
  for (const c of ['note', 'more', 'pill', 'date', 'hint']) console.log(`${c}: ${say(of(c))}`);
  assert.equal(of('note').status, 'proven', say(of('note')));
  assert.equal(of('more').status, 'finding-gone');
  assert.match(of('more').advice, /under the pointer it is #bbbbbb, 1\.92:1, and needs 4\.5:1/);
  assert.equal(of('pill').status, 'finding-gone');
  assert.match(of('pill').advice, /with the keyboard on it/);
  assert.equal(of('date').status, 'proven', say(of('date')));
  assert.equal(of('hint').status, 'rejected', say(of('hint')));
  assert.match(of('hint').why, /regressed when applied alone/);
  const patch = readFileSync(join(out, 'fixes.patch'), 'utf8');
  assert.match(patch, /^\+ {2}--pale-strong: #737373;/m);
  assert.match(patch, /^\+\.date \{ color: var\(--pale-strong\); \}/m);
  assert.doesNotMatch(patch, /^[+-]\.(hint|more|pill)/m);
  console.log('colour: two proven, two handed over for what happens when they are touched, one left out alone');
} finally { for (const d of [app, out]) rmSync(d, { recursive: true, force: true }); }
