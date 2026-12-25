// Whether names say what a control does is read by the judge, in any language, not by a list of words. The cases are ones real
// agents failed (TASKS-RESULTS.md, 2026-12-08). Pure: facts as facts.js gives them, no browser, and a judge that is no AI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AROUND, readingOf } from './facts.js';
import { namesOf, scoreState, STATE_CHECKS } from './operability.js';
import { compared, judgedOf, scoreAll, scoreText } from './score.js';
import { renderText } from './report.js';
import { judged, provider } from '../decide/judge.js';

const c = (i, role, name, extra = {}) => ({ i, role, name, native: true, context: `row ${i}`, excerpt: `<x>${name}</x>`, ...extra });
const state = (controls, title = 'Artikel') => ({ controls, title, structure: { main: 1, headings: 1, h1: 1 } });
const meaningful = (s, names) => scoreState(s, { names }).checks.find((x) => x.id === 'meaningful');
/** The state judged by somebody who calls these names empty. */
const by = async (s, empty) => { const ask = namesOf(s), said = await judged('control-name', [...ask.values()], provider('mock', { answer: (q, it) => (empty.includes(it.facts['name of the control']) ? 'fails' : 'passes') })); return new Map([...ask.keys()].map((k, i) => [k, said[i]])); };

test('state weights still add up to 100', () => {
  assert.equal(Object.values(STATE_CHECKS).reduce((n, d) => n + d.weight, 0), 100);
});

test('asked once for each name, with how many controls have it and where they lead', () => {
  const asked = [...namesOf(state([c(0, 'link', 'Artikel', { href: '/a/1' }), c(1, 'link', 'Artikel', { href: '/a/2' }), c(2, 'link', 'Start', { href: '/' }), c(3, 'link', 'Start', { href: '/' }), c(4, 'button', '12'), c(5, 'button', '')])).values()];
  assert.deepEqual(asked.map((f) => [f['role of the control'], f['name of the control'], f['controls with this role and name']]), [
    ['link', 'Artikel', '2, they lead to 2 different places'], ['link', 'Start', '2, they all lead to the same place'], ['button', '12', 'this one only']]);
  assert.equal(asked[0]['text of the row, item or part it is in'], 'row 0 | row 1');
});

test('what the judge calls empty lowers the score, in any language; the same word can be fine elsewhere', async () => {
  const s = state([c(0, 'link', 'Artikel', { href: '/a/1' }), c(1, 'link', 'Artikel', { href: '/a/2' }), c(2, 'link', 'Start', { href: '/' }), c(3, 'button', 'Edit')]);
  const m = meaningful(s, await by(s, ['Artikel']));
  assert.equal(m.score, 2 / 4);
  assert.match(m.evidence.join('\n'), /as an AI judged it \(mock\)/);
  assert.match(m.evidence.join('\n'), /2× link "Artikel": mock/);
  // (Another page: what was judged is remembered by its surroundings.)
  const other = { ...s, title: 'Shop' };
  assert.equal(meaningful(other, await by(other, [])).status, 'pass', 'no word is wrong in itself');
});

test('without an AI it is not judged: no score, not a pass and not a failure, and the number is said', () => {
  const s = state([c(0, 'link', 'article', { href: '/a/1' }), c(1, 'link', 'article', { href: '/a/2' }), c(2, 'button', '12')]), m = meaningful(s, null);
  assert.deepEqual([m.score, m.status], [null, 'na']);
  assert.deepEqual(m.open, [{ why: 'no AI was asked', names: 2, controls: 3 }]);
  assert.match(m.evidence.join('\n'), /not judged, because no AI was asked: 2 names of 3 controls/);
  assert.match(m.evidence.join('\n'), /1 names stand on several controls that lead to different places .*2× link "article"/);
});

test('a score says what is not in it, and is not compared with one that was counted differently', async () => {
  const s = state([c(0, 'link', 'article', { href: '/a/1' }), c(1, 'link', 'article', { href: '/a/2' })], 'Blog'), ids = Object.keys(STATE_CHECKS);
  const result = (names) => { const x = { key: '/', label: '/', ...scoreState(s, { names }) }; return { app: 'http://a', source: 'urls', seconds: 1, site: [], next: [], operability: [], ...scoreAll({ states: [x] }), states: [{ ...x, score: Math.round(x.score * 100) }], judged: judgedOf([x], ids) }; };
  const none = result(null), empty = result(await by(s, ['article']));
  assert.match(scoreText(none), /^100\/100, grade A\+, 1 of 7 checks of its screens not judged \(names say what the control does or opens\)$/, 'higher than with an AI, and it says why');
  assert.match(renderText(none), /score 100\/100, grade A\+, 1 of 7 checks/);
  assert.equal(scoreText(empty), '88/100, grade A');
  const old = { score: 88 };
  assert.equal(compared(old, none).why, 'whether the names of controls say what they do was judged by a list of English words then and is not judged now');
  assert.match(compared(none, empty).why, /was not judged then and is judged by mock now/);
  assert.equal(compared(none, none).why, null);
});

test('the question has what a control lies in, the heading and the text before it, and those beside it, as the tree is read', () => {
  // main > h1 "Affiches"; "Catégories" and a group of three filters; "1-10 de 600" and nav "Pages": 1 [2] 3
  let id = 0;
  const nodes = [], add = (parent, role, name = '', type = 'attribute', more = {}) => { const n = { nodeId: String(++id), parentId: parent?.nodeId, role: { value: role }, name: { value: name, sources: name ? [{ type, value: { value: name } }] : [] }, childIds: [], ...more }; nodes.push(n); parent?.childIds.push(n.nodeId); return n; };
  const root = add(null, 'RootWebArea', 'Boutique'), main = add(root, 'main'), h = add(main, 'heading', 'Affiches', 'contents'); add(h, 'StaticText', 'Affiches');
  const box = add(main, 'generic'); add(box, 'StaticText', 'Catégories');
  const list = add(box, 'list'), at = {}; for (const x of ['Animaux', 'Fleurs', 'Villes']) { const b = at[x] = add(add(list, 'listitem', x, 'contents'), 'button', x, 'contents'); add(b, 'StaticText', x); }
  add(main, 'StaticText', '1-10 de 600'); const nav = add(main, 'navigation', 'Pages'); for (const x of ['1', '2', '3']) at[x] = add(nav, 'button', x);
  const tags = new Map(Object.entries(at).map(([k, n]) => [n, k])), read = readingOf(nodes, (n) => tags.get(n));
  const facts = [...namesOf({ title: 'Boutique', controls: Object.keys(at).map((x, i) => ({ i, role: 'button', name: x, context: '', place: read.get(x), ...(x === '2' && { did: ['content changed'] }) })) }).values()], of = (x) => facts.find((f) => f['name of the control'] === x);
  assert.deepEqual(Object.entries(of('Fleurs')).filter(([, v]) => v).slice(4), [['what it lies in, from the outside', 'main > list > listitem'], ['heading above it', 'Affiches'], ['text read before it and those beside it', 'Affiches Catégories'], ['controls of this role beside it, in their order, itself in brackets', 'Animaux, [Fleurs], Villes']]);
  assert.equal(of('2')['what it lies in, from the outside'], 'main > navigation "Pages"');
  assert.equal(of('2')['text read before it and those beside it'], '1-10 de 600');
  assert.equal(of('2')['controls of this role beside it, in their order, itself in brackets'], '1, [2], 3');
  assert.equal(of('2')['what it did when it was pressed'], 'content changed');
});

test('of a long row the ones nearest to it are given, on both sides, and that there are more', () => {
  const nodes = Array.from({ length: 200 }, (_, i) => ({ nodeId: `${i}`, role: { value: 'link' }, name: { value: `Pays ${i}` } })), said = readingOf(nodes, (n) => n.nodeId).get('100').beside;
  assert.match(said, /^…, .*Pays 99, \[Pays 100\], Pays 101.*, …$/);
  assert.ok(said.length < AROUND + 20);
});
