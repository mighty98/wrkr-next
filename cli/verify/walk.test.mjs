// The state walk's pure parts: how candidates are chosen, and how two renders are compared. (The walk against a
// live app is measured by bench/verify.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { linkClass, pickDiverse, diffSnaps, describeDiff, actionSteps, actionsText, isCore, sawWrites, severityOf, newProblems, sameAddress, blankOwn } from './walk.js';

test('walk: links to many articles are one class, a tag page and a profile are others', () => {
  assert.equal(linkClass('http://127.0.0.1:5173/#/article/how-to-train-your-dragon'), '#/article/*');
  assert.equal(linkClass('http://127.0.0.1:5173/#/article/a-quiet-article'), '#/article/*');
  assert.equal(linkClass('http://127.0.0.1:5173/#/tag/dragons'), '#/tag/*');
  assert.equal(linkClass('http://127.0.0.1:5173/#/profile/ada'), '#/profile/*');
  assert.equal(linkClass('http://127.0.0.1:5173/#/login'), '#/login');
  assert.equal(linkClass('http://127.0.0.1:5173/items/42'), '/items/*');
  assert.equal(linkClass('http://127.0.0.1:5173/'), '/');
});

test('walk: forty favorite buttons do not crowd out the tag, profile and article links', () => {
  const favorites = Array.from({ length: 40 }, (_, i) => ({ kind: 'click', path: `fav${i}`, text: String(i), cls: 'control|button||#' }));
  const links = ['#/article/*', '#/tag/*', '#/profile/*', '#/login'].flatMap((c) => [1, 2, 3].map((i) => ({ kind: 'click', path: `${c}${i}`, text: c, cls: `link|${c}` })));
  const picked = pickDiverse([...favorites, ...links], 16);
  assert.ok(picked.length <= 16);
  for (const c of ['#/article/*', '#/tag/*', '#/profile/*', '#/login']) assert.ok(picked.some((p) => p.cls === `link|${c}`), `a ${c} link is picked`);
  assert.ok(picked.filter((p) => p.cls === 'control|button||#').length <= 2, 'two favorite buttons at most');
  assert.ok(picked.findIndex((p) => p.cls.startsWith('link')) < picked.findIndex((p) => p.cls.startsWith('control')), 'links come first');
});

test('walk: two renders of a state are compared line by line and control by control', () => {
  const base = { path: '/#/', lines: ['todos', '1 item left', 'Clear completed'], controls: ['button "Clear completed"', 'a "All" → /#/'] };
  assert.equal(diffSnaps(base, { ...base }), null);
  const head = { path: '/#/', lines: ['todos', '1 items left'], controls: ['a "All" → /#/'] };
  const d = diffSnaps(base, head);
  assert.deepEqual(d.onlyBase, ['1 item left', 'Clear completed']);
  assert.deepEqual(d.onlyHead, ['1 items left']);
  assert.deepEqual(d.controlsBase, ['button "Clear completed"']);
  assert.match(describeDiff(d), /the base showed: "1 item left", "Clear completed"; the head shows: "1 items left"/);
  assert.deepEqual(diffSnaps(base, { ...base, path: '/#/active' }).path, { base: '/#/', head: '/#/active' });
});

test('walk: repeated lines count (two "Sample item" rows are not one)', () => {
  const a = { path: '/', lines: ['x', 'x', 'y'], controls: [] };
  const b = { path: '/', lines: ['x', 'y'], controls: [] };
  assert.deepEqual(diffSnaps(a, b).onlyBase, ['x']);
});

test('walk: a state is written as steps a repro test can run', () => {
  const acts = [{ kind: 'type', path: '.new-todo', text: 'What needs to be done?', value: 'Sample item 1', creates: true }, { kind: 'click', path: '.toggle', text: '' }];
  const steps = actionSteps('/', acts);
  assert.deepEqual(steps.map((s) => s.do), ['goto', 'fill', 'press', 'click', 'expect_no_errors']);
  assert.equal(steps[1].value, 'Sample item 1');
  assert.match(actionsText(acts), /type into "What needs to be done\?", then click ".toggle"/);
  assert.equal(actionsText([]), 'open the screen');
});

test('walk: core is what wrote on the base; words only when the walk saw no write', () => {
  const wrote = [{ kind: 'click', path: 'button.x', text: 'Like', wrote: true }];
  const read = [{ kind: 'click', path: 'a.y', text: 'Delete my view', wrote: false }];
  assert.equal(isCore(wrote, true), true, 'a write is core whatever the label says');
  assert.equal(isCore(read, true), false, 'a read is not core, even with a delete word in its label');
  assert.equal(sawWrites([{ actions: read }]), false);
  assert.equal(sawWrites([{ actions: [...read, ...wrote] }]), true);
  assert.equal(isCore([{ kind: 'click', text: 'Delete item' }], false), true, 'fallback: generic words');
  assert.equal(isCore([{ kind: 'click', text: 'Favorite' }], false), false, 'the fallback list has no app-specific entries');
  assert.equal(isCore([{ kind: 'type', text: 'x', creates: true }], false), true);
  assert.equal(severityOf('broken', { core: false, kind: 'state' }), 'high');
  assert.equal(severityOf('unsure', { core: true, kind: 'state' }), 'high');
  assert.equal(severityOf('unsure', { core: true, kind: 'gone' }), 'high');
  assert.equal(severityOf('unsure', { core: false, kind: 'state' }), 'medium');
  assert.equal(severityOf('unsure', { core: true, kind: 'errors' }), 'medium');
  assert.equal(severityOf('intended', { core: true, kind: 'state' }), null);
});

test('walk: the same error on two ports is not a new error (base and head run on different ports)', () => {
  const base = { thrown: [], console: ["Refused to execute script from 'http://127.0.0.1:8081/base.js' because its MIME type"], failed: ['GET /base.js → 404'] };
  const head = { thrown: [], console: ["Refused to execute script from 'http://127.0.0.1:8082/base.js' because its MIME type"], failed: ['GET /base.js → 404'] };
  const n = newProblems(base, head);
  assert.deepEqual([n.thrown, n.console, n.failed], [[], [], []]);
  const worse = { ...head, thrown: ['TypeError: x is not a function'], console: [...head.console, 'Uncaught (in promise) Error: boom at http://localhost:8082/app.js'] };
  const w = newProblems(base, worse);
  assert.equal(w.thrown.length, 1);
  assert.equal(w.console.length, 1, 'a different error is still new');
  assert.equal(sameAddress('http://localhost:3001/a and https://[::1]:99/b'), 'http://app/a and https://app/b');
});

test('walk: each side\'s own address is blanked, whatever host it has, with its ports in urls the app serves', () => {
  const w = { thrown: [], console: ["Refused to execute script from 'http://app.test.local:4123/base.js'", 'WebSocket connection to \'ws://app.test.local:4123/ws\' failed', 'fetch app.test.local:4123/api failed', 'other: https://cdn.example.com:4123/x'], failed: ['GET /a → 404'] };
  const b = blankOwn(w, 'http://app.test.local:4123');
  assert.deepEqual(b.console, ["Refused to execute script from 'http://app/base.js'", "WebSocket connection to 'ws://app/ws' failed", 'fetch app/api failed', 'other: https://cdn.example.com:4123/x']);
  const loop = blankOwn({ thrown: ['at http://localhost:5000/x.js and http://127.0.0.1:5000/y.js'], console: [], failed: [] }, 'http://127.0.0.1:5000');
  assert.equal(loop.thrown[0], 'at http://app/x.js and http://app/y.js');
  const a = blankOwn({ thrown: [], console: ["from 'http://app.test.local:4123/base.js'"], failed: [] }, 'http://app.test.local:4123');
  const h = blankOwn({ thrown: [], console: ["from 'http://app.test.local:4177/base.js'"], failed: [] }, 'http://app.test.local:4177');
  assert.deepEqual(newProblems(a, h).console, []);
});

test('own-address is one module: walk and the engine flows compare through it', async () => {
  const m = await import('./own-address.js');
  assert.equal(m.newProblems, newProblems);
  const base = { thrown: ['Error at http://10.0.0.5:3001/a.js'], failed: [], console: [] };
  const head = { thrown: ['Error at http://10.0.0.5:3002/a.js'], failed: [], console: [] };
  assert.equal(m.newProblems(base, head).thrown.length, 1, 'without the origins a non-loopback port differs');
  assert.deepEqual(m.newProblems(base, head, { b: 'http://10.0.0.5:3001', h: 'http://10.0.0.5:3002' }).thrown, []);
});
