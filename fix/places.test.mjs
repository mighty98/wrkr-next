// Where a finding is written and what gives it its colour, asked of the page (browser test, one small page, no build):
//   node fix/places.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Marks } from '../engine/components/marks.js';
import { placesOf } from './places.js';
import { makeContext } from './plan.js';

const root = mkdtempSync(join(tmpdir(), 'wrkr-places-')), dir = mkdtempSync(join(tmpdir(), 'wrkr-places-marked-'));
const html = `<!doctype html>
<html lang="en">
<head><title>Shop</title><link rel="stylesheet" href="shop.css"></head>
<body>
<nav><button class="icon"></button></nav>
<div class="box night"><p class="note">One</p></div>
<div class="box"><p class="note">Two</p></div>
<div style="color: #999"><p>Three</p></div>
<p><a href="#x">Four</a></p>
<footer><button class="icon"></button></footer>
<script>const b = document.createElement('button'); b.className = 'made'; document.body.append(b);</script>
</body>
</html>
`;
writeFileSync(join(root, 'index.html'), html);
writeFileSync(join(root, 'Card.astro'), '<button class="made"></button>\n');
writeFileSync(join(root, 'shop.css'), ':root { --soft: #aaa; }\n.night { --soft: #bbb; }\n.box .note { color: var(--soft); }\n.note { color: red }\n');
const found = (n, excerpt, path, rule = 'axe/color-contrast') => ({ fingerprint: `f${n}`, rule, tag: /^<([\w-]+)/.exec(excerpt)[1], occurrences: [{ page: '/', path }], evidence: { excerpt } });
const report = { run: { viewport: { width: 800, height: 600 } }, findings: [
  found(1, '<button class="icon"></button>', [1, 0, 0], 'axe/button-name'),
  found(2, '<button class="icon"></button>', [1, 5, 0], 'axe/button-name'),
  found(3, '<button class="icon"></button>', null, 'axe/button-name'), // (a report that does not say where on the page)
  found(4, '<button class="made"></button>', [1, 7], 'axe/button-name'),
  found(5, '<button class="icon" name="gone"></button>', [1, 0, 0], 'axe/button-name'),
  found(6, '<p class="note">One</p>', [1, 1, 0]), found(7, '<p class="note">Two</p>', [1, 2, 0]), found(8, '<p>Three</p>', [1, 3, 0]), found(9, '<a href="#x">Four</a>', [1, 4, 0]),
] };
try {
  const { of, failed } = await placesOf(report, root, dir, { sheets: makeContext(root).sheets, build: null });
  assert.equal(failed, undefined);
  const at = (n) => of.get(`f${n}`).places.map((p) => html.split('\n')[p.line - 1].trim().slice(0, 8));
  assert.deepEqual([at(1), at(2)], [['<nav><bu'], ['<footer>']], 'read alike, told apart by where they stand');
  assert.deepEqual([at(3), /another element stood where it was, or none/.test(of.get('f3').why)], [[], true], 'nothing says where: nobody takes the first that reads alike');
  assert.deepEqual(at(4), []);
  assert.match(of.get('f4').why, /no mark was found on it: a library or a script made it, or it is written in one of the 1 \.astro files, which get no marks, or it is written in a kind of file we do not know/);
  assert.deepEqual([of.get('f4').inside.tag, of.get('f4').inside.line], ['body', 4], 'the nearest place that is known');
  assert.match(makeContext(root, { places: of }).locate(report.findings[3]).reason, /a library or a script made it.*It stands inside the <body> at index\.html:4$/);
  assert.match(of.get('f5').why, /another element stood where it was, or none/);
  const colour = (n) => of.get(`f${n}`).colour;
  assert.equal(colour(6).rule.selector, '.box .note', 'the rule that wins, not the one written last');
  assert.deepEqual([colour(6), colour(7)].map((c) => [c.tokens['--soft'].rule.selector, c.tokens['--soft'].decl.value]), [['.night', '#bbb'], [':root', '#aaa']], 'the value of a name that holds here');
  assert.deepEqual([colour(6), colour(7)].map((c) => c.here['--soft']), ['#bbb', '#aaa']);
  assert.deepEqual([colour(8).inline.own[0].tag, colour(8).inline.itself], ['div', false], 'from the element around it');
  assert.equal(colour(9).decl, undefined, 'a link nobody gave a colour has the browser\'s own');
  assert.equal(readFileSync(join(root, 'index.html'), 'utf8'), html, 'the project itself is not touched');
} finally { for (const d of [root, dir]) rmSync(d, { recursive: true, force: true }); }

// <a> drawn by a library's <RouterLink>, in the project's <AppLink>: from the inside out, as the element got its marks.
const m = new Marks([{ path: 'Page.vue', tag: 'AppLink' }, { path: 'AppLink.vue', tag: 'RouterLink' }, { path: 'Card.jsx', tag: 'button' }, { path: 'Page.jsx', tag: 'Button' }]);
assert.deepEqual(m.of([1, 0], 'a'), { own: [], through: [m.places[1], m.places[0]] });
assert.deepEqual(m.of([2, 3], 'button'), { own: [m.places[2]], through: [m.places[3]] });
console.log('places: 9 findings asked of the page, the inside before the outside');
