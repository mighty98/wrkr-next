// A colour is repaired for every way somebody meets the text, and one repair is not blamed for another (browser test, one page):
//   node fix/colour.test.mjs
// Four texts are too pale. The note is simply made darker. The link has a colour of its own under the pointer that nobody
// can read: its repair is handed over, with that said. The word on the pill changes what is behind it when it is tabbed to.
// A scripted model is asked once for all that take the pale colour by its name. The date, the hint and the tag get one new name; beside the hint stands a link that its darker text
// would hide, so the hint's repair goes and the date's stays, though both need the edit that defines the name. They keep the colour
// their author gave them, only darker: nobody is asked whether it belongs to them, and that is said. The author's line and the
// photographer's take another colour, the one of the main text, and there a second reader is asked, who sees the place in every
// colour: for the photographer's the same is chosen, for the author's another, and that one is handed over.
// The line below it is set apart and gets a plain colour where the project takes a named one: a person decides, with both to see.
// The tag's new colour is gone under the pointer: the model is told so, has nothing better, and its first
// edit stays a suggestion. The last line has a dark ground for who asks for dark colours: made darker for the light one, it is lost there, and that is said.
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
.by { color: var(--pale); }
.who { color: var(--pale); }
.tag { color: var(--pale); }
.tag:hover { color: #bbb; }
.sub { color: var(--pale); }
.line a { color: #333; text-decoration: none; }
.dusk { color: #aaa; }
@media (prefers-color-scheme: dark) { .dusk { background: #1a1a1a; } }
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
<p><a class="tag" href="#gardens">Gardens</a></p>
<p class="by">Written by nobody</p>
<p class="who">Pictures by somebody</p>
<p class="sub">Read them on the train</p>
<p class="line"><span class="hint">You can read all of these offline, see</span> <a href="#how">how that works</a></p>
<p class="dusk">Good evening</p>
</main>
</body>
</html>
`);
const rows = css.split('\n'), at = (t) => rows.findIndex((l) => l.includes(t)) + 1;
const seen = [], again = [], together = [];
const provider = new MockProvider((req) => {
  const cls = /^Rendered element: <\w+ class="(\w+)"/m.exec(req.user)?.[1], own = at(`.${cls} {`), name = at('--pale:');
  if (req.schema.required.includes('apart')) {
    together.push(req.user);
    const line = (c) => Number(new RegExp(`^(\\d+)\\. \`\\.${c}\``, 'm').exec(req.user)[1]);
    return { names: [{ name: '--pale-strong', value: 'new name', lines: ['date', 'hint', 'tag'].map(line), why: 'they step back' }, { name: '--ink', value: 'as it is', lines: ['by', 'who'].map(line), why: 'the main colour' }], apart: [{ line: line('sub'), why: 'it needs a colour of its own' }] };
  }
  if (req.schema.required.includes('belongs')) { seen.push(req); const who = /^The text: <p class="who"/m.test(req.user); return { belongs: (who ? /^([A-Z])\. .*`--ink`/m : /^([A-Z])\. .*a new colour/m).exec(req.user)[1], why: who ? 'it is read like the text' : 'it stands back beside the text' }; }
  if (cls === 'tag' && /Your previous edit/.test(req.user)) { again.push(req.user); return { outcome: 'needs-human', edits: [], altConfidence: 'n/a', explanation: 'nothing better' }; }
  if (cls === 'sub') return req.schema.required.includes('difficulty') ? { difficulty: 'easy', reason: 'a colour', risk: 'low', sites: [{ file: 'page.css', startLine: own, endLine: own, change: 'the colour' }] }
    : { outcome: 'fixed', altConfidence: 'n/a', explanation: 'a plain one', edits: [{ file: 'page.css', startLine: own, endLine: own, replacement: '.sub { color: #707070; }' }] };
  if (req.schema.required.includes('difficulty')) return { difficulty: 'hard', reason: 'a colour', risk: 'low', sites: [name, own].map((l) => ({ file: 'page.css', startLine: l, endLine: l, change: 'the colour' })) };
  return { outcome: 'fixed', altConfidence: 'n/a', explanation: 'a darker step', edits: [{ file: 'page.css', startLine: name, endLine: name, replacement: '  --pale: #aaa;\n  --pale-strong: #767676;' }, { file: 'page.css', startLine: own, endLine: own, replacement: `.${cls} { color: var(--pale-strong); }` }] };
});
try {
  const r = await runFix({ repo: app, out, test: null, log: (s) => console.error(`  ${s}`), agent: { provider, memory: false } });
  const before = JSON.parse(readFileSync(join(out, 'reports', 'before', 'report.json'), 'utf8'));
  const of = (cls) => r.fixes.find((f) => f.rule === 'axe/color-contrast' && before.findings.find((x) => x.fingerprint === f.fingerprint).evidence.excerpt.includes(`class="${cls}"`));
  const say = (f) => `${f?.status} ${f?.why ?? ''} ${f?.advice ?? ''}`;
  for (const c of ['note', 'more', 'pill', 'date', 'hint', 'by', 'who', 'sub', 'tag', 'dusk']) console.log(`${c}: ${say(of(c))}`);
  assert.equal(of('note').status, 'proven', say(of('note')));
  assert.equal(of('more').status, 'finding-gone');
  assert.match(of('more').advice, /under the pointer it is #bbbbbb, 1\.92:1, and needs 4\.5:1/);
  assert.equal(of('pill').status, 'finding-gone');
  assert.match(of('pill').advice, /with the keyboard on it/);
  assert.equal(of('date').status, 'proven', say(of('date')));
  assert.match(of('date').backing, /; it keeps the colour its author gave it, `--pale`, only as much darker as it takes to be read;/);
  assert.doesNotMatch(`${of('date').basis} ${of('date').backing}`, /second (reader|AI)/, 'nobody was asked, and nobody is named');
  assert.equal(of('who').status, 'proven', say(of('who')));
  assert.match(of('who').basis, /A second reader, who saw the place in 2 colours and was not told which one was written, chose the same/);
  assert.match(of('who').backing, /a second AI, not told which one was written, chose the same colour among 2/);
  assert.doesNotMatch(of('who').backing, /keeps the colour its author gave it/);
  assert.equal(of('by').status, 'finding-gone', say(of('by')));
  assert.match(of('by').advice, /a second reader, who saw the place in 2 colours, chose #[0-9a-f]{6}, a colour of its own: it stands back/);
  assert.equal(of('sub').status, 'finding-gone', say(of('sub')));
  assert.match(of('sub').advice, /takes its colour by a name \(`--pale`\), and the edit writes a plain one\. The project's own colours that can be read here: `--ink` \(#333333\)/, 'a person takes one of the two');
  assert.equal(of('tag').status, 'finding-gone', say(of('tag')));
  assert.match(of('tag').advice, /under the pointer it is #bbbbbb/);
  assert.equal(of('dusk').status, 'finding-gone', say(of('dusk')));
  assert.match(of('dusk').advice, /in the dark colours of the page it is #[0-9a-f]{6} on #1a1a1a, 3\.\d\d:1, and needs 4\.5:1/);
  assert.equal(together.length, 1, 'one question for the six');
  assert.equal(again.length, 1);
  assert.match(again[0], /^Result: The finding is gone.*under the pointer it is #bbbbbb/m, 'the model is told what is wrong with its first edit');
  assert.match(readFileSync(join(out, 'suggestions.patch'), 'utf8'), /^\+\.tag \{ color: var\(--pale-strong\); \}/m, 'and it stays to be read');
  if (process.env.WRKR_KEEP) writeFileSync(process.env.WRKR_KEEP, Buffer.from(seen[0].images[0].data, 'base64')); // (to look at)
  assert.deepEqual(seen.map((q) => /^The text: <\w+ class="(\w+)"/m.exec(q.user)[1]).sort(), ['by', 'hint', 'who'], 'the two that take another colour, and the one that was written again after it made something worse');
  assert.match(seen[0].user, /What stands around it \(one of each kind\): /);
  assert.equal(of('hint').status, 'rejected', say(of('hint')));
  assert.match(of('hint').why, /regressed when applied alone/);
  const patch = readFileSync(join(out, 'fixes.patch'), 'utf8');
  assert.match(patch, /^\+ {2}--pale-strong: #767676;/m);
  assert.match(patch, /^\+\.date \{ color: var\(--pale-strong\); \}/m);
  assert.match(patch, /^\+\.who \{ color: var\(--ink\); \}/m);
  assert.doesNotMatch(patch, /^[+-]\.(hint|more|pill|by|sub|tag)/m);
  console.log('colour: three proven, three handed over for what happens when they are touched, one left out alone');
} finally { for (const d of [app, out]) rmSync(d, { recursive: true, force: true }); }
