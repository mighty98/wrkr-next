// The element of a finding is the one that stands where it stood and is what it was (no browser: a page of plain objects).
//   node --test cli/find.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { HERE, inPage, placeOf } from './find.js';
import { mergeInstances } from './findings.js';

/** A page out of nested lists: el('p', 'class="a"', 'words', el('b', '', 'more')). */
const el = (localName, attrs = '', ...inside) => {
  const children = inside.filter((x) => typeof x === 'object'), text = (x) => (typeof x === 'string' ? x : x.innerText);
  return { localName, children, innerText: inside.map(text).join(' '), outerHTML: `<${localName}${attrs && ` ${attrs}`}>${inside.map((x) => (typeof x === 'string' ? x : x.outerHTML)).join('')}</${localName}>` };
};
const all = (e, tag) => [...(e.localName === tag ? [e] : []), ...e.children.flatMap((c) => all(c, tag))];
/** What HERE finds in a page with this body. */
function look(body, place, how) {
  const head = el('head'), root = el('html', 'lang="en"', head, body), was = globalThis.document;
  globalThis.document = { documentElement: root, head, body, getElementsByTagName: (tag) => all(root, tag) };
  try { return HERE(place, how); } finally { globalThis.document = was; }
}
const finding = (tag, excerpt) => ({ tag, evidence: { excerpt } }), at = (f, ...path) => placeOf(f, { path: [1, ...path] });

test('of three that begin alike, the third is found when the third is meant', () => {
  const rows = ['Focus', 'Short break', 'Long break'].map((t) => el('span', '', t)), body = el('body', '', ...rows);
  assert.equal(look(body, at(finding('span', '<span>Long break</span>'), 2)), rows[2]);
  assert.equal(look(body, at(finding('span', '<span>Focus</span>'), 0)), rows[0]);
});

test('nobody guesses: one that moved, or another one in its place, is not found', () => {
  const body = el('body', '', el('p', '', 'A new line'), el('p', '', 'Dec 24'), el('div', '', 'Dec 24'));
  assert.equal(look(body, at(finding('p', '<p>Dec 24</p>'), 0)), null, 'it stands one further down now');
  assert.equal(look(body, at(finding('p', '<p>Dec 24</p>'), 2)), null, 'another kind of element');
  assert.equal(look(body, at(finding('p', '<p>Dec 24</p>'), 7)), null);
  assert.equal(look(body, placeOf(finding('p', '<p>Dec 24</p>'), { path: null })), null, 'nobody wrote down where it stood');
});

test('one with nothing to read is told by what else it says', () => {
  const icon = (d) => el('svg', '', el('path', `d="${d}"`)), one = el('button', 'class="icon"', icon('M1')), two = el('button', 'class="icon"', icon('M2')), body = el('body', '', one, two);
  const second = finding('button', two.outerHTML);
  assert.equal(look(body, at(second, 1)), two);
  assert.equal(look(body, at(second, 0)), null, 'the same tag with another picture in it');
});

test('a field somebody was in has another class, and is the same field', () => {
  const field = (c) => el('input', `name="email" class="${c}"`), was = finding('input', '<input name="email" class="wide touched"></input>');
  const now = field('wide');
  assert.equal(look(el('body', '', now), at(was, 0)), now);
  assert.equal(look(el('body', '', field('wide'), field('wide touched')), at(was, 0)), null, 'the one we look for stands further down');
  assert.equal(look(el('body', '', el('input', 'name="phone" class="wide touched"')), at(was, 0)), null);
});

test('long markup is known by its beginning', () => {
  const long = 'word '.repeat(60).trim(), p = el('p', 'class="lede"', long, el('b', '', 'x'.repeat(500)));
  const cut = finding('p', `<p class="lede"> ${long.slice(0, 150)}… </p>`);
  assert.equal(look(el('body', '', p), at(cut, 0)), p);
  assert.equal(look(el('body', '', el('p', 'class="lede"', 'Something else')), at(cut, 0)), null);
  const wide = `style="${'a:b;'.repeat(300)}"`, q = el('p', wide, 'Hello there'), open = finding('p', `${`<p ${wide}`.slice(0, 600)}… Hello there </p>`);
  assert.equal(look(el('body', '', q), at(open, 0)), q);
});

test('on a build with repairs or marks, what these change does not count, and everything else does', () => {
  const now = el('button', 'type="button" class="b_9f2" aria-label="Close" data-v-77'), was = finding('button', '<button type="button" class="b_1c4" data-v-12></button>');
  const body = el('body', '', now);
  assert.equal(look(body, at(was, 0)), null);
  assert.equal(look(body, at(was, 0), { built: true, but: ['aria-label'] }), now);
  assert.equal(look(el('body', '', el('button', 'type="submit" class="b_9f2"')), at(was, 0), { built: true }), null);
  const link = el('a', 'href="/x" class="c2"', 'Read'), f = finding('a', '<a href="/x" class="c1">Read</a>');
  assert.equal(look(el('body', '', link), at(f, 0), { built: true }), link);
});

test('a repair that puts something around it does not lose it: it is the same one of all with its tag', () => {
  const link = (t) => el('a', 'href="/x"', t), links = ['Read', 'Home', 'Read'].map(link), f = (t, nth, ...path) => ({ ...at(finding('a', `<a href="/x">${t}</a>`), ...path), ...(nth && { nth }) });
  const body = el('body', '', links[0], el('main', '', links[1], links[2]));
  assert.equal(look(body, f('Read', [2, 3], 2), { built: true }), links[2], 'before, it was the third thing in the body');
  assert.equal(look(body, f('Read', [2, 3], 2)), null, 'on the build that was scanned it stands where it stood');
  assert.equal(look(body, f('Home', null, 1), { built: true }), links[1], 'the only one that says this');
  assert.equal(look(body, f('Read', null, 2), { built: true }), null, 'two say it, and nobody knows which was meant');
  assert.equal(look(body, f('Read', [2, 4], 2), { built: true }), null, 'there were four of them, so the count says nothing');
  assert.equal(look(body, f('Gone', [1, 3], 1), { built: true, but: ['href'] }), links[1], 'the same one with other words, where a repair changes these');
  const p = el('p', '', 'Another text');
  assert.equal(look(el('body', '', el('main', '', p)), placeOf(finding('p', '<p>Dec 24</p>'), { path: [1, 0] }), { built: true }), null, 'the only paragraph is not the one that was meant');
});

test('a page has one body, and what a page of its own shows is kept with it', () => {
  const body = el('body', 'class="dark"', 'Anything');
  assert.equal(look(body, at(finding('body', '<body></body>'))), body);
  const instance = (page, excerpt) => ({ fingerprint: 'a', kind: 'fail', legacy: [], tag: 'a', occurrences: [{ page, path: [1, 0] }], evidence: { page, excerpt, shot: null } });
  const [f] = mergeInstances([[instance('/', '<a href="/" class="on">Home</a>')], [instance('/b', '<a href="/">Home</a>')], [instance('/c', '<a href="/" class="on">Home</a>')]]);
  assert.deepEqual(f.occurrences.map((o) => o.excerpt), [undefined, '<a href="/">Home</a>', undefined]);
  assert.equal(placeOf(f, f.occurrences[1]).excerpt, '<a href="/">Home</a>');
  assert.equal(placeOf(f, f.occurrences[2]).excerpt, '<a href="/" class="on">Home</a>');
});

test('what goes into the page is one expression', async () => {
  const said = await inPage({ evaluate: async (code) => (0, eval)(code) }, (here, arg) => [typeof here, arg], { a: 1 });
  assert.deepEqual(said, ['function', { a: 1 }]);
});
