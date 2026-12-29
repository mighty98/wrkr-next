// The state walk's pure parts: how candidates are chosen, and how two renders are compared. (The walk against a
// live app is measured by bench/verify.)
import { WHY } from './seen.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watch } from './drive.js';
import { sample } from './reach.js';
import { Known } from './versus.js';
import { diffSnaps, compare, learn, seenAs, versus, kindOf, sameLooks, shows, describeDiff, actionSteps, actionsText, gather, isCore, severityOf, newProblems, blankOwn } from './walk.js';
import { sameAddress } from './own-address.js';

const whyOf = (x) => Object.keys(WHY).find((k) => WHY[k].text === x.why);

test('walk: two renders of a state are compared line by line and control by control', () => {
  const base = { path: '/#/', lines: ['todos', '1 item left', 'Clear completed'], controls: ['button "Clear completed"', 'a "All" → /#/'] };
  assert.equal(diffSnaps(base, { ...base }), null);
  const head = { path: '/#/', lines: ['todos', '1 items left'], controls: ['a "All" → /#/'] };
  const d = diffSnaps(base, head);
  assert.deepEqual(d.onlyBase, ['1 item left', 'Clear completed']);
  assert.deepEqual(d.onlyHead, ['1 items left']);
  assert.deepEqual(d.controlsBase, ['button "Clear completed"']);
  assert.match(describeDiff(d), /^before, the page showed "1 item left", "Clear completed"; now it shows "1 items left"$/);
  assert.deepEqual(diffSnaps(base, { ...base, path: '/#/active' }).path, { base: '/#/', head: '/#/active' });
});

test('walk: repeated lines count (two "Sample item" rows are not one)', () => {
  const a = { path: '/', lines: ['x', 'x', 'y'], controls: [] };
  const b = { path: '/', lines: ['x', 'y'], controls: [] };
  assert.deepEqual(diffSnaps(a, b).onlyBase, ['x']);
});

test('walk: what differs far behind differs, and what is told shows the place', async () => {
  const { SNAP } = await import('./drive.js');
  // a page made by hand, as SNAP asks for it
  const page = ({ text, name, value, more = [] }) => {
    const el = (x) => ({ getBoundingClientRect: () => ({ width: 1, height: 1 }), getAttribute: () => null, querySelector: () => null, className: '', ...x });
    const list = [el({ localName: 'button', innerText: name }), el({ localName: 'input', type: 'text', value, getAttribute: (k) => (k === 'aria-label' ? 'Note' : null) }), ...more.map((x) => el({ localName: 'button', innerText: x }))];
    return Object.assign(globalThis, { window: { __wrkrParts: { text: () => text, all: (what) => (/button/.test(what) ? list : []), unread: () => [], texts: () => [], places: () => () => '', looks: () => () => '0' } }, getComputedStyle: () => ({}), location: { pathname: '/', search: '', hash: '' }, document: { title: '' } });
  };
  const of = (x) => { page(x); try { return SNAP(); } finally { for (const k of ['window', 'getComputedStyle', 'location', 'document']) delete globalThis[k]; } };
  const long = 'word '.repeat(60), many = Array.from({ length: 3000 }, (_, i) => `row ${i}`), was = { text: `${long}ten`, name: `${long}open`, value: `${long}a`, more: many };
  for (const now of [{ text: `${long}two` }, { name: `${long}shut` }, { value: `${long}b` }, { text: `${long}ten\n${many.join('\n')}` }, { more: [...many, 'one more'] }]) assert.ok(diffSnaps(of(was), of({ ...was, ...now })), JSON.stringify(now).slice(-60));
  const d = diffSnaps(of(was), of({ ...was, text: `${long}two` }));
  assert.match(describeDiff(d), /^before, the page showed "…[^"]*word ten"; now it shows "…[^"]*word two"$/);
  assert.ok(describeDiff(d).length < 300);
  // more than is shown is counted
  const rows = (x) => ({ path: '/', lines: Array.from({ length: 30 }, (_, i) => `${x} ${i}`), controls: [] });
  assert.equal(diffSnaps(rows('a'), rows('b')).onlyHead.length, 30);
  assert.match(describeDiff(diffSnaps(rows('a'), rows('b'))), /"a 11" and 18 more; now it shows/);
});

test('walk: what stands in a field is seen, whatever kind of field it is', async () => {
  const { SNAP } = await import('./drive.js'), one = (x) => {
    Object.assign(globalThis, { window: { __wrkrParts: { text: () => '', all: (what) => (/button/.test(what) ? [{ getBoundingClientRect: () => ({ width: 1, height: 1 }), getAttribute: () => null, querySelector: () => null, className: '', ...x }] : []), unread: () => [], texts: () => [], places: () => () => '', looks: () => () => '0' } }, getComputedStyle: () => ({}), location: { pathname: '/', search: '', hash: '' }, document: { title: '' } });
    try { return SNAP().controls[0]; } finally { for (const k of ['window', 'getComputedStyle', 'location', 'document']) delete globalThis[k]; }
  };
  const field = (type, value) => one({ localName: 'input', type, value }), chosen = (t) => one({ localName: 'select', type: 'select-one', innerText: 'red blue', value: t, selectedOptions: [{ text: t }] });
  assert.notEqual(chosen('red'), chosen('blue'));
  assert.notEqual(one({ localName: 'textarea', type: 'textarea', value: 'a', innerText: 'x' }), one({ localName: 'textarea', type: 'textarea', value: 'b', innerText: 'x' }));
  for (const [t, a, b] of [['date', '2025-01-01', '2025-01-02'], ['range', '1', '2'], ['color', '#000000', '#ffffff'], ['time', '09:00', '10:00']]) assert.notEqual(field(t, a), field(t, b), t);
  // of a password only what a person sees of it
  assert.equal(field('password', 'secret'), field('password', 'terces')); assert.doesNotMatch(field('password', 'secret'), /secret/);
});

test('walk: an error is compared to its end, and so is what is sent', async () => {
  const { told } = await import('./drive.js'), { said } = await import('./outside.js'), long = 'x'.repeat(700);
  assert.notEqual(told(`${long}a`), told(`${long}b`));
  assert.equal(told('Broken\n    at a (http://localhost:1/a.js:1:2)'), 'Broken');
  assert.notEqual(said('POST', 'http://a.b/c', JSON.stringify({ long, z: 1 }), 'a.b'), said('POST', 'http://a.b/c', JSON.stringify({ long, z: 2 }), 'a.b'));
});

test('walk: a state is written as steps a repro test can run', () => {
  const acts = [{ kind: 'type', path: '.new-todo', text: 'What needs to be done?', value: 'Sample item 1', creates: true }, { kind: 'click', path: '.toggle', text: '' }];
  const steps = actionSteps('/', acts);
  assert.deepEqual(steps.map((s) => s.do), ['goto', 'fill', 'press', 'click', 'expect_no_errors']);
  assert.equal(steps[1].value, 'Sample item 1');
  assert.match(actionsText(acts), /type into "What needs to be done\?", then click ".toggle"/);
  assert.equal(actionsText([]), 'open the screen');
  assert.deepEqual([{ said: 'yes' }, { no: true, said: 'no' }, { said: '"Mine"' }, {}].map((x) => actionsText([{ kind: 'click', text: 'Rename', ...x }])), ['click "Rename" and say yes', 'click "Rename" and say no', 'click "Rename" and answer "Mine"', 'click "Rename"'], 'who does it again has to know what to answer');
});

test('walk: core is what was seen to write, whatever a label says', () => {
  assert.equal(isCore([{ kind: 'click', path: 'button.x', text: 'Like', wrote: true }]), true);
  assert.equal(isCore([{ kind: 'click', path: 'a.y', text: 'Delete my view', wrote: false }]), false);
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
  // how often counts only where both stand at the same moment
  const [one, two] = [1, 2].map((n) => ({ thrown: Array(n).fill('Error: a'), console: [], failed: [] })), at = (p, apart = null) => ({ apart, at: 1, waits: '', snap: { path: '/', lines: [], controls: [] }, problems: p });
  assert.deepEqual([compare(at(one), at(two)).h.thrown, compare(at(two), at(one)), compare(at(one, 'dice'), at(two))], [['Error: a'], null, null]);
});

test('walk: the same picture from another address is no difference, and what is another each time takes nothing else with it', async () => {
  const { diffSnaps, seenAs, versus } = await import('./walk.js'), at = (controls, pictures) => ({ path: '/', lines: [], controls, pictures: new Map(pictures) });
  const b = at(['img "Logo" picture /a1/logo.png', 'button "Like" picture /a1/heart.png → /x'], [['/a1/logo.png', 'L'], ['/a1/heart.png', 'H']]);
  assert.equal(diffSnaps(b, at(['img "Logo" picture /b2/logo.png', 'button "Like" picture /b2/heart.png → /x'], [['/b2/logo.png', 'L'], ['/b2/heart.png', 'H']])), null);
  assert.deepEqual(diffSnaps(b, at(['img "Logo" picture /b2/logo.png', 'button "Like" picture /b2/heart.png → /x'], [['/b2/logo.png', 'L'], ['/b2/heart.png', 'other']])).controlsHead, ['button "Like" picture /b2/heart.png → /x']);
  const seen = (n, more = []) => ({ snap: { path: '/', lines: ['Word of the day: ' + n, 'Basket', ...more], controls: [`img "Photo" picture /p.png?t=${n}`] }, problems: { thrown: [], console: [], failed: [] }, waits: '' });
  const two = (a, b, more) => seenAs([seen(a, more), seen(b, more)]), r = versus(two('a', 'b'), two('c', 'd'));
  assert.equal(r.c, null); assert.deepEqual(r.varies.map((x) => [x.was, x.now]), [[['Word of the day: a', 'Word of the day: b'], ['Word of the day: c', 'Word of the day: d']], [['img "Photo" picture /p.png?t=a', 'img "Photo" picture /p.png?t=b'], ['img "Photo" picture /p.png?t=c', 'img "Photo" picture /p.png?t=d']]]);
  const { c } = versus(two('a', 'b'), two('c', 'd', ['1 thing']));
  assert.deepEqual([c.d.onlyBase, c.d.onlyHead, c.d.controlsHead], [[], ['1 thing'], []]);
});

test('walk: what stands on a page and is not read is said, first what was there when the changed code had run', async () => {
  const { openParts, unreadOf } = await import('./parts.js');
  const l = unreadOf([{ what: 'a frame', name: 'Map', at: '/', ran: false }, { what: 'a drawing', name: '', at: '/a', ran: true }, { what: 'a frame', name: 'Map', at: '/', ran: false }, { what: 'a frame', name: 'Map', at: '/b', ran: false }]);
  assert.deepEqual(openParts(l).map((x) => [x.what, x.why]), [['a drawing on /a', 'not looked into'], ['a frame (Map) on / and 1 more page', 'not looked into']]);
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

test('ran: which file of the project the browser means, by what it says and by its place, never by how its name ends', async () => {
  const { Files, Ran } = await import('./ran.js'), files = (all) => new Files(Object.keys(all), (p) => all[p]), web = 'http://localhost:5173';
  const placed = files({ 'src/App.vue': undefined, 'src/pages/App.vue': undefined, 'public/js/input.js': undefined, 'packages/shop/src/price.ts': undefined });
  for (const [name, path] of [['/src/pages/App.vue?t=12', 'src/pages/App.vue'], ['/src/App.vue', 'src/App.vue'], ['/js/input.js', 'public/js/input.js'], ['/other.js', null]]) assert.equal(placed.of(web + name), path, name);
  assert.equal(placed.of('webpack:///./src/price.ts'), 'packages/shop/src/price.ts');
  // what ends alike is another file; the same text is the file wherever it stands, and what was made over has its place
  const all = files({ 'index.js': 'one()\n', 'utils.js': 'two()\n', 'public/index.js': 'three()\n', 'web/index.html': '<p>\n<script>four()</script>', 'docs/index.html': '<script>five()</script>' });
  for (const [name, said, path] of [['/node_modules/left/index.js', 'left()', null], ['/src/admin/utils.js', 'admin()', null], ['/v2/utils.js', 'two()\r\n', 'utils.js'], ['/utils.js', '/* made over */ two()', 'utils.js'], ['/index.js', 'three()\n', 'public/index.js'], ['/index.js', 'made over', null], ['/', 'four()', 'web/index.html'], ['/docs/', 'five()', 'docs/index.html'], ['/docs/', 'made over', 'docs/index.html']]) assert.equal(all.of(web + name, said), path, `${name}: ${said}`);
  // and so for a script, and for what its source map leads to
  const lines = new Map([['utils.js', { base: new Set([1]), head: new Set([1]) }]]), where = (url, said, map) => new Ran(lines, 'head', all).places({ send: async () => ({ scriptSource: said }) }, { url: web + url, hash: url + said, startLine: 0, scriptId: '1', sourceMapURL: map && `data:application/json,${encodeURIComponent(JSON.stringify({ version: 3, names: [], mappings: 'AAAA', ...map }))}` }).then((l) => l.map((f) => [f.path, f.lines.map((x) => x.line)]));
  assert.deepEqual(await where('/utils.js', 'two()\n'), [['utils.js', [1]]]); assert.deepEqual(await where('/admin/utils.js', 'admin()\n'), []);
  assert.deepEqual(await where('/bundle.js', 'x', { sources: ['webpack://shop/./utils.js'], sourcesContent: ['two()\n'] }), [['utils.js', [1]]]);
  assert.deepEqual(await where('/bundle.js', 'y', { sources: ['webpack://shop/./src/admin/utils.js'], sourcesContent: ['admin()\n'] }), []);
});

test('ran: changed lines on each side; an added line stands for the place around it', async () => {
  const { changedLines } = await import('./ran.js'), { makeApp } = await import('./fixtures/small-apps.mjs'), { mkdtempSync, rmSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-ran-'));
  try {
    makeApp(dir, 'tools', 'broken');
    const l = changedLines(dir, 'base0', [{ path: 'public/lib/roman.service.js', status: 'M' }]).get('public/lib/roman.service.js');
    assert.deepEqual([[...l.base], [...l.head], [...l.instead]], [[3], [2, 3], []]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('base copy of a workspace: outside packages are shared, its own packages are its own, and cleaning up touches neither', async () => {
  const { linkModules, removeBase } = await import('./git.js'), fs = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path'), { spawnSync } = await import('node:child_process');
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'wrkr-ws-'))), base = `${root}-base`, put = (p, t) => { fs.mkdirSync(join(root, p, '..'), { recursive: true }); fs.writeFileSync(join(root, p), t); };
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root });
  try {
    put('package.json', '{}'); put('app/package.json', '{}'); put('lib/package.json', '{}'); put('lib/index.js', 'old'); put('.gitignore', 'node_modules\n');
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'one');
    put('node_modules/left/index.js', 'outside'); fs.mkdirSync(join(root, 'node_modules/@own')); fs.symlinkSync(join(root, 'lib'), join(root, 'node_modules/@own/lib'), 'junction');
    fs.mkdirSync(join(root, 'app/node_modules')); fs.symlinkSync(join(root, 'lib'), join(root, 'app/node_modules/lib'), 'junction');
    spawnSync('git', ['worktree', 'add', '--detach', '--force', base, 'HEAD'], { cwd: root });
    put('lib/index.js', 'new');
    linkModules(root, base);
    const read = (p) => fs.readFileSync(join(base, p), 'utf8');
    assert.deepEqual([read('node_modules/left/index.js'), read('node_modules/@own/lib/index.js'), read('app/node_modules/lib/index.js')], ['outside', 'old', 'old']);
    removeBase(root, base);
    assert.ok(!fs.existsSync(base));
    assert.deepEqual(['node_modules/left/index.js', 'lib/index.js'].map((p) => fs.readFileSync(join(root, p), 'utf8')), ['outside', 'new']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(base, { recursive: true, force: true }); }
});

test('ran: a function on the last line, a file of one function, and what only got loaded', async () => {
  const { Ran, fate } = await import('./ran.js'), text = "// prices\nexport const price = (c) => c / 100;\n";
  const run = (functions) => { const r = new Ran(new Map([['p.js', { base: new Set([2]), head: new Set([2]) }]]), 'head'), all = { ran: new Set(), files: new Set(), work: new Set(), used: false }; r.seen.add('p.js'); r.count({ path: 'p.js', from: 0, to: text.length, lines: [{ line: 2, at: 10, text: 'export const price = (c) => c / 100;' }] }, functions, all); return [all.used, all.work.size, fate(r).state]; };
  const file = { functionName: '', ranges: [{ startOffset: 0, endOffset: text.length, count: 1 }] }, price = (count) => ({ functionName: 'price', ranges: [{ startOffset: 31, endOffset: 45, count }] });
  assert.deepEqual(run([file, price(3)]), [true, 1, 'ran']);
  // the file is read once, the function in its one line runs again and again
  assert.deepEqual(run([{ functionName: '', ranges: [{ startOffset: 0, endOffset: text.length, count: 0 }] }, price(3)]), [true, 1, 'ran']);
  assert.deepEqual(run([file, price(0)]), [false, 0, 'loaded']);
  assert.deepEqual(run([{ functionName: 'price', ranges: [{ startOffset: 0, endOffset: text.length, count: 2 }] }]), [true, 1, 'ran']);
  assert.deepEqual(run([{ functionName: './src/p.js', ranges: [{ startOffset: 0, endOffset: text.length, count: 1 }] }]), [false, 0, 'loaded']);
});

test('answers: every changed line that can run ends in one of five, side by side ones as one', async () => {
  const { DARK } = await import('./forks.js'), { answerText, answers, standing } = await import('./answers.js'), openOf = (l) => standing({ answers: l, files: [], walks: [] }).open.map((x) => `${x.why}: ${x.what}`), { Ran } = await import('./ran.js');
  const lines = new Map([['a.js', new Set([2, 3, 4, 5, 6, 7, 9, 12, 13])], ['b.js', new Set([1])], ['c.css', new Set([1])]]), r = new Ran(new Map(), 'head'), runs = new Map([['a.js', new Set([2, 3, 4, 5, 6, 7, 9, 12])], ['b.js', new Set([1])], ['c.css', null]]);
  for (const l of [2, 3, 4, 5, 6, 7]) r.ran.add(`a.js:${l}`); r.seen.add('a.js'); r.near.add('a.js:9');
  r.meets({ 'a.js:2': { n: ['0'] } }); r.meets({ 'a.js:2': { n: ['0', '1'] }, 'a.js:3': { n: ['0', '1'] } });
  const add = ['click "Add"'], walk = { stopped: null, lines: [{ of: 'the change', path: 'a.js', line: 12, ran: false, known: true, needs: ['`n > 3` is true, and nothing on the page made that so'] }], ran_after: { 'a.js:2': add, 'a.js:3': add, 'a.js:5': add }, ran_unseen: { 'a.js:6': ['the page there never came to rest'] } };
  // (a difference that came through two lines side by side: both have it, not only the first)
  const given = { lines, runs, ran: r, walks: [walk], differences: [{ cause: [{ file: 'a.js', line: 4 }], lines: ['a.js:4', 'a.js:5'] }], open: [{ after: 'click "Add"', what: 'x', lines: ['a.js:7'], why: 'seen once', apart: true }] }, all = answers(given);
  // What was not done again because it gave the same twice is told by name where the line stays open, and only there.
  const left = (line, ran) => openOf(answers({ ...given, differences: [], open: [], lines: new Map([['a.js', new Set([line])]]), walks: [{ ...walk, lines: [{ of: 'the change', path: 'a.js', line, ran, known: true, needs: [], spared: ['Daily'] }] }] })).filter((x) => x.endsWith(': Daily')).length;
  assert.deepEqual([left(12, false), left(2, true)], [1, 0]);
  assert.deepEqual(all.map(answerText), [
    'a.js:2-3 ran, and both versions showed the same for what it met. It ran after: click "Add". Then `n` was 0, 1.', 'a.js:4-5 ran, and what came of it is different now (see above).',
    'a.js:6 ran, but was not compared, because the page there never came to rest.', 'a.js:7 ran, but was not compared, because a difference was seen with it and not settled: seen once.',
    'a.js:9 did not run. The code around it ran, and went another way each time.', 'a.js:12 did not run. It runs only when `n > 3` is true, and nothing on the page made that so.', 'b.js:1 did not run. No page that was opened loads this file.']);
  // what decides behind a line and never came out one way is named, with what it would take
  const unmet = [{ code: 'rest === 4', path: 'b.js', line: 8, is: true }, { code: 'n > 9', path: 'a.js', line: 2, is: true, dear: { text: 'Add', times: 9999 } }], one = { ...walk, lines: [...walk.lines, { of: 'the change', path: 'a.js', line: 2, ran: true, needs: [], unmet }] };
  assert.match(answerText(answers({ ...given, walks: [one] })[0]), /^a\.js:2 ran, .* Not met: `rest === 4` \(b\.js:8\) was never true, `n > 9` was never true, which would take 9,999 times "Add"\. What happens then was not checked\.$/);
  // a condition the change wrote: checked in part; one behind it: checked, and the number stands in the headline
  const two = answers({ ...given, walks: [one] }).slice(0, 1);
  assert.deepEqual(openOf(two), ['the change was checked only in part: `n > 9` (a.js:2) was never true, which would take 9,999 times "Add"', 'cases behind the change that were not met: `rest === 4` (b.js:8) was never true']); assert.deepEqual(openOf(all.slice(0, 1)), []);
  // a condition of which the browser's count says nothing, or only one way: not known, and never left out in silence
  const dark = answers({ ...given, walks: [{ ...walk, lines: [...walk.lines, { of: 'the change', path: 'a.js', line: 2, ran: true, needs: [], unmet: [true, false].map((is) => ({ code: 'next()', path: 'b.js', line: 8, is, unknown: 'value' })).concat({ code: 'rows', path: 'a.js', line: 2, of: 'list', is: false, unknown: 'joined' }, { code: 'load()', path: 'b.js', line: 9, of: 'throws', is: false, unknown: 'waits' }) }] }] }).slice(0, 1);
  assert.deepEqual(openOf(dark), [`${DARK.joined}: whether \`rows\` (a.js:2) was ever empty is not known`, `${DARK.value}: what \`next()\` (b.js:8) came out as is not known`, `${DARK.waits}: whether \`load()\` (b.js:9) ever went well is not known`]);
  // (asked of the version before, where the line has another number)
  const like = { ...walk, lines: [{ of: 'the version before', path: 'a.js', line: 1, there: { path: 'a.js', line: 2, to: 2 }, ran: true, apart: false, was: 'n > 9 ? 9 : n', now: 'Math.min(n, 9)', needs: [] }] };
  assert.match(answerText(answers({ ...given, walks: [like] })[0]), /With what it met, the code before the change gives the same as the code now: `n > 9 \? 9 : n` and `Math\.min\(n, 9\)` were never seen to differ\.$/);
  const near = answers({ ...given, walks: [{ ...walk, lines: [{ ...like.lines[0], was: 'n > 9', now: 'n >= 9', parts: { at: '`n` is 9' } }] }] }).slice(0, 1);
  assert.match(answerText(near[0]), /never seen to differ\. They differ when `n` is 9, which nobody was seen to reach\.$/);
  // (nobody knows whether it can come: that is no alarm, and open)
  const said = (parts) => { const l = answers({ ...given, walks: [{ ...walk, lines: [{ ...like.lines[0], parts }] }] }).slice(0, 1); return [/never seen to differ(.*)$/.exec(answerText(l[0]))[1], openOf(l)]; };
  assert.deepEqual(said({ at: '`n` is 0' }), ['. They differ when `n` is 0, which nobody was seen to reach.', ['the versions differ, and nobody was seen to reach it: when `n` is 0 (a.js:2)']]);
  assert.deepEqual(said({ none: 1240, with: '`n` as 1, 3 and 0', stopped: true }), [', nor did they in 1,240 tries: `n` as 1, 3 and 0; the time for it was over before all of these were tried together.', []]);
  assert.deepEqual(said({ none: 2, with: '`n` as true and false', all: true }), [', nor did they in 2 tries: `n` as true and false, which is every yes and no there is.', []]);
  assert.deepEqual(said({ unknown: 'values' }), ['. With which values they would was not worked out.', ['whether the old and the new code give the same was not worked out: the changed line']]);
  for (const [unknown, text] of [['whole', /are only a part of what is worked out there; whether all of it comes out different was not worked out\.$/], ['both', / Whether .* give the same was not worked out\.$/]]) assert.match(answerText(answers({ ...given, walks: [{ ...walk, lines: [{ ...like.lines[0], parts: { unknown } }] }] })[0]), text);
  // several expressions of one line, and several walks: what was worked out in one of them is, and the least certain of them stands
  const [a, b] = [{ ...like.lines[0] }, { ...like.lines[0], was: 'q()', now: 'r()', there: { path: 'a.js', line: 2, to: 3 } }], none = { none: 4, with: '`n` as 1' }, open = (...w) => openOf(answers({ ...given, walks: w.map((l) => ({ ...walk, lines: l })) }).filter((x) => x.file === 'a.js' && x.to < 4));
  assert.deepEqual([open([{ ...a, parts: { unknown: 'values' } }], [{ ...a, parts: none }]), open([{ ...a, parts: { unknown: 'values' } }], [{ ...a, apart: true }]), open([{ ...a, parts: none }, { ...b, parts: { unknown: 'both' } }])], [[], [], ['whether the old and the new code give the same was not worked out: all 2 changed lines']]);
  // (not enough was tried to go by: open, with what is missing)
  assert.deepEqual(said({ none: 1, with: '`q` as "" (met)', lacks: 'only one value is known for `q`' }), [', nor did they in 1 try: `q` as "" (met). That is not enough to go by: only one value is known for `q`.', ['whether the old and the new code give the same was not worked out: the changed line']]);
  // no one expression is another there: that is said where a line stands for another, and not of one that is only new
  const stead = answers({ ...given, instead: new Map([['a.js', new Set([3])]]) });
  assert.deepEqual([stead[0].alike, openOf(stead).at(-1)], [undefined, 'whether the old and the new code give the same was not worked out: 1 of 9 changed lines']); assert.match(answerText(stead[1]), /What it gives was not held against the code that stood there before\.$/);
  const gone = { ...walk, lines: [{ ...walk.lines[0], leaving: 'pagehide' }] };
  assert.equal(answerText(answers({ ...given, walks: [gone] }).find((x) => x.from === 12)), 'a.js:12 did not run. It belongs to what the app does in the moment its page is left (pagehide), and this check cannot see that moment.');
  assert.deepEqual([all, all.slice(0, 2), all.slice(-1)].map((l) => openOf(l)), [['not checked: 5 of 9 changed lines'], [], ['not checked: the changed line']]);
  assert.match(answerText(answers({ ...given, walks: [{ ...walk, stopped: 'clock' }] }).at(-1)), /^b\.js:1 did not run before the check came to its limit\. No page/);
});

test('settled: whatever nobody tried stands apart only where every changed place gave the same for more than what was met', async () => {
  const { answers, standing } = await import('./answers.js'), { Ran } = await import('./ran.js'), { asideOf, asideTexts, entries, openOf, quietText, summaryOf } = await import('./open.js'), { makeRun } = await import('../runs.js'), { surfaceSummary } = await import('../pr-surface.js');
  const place = (span, more = {}) => ({ of: 'the version before', path: 'a.js', line: 1, there: { path: 'a.js', line: 1, to: 1 }, was: `w${span}`, now: `n${span}`, ran: true, apart: false, span: [[span, span + 1], [span, span + 1]], parts: { none: 20, with: '`n` as 1 (met)', settled: true }, ...more });
  const files = [{ now: 'a.js', was: 'a.js' }], asked = [], of = (lines, more = {}) => standing({ answers: [], files, walks: [{ lines }], same: (p, places) => { asked.push([p, places.length]); return places.length === 2; }, ...more }).rests;
  assert.equal(of([place(1), place(9)]).text, 'the old and the new code gave the same in 40 tries, with the values this app had and those next to them, and everything read there, of a list at least one place, was seen with a value: `n` as 1 (met), and so on in 1 more place'); assert.deepEqual(asked, [['a.js', 2]]);
  // one of them not worked out, not enough of it, known to part somewhere, or gone another way in one of the walks: all stays open
  for (const more of [{ parts: { unknown: 'both' }, span: undefined }, { parts: { none: 1, with: '', lacks: 'only one value is known for `n`' } }, { parts: { at: '`n` is 9' } }, { apart: true, parts: undefined }]) assert.equal(of([place(1), place(9, more)]), null);
  assert.equal(of([place(1), place(9), place(9, { apart: true, parts: undefined })]), null);
  // a difference that was seen, a file that is new or gone, and nothing walked
  assert.deepEqual([of([place(1), place(9)], { seen: [{ what: 'x' }] }), of([place(1), place(9)], { files: [...files, { now: 'b.js', was: null }] }), of([place(1), place(9)], { walks: [] })], [null, null, null]);
  assert.ok(of([place(1), place(9)], { seen: [{ what: 'x', led: false }] }));
  assert.equal(of([], { same: () => true }).text, 'the old and the new code are the same program');
  // Where the whole is not settled, a line that is left out of what is open is named all the same with its tries: a new file beside it, and one that lacks something beside it.
  const lines = new Map([['a.js', new Set([1])], ['b.js', new Set([1])]]), ran = new Ran(new Map(), 'head'), one = place(1); for (const k of ['a', 'b']) { ran.ran.add(`${k}.js:1`); ran.seen.add(`${k}.js`); }
  const beside = (l) => { const walks = [{ lines: l, ran_after: { 'a.js:1': ['open /'], 'b.js:1': ['open /'] } }], x = standing({ answers: answers({ lines, instead: new Map([['a.js', new Set([1])]]), ran, walks, differences: [] }), files: [...files, { now: 'b.js', was: null }], walks, same: () => true }); return makeRun({ root: process.cwd(), check: 'verify', raw: { findings: [], notes: [], compared: true, exercised: { state: 'ran' }, ...x } }); };
  const line = 'at a.js:1, the old and the new code gave the same in 20 tries, with the values this app had and those next to them, and everything read there, of a list at least one place, was seen with a value: `n` as 1 (met)', new_ = beside([one]);
  assert.deepEqual([new_.result, new_.summary.headline, asideTexts(new_.details.aside ?? [])], ['pass', line, [['What the pass rests on', [line]]]]);
  // (each place on that line, with its own tries)
  assert.equal(beside([{ ...one, parts: { none: 20, with: '`x` as 1', settled: true } }, { ...place(9), parts: { none: 7, with: '`y` as 2', settled: true } }]).summary.headline, line.replace('20 tries', '27 tries').replace('`n` as 1 (met)', '`x` as 1, and so on in 1 more place'));
  const less = beside([one, { ...place(9), parts: { none: 1, with: '', lacks: 'only one value is known for `n`' } }]); assert.deepEqual([less.result === 'pass', /not worked out/.test(less.summary.headline)], [false, true], less.summary.headline);
  // a pass that says what it rests on, and what was not tried, wherever somebody reads it
  const raw = (open, more = {}) => ({ findings: [], notes: [], compared: true, exercised: { state: 'ran' }, open, rests: { text: 'the same in 40 tries: `n` as 1' }, ...more }), rests = ['What the pass rests on', ['the same in 40 tries: `n` as 1']], off = entries(['click "Pay"'], 'not tried: the check stopped', { settled: true });
  const run = makeRun({ root: process.cwd(), check: 'verify', raw: raw(off) }), title = 'Not tried, and apart from the result, for nothing differed in what was tried';
  assert.deepEqual([run.result, run.summary.headline, run.details.open, asideTexts(run.details.aside)], ['pass', 'the same in 40 tries: `n` as 1; 1 thing not tried stands apart', undefined, [rests, [title, ['not tried: the check stopped: click "Pay"']]]]);
  const pr = surfaceSummary([run]); assert.ok(pr.includes(title) && pr.includes('click "Pay"') && pr.includes('| passes |'), pr);
  assert.deepEqual([openOf(raw(off)), asideOf(raw(off)).length, quietText(summaryOf(raw([...off, ...entries(['x'], 'y')])))], [[], 2, 'no finding; open: y: x']);
  assert.match(quietText(summaryOf(raw(off, { exercised: { state: 'not run' } }))), /^nothing found, but your change was never run/);
  // what the app did in both alike and nobody would want is said by name in the first line of a pass, and everywhere under a title of its own
  const both = makeRun({ root: process.cwd(), check: 'verify', raw: raw([...off, ...entries(['click "Export all"'], 'the page went down', { settled: true, seen: true })]) }), all = asideTexts(both.details.aside);
  assert.deepEqual([both.result, both.summary.headline, all], ['pass', 'the same in 40 tries: `n` as 1; and in both versions: the page went down: click "Export all"; 1 thing not tried stands apart', [rests, ['Seen in both versions alike', ['the page went down: click "Export all"']], [title, ['not tried: the check stopped: click "Pay"']]]]);
  assert.ok(surfaceSummary([both]).includes('Seen in both versions alike'));
  // where some are left out it says where every one of them stands
  const lots = makeRun({ root: process.cwd(), check: 'verify', raw: raw(entries(Array.from({ length: 30 }, (_, i) => `step ${i}`), 'not tried', { settled: true })) });
  assert.match(surfaceSummary([lots]), new RegExp(`step 19 and 10 more; all 30 are in \\.wrkr/runs/${lots.id}\\.json of this build`)); assert.equal(lots.details.aside.length, 31);
  // where it is no pass, nothing stands there that it would rest on; and a pass says it in a line of its own on a pull request
  assert.deepEqual(asideTexts(asideOf(raw([...off, ...entries(['x'], 'y')]))).map(([t]) => t), [title]); assert.ok(pr.includes('What the pass rests on'), pr);
});

test('level and compare: files by the name of a build, chance by trying it, and an error is told wherever it is', async () => {
  const { compare, learnt, level } = await import('./walk.js'), shared = { never: new Set(), loops: new Set(), names: new Map(), chance: new Set() };
  const from = { '/a-1.js': ['cart.js', 'app.js'], '/a-2.js': ['app.js'], '/b-1.js': ['order.js'], '/b-2.js': ['order.js', 'new.js'] };   // what each is made from
  // (as the page does it: a file goes by the name the other version has for it)
  const windows = (...rolls) => rolls.map((l) => ({ side: shared, waits: '', apart: null, twin: shared.chance.size ? { waits: '', tell() {}, now: () => 1 } : null, tell() {}, now: () => 1, draws: () => new Map(l.map(([k, n]) => [shared.names.get(k) ?? k, n])), madeOf: async (k) => from[k] ?? [] }));
  const at = async (...rolls) => { const vs = windows(...rolls); await level(vs); return vs[0].apart; };
  const built = [[['/a-1.js', 1], ['/b-1.js', 1], ['/lib-1.js', 4]], [['/b-2.js', 1], ['/lib-2.js', 4], ['/a-2.js', 1]]];
  assert.equal(await at(...built), 'dice'); assert.equal(await at(...built), null); assert.deepEqual(Object.fromEntries(shared.names), { '/a-2.js': '/a-1.js', '/b-2.js': '/b-1.js', '/lib-2.js': '/lib-1.js' });
  // of two that nobody knows, neither is taken for one of the others: what hangs on them is chance
  const lost = [[['/x-1.js', 1], ['/y-1.js', 1]], [['/y-2.js', 1], ['/x-2.js', 1]]], had = shared.names.size;
  assert.equal(await at(...lost), 'dice'); assert.equal(shared.names.size, had); assert.ok(['/x-1.js', '/y-1.js', '/x-2.js', '/y-2.js'].every((k) => shared.chance.has(k))); shared.chance.clear();
  const more = [[['/a-1.js', 2]], [['/a-2.js', 3]]], known = learnt([shared]);
  assert.equal(await at(...more), 'dice'); assert.ok(learnt([shared]) > known); assert.equal(await at(...more), null);
  const seen = (of, thrown = []) => ({ apart: 'dice', at: 1, waits: '', snap: { path: '/', lines: [of], controls: [] }, problems: { thrown, console: [], failed: [] }, ...{} });
  assert.equal(compare(seen('one'), seen('two')), null);
  assert.deepEqual(compare(seen('one'), seen('two', ['TypeError: x']))?.h.thrown, ['TypeError: x']);
  const early = compare({ ...seen('one'), at: 0 }, seen('two', ['TypeError: x'])); assert.deepEqual([early.kind, early.open.map((x) => x.why)], ['open', ['moment']], 'the old version may still come there');
});

test('base copy of a project with a submodule: the submodule is there, at the commit the base names, and ours is untouched', async () => {
  const { checkoutBase } = await import('./git.js'), { spawnSync } = await import('node:child_process'), fs = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const top = fs.mkdtempSync(join(tmpdir(), 'wrkr-sub-')), lib = join(top, 'lib'), app = join(top, 'app');
  const git = (cwd, ...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  try {
    fs.mkdirSync(lib); fs.mkdirSync(app);
    git(lib, 'init', '-qb', 'main'); fs.writeFileSync(join(lib, 'theme.css'), 'old'); git(lib, 'add', '-A'); git(lib, 'commit', '-qm', '1');
    git(app, 'init', '-qb', 'main'); git(app, 'submodule', '--quiet', 'add', lib, 'theme'); git(app, 'commit', '-qm', '1'); const base = git(app, 'rev-parse', 'HEAD');
    fs.writeFileSync(join(app, 'theme/theme.css'), 'new'); git(join(app, 'theme'), 'commit', '-qam', '2'); git(app, 'commit', '-qam', '2');
    const got = checkoutBase(app, base, join(top, 'base'));
    assert.equal(fs.readFileSync(join(top, 'base/theme/theme.css'), 'utf8'), 'old');
    got.remove();
    assert.ok(!fs.existsSync(join(top, 'base')));
    assert.equal(fs.readFileSync(join(app, 'theme/theme.css'), 'utf8'), 'new');
    assert.equal(git(app, 'status', '--porcelain'), '');
  } finally { fs.rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

test('calls: a method nobody calls, with no value to try, is no crash', async () => {
  const { methodInputs } = await import('./drivers/calls.js');
  assert.deepEqual(methodInputs([], [], [], { arity: 1 }).filter((x) => !x.args), []);
});

test('an error is told without its stack, which names the copy it came from', async () => {
  const { told } = await import('./drive.js');
  assert.equal(told('ERROR RuntimeError: no route\n    at Recognizer.x (http://app/@fs/C:/tmp/a1/app/x.js?v=11:2:3)\n    at y'), 'ERROR RuntimeError: no route');
  assert.equal(told('Error: a\n  b'), 'Error: a\n  b');
});

test('base copy: other line endings in a lock file are not other dependencies; an install that fails is said', async () => {
  const { checkoutBase } = await import('./git.js'), { spawnSync } = await import('node:child_process'), fs = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const top = fs.mkdtempSync(join(tmpdir(), 'wrkr-eol-')), app = join(top, 'app');
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: app, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  try {
    fs.mkdirSync(join(app, 'node_modules/a'), { recursive: true }); fs.writeFileSync(join(app, 'node_modules/a/index.js'), '1');
    git('init', '-qb', 'main'); git('config', 'core.autocrlf', 'false'); fs.writeFileSync(join(app, '.gitignore'), 'node_modules\n');
    fs.writeFileSync(join(app, 'package.json'), '{\n}\n'); fs.writeFileSync(join(app, 'package-lock.json'), '{\n}\n'); git('add', '-A'); git('commit', '-qm', '1');
    git('config', 'core.autocrlf', 'true');   // the base is now handed out with CRLF
    let asked = 0;
    const got = checkoutBase(app, git('rev-parse', 'HEAD'), join(top, 'base'), { install: () => { asked++; return 1; } });
    assert.match(fs.readFileSync(join(top, 'base/package.json'), 'utf8'), /\r\n/);
    assert.equal(asked, 0); assert.ok(got.linked); got.remove();
    fs.writeFileSync(join(app, 'package-lock.json'), '{ "other": 1 }\n');
    assert.throws(() => checkoutBase(app, git('rev-parse', 'HEAD'), join(top, 'base2'), { install: () => 1 }), /could not install .* `npm ci` ended with 1/);
    assert.ok(!fs.existsSync(join(top, 'base2')));
    assert.ok(fs.existsSync(join(app, 'node_modules/a/index.js')));
  } finally { fs.rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

test('walk: what is typed can be told apart, and fits the field', () => {
  const n = (over = {}) => ({ type: 'number', min: null, max: null, step: null, ...over }), v = (f, k, at) => Number(sample(f, k, at));
  // two items: their sum, their number, their product and either one are all different
  const [a, b] = [v(n(), 1), v(n(), 2)];
  assert.equal(new Set([a, b, a + b, a * b, 2, 1]).size, 6);
  assert.notEqual(v(n(), 1, 0), v(n(), 1, 1), 'two fields of one form differ');
  for (const [min, max, step] of [['1', '5', '1'], ['0', '1', '0.1'], ['1000', '', '500'], ['10', '10', ''], ['-5', '-2', ''], ['', '0', '']]) for (const k of [1, 2, 3]) {
    const f = n({ min, max, step }), x = v(f, k), from = min === '' ? 0 : Number(min);
    assert.ok(x >= from && (max === '' || x <= Number(max)), `${x} is in ${min}..${max}`);
    assert.ok(Math.abs((x - from) / (Number(step) || 1) - Math.round((x - from) / (Number(step) || 1))) < 1e-9, `${x} is a step of ${step} from ${from}`);
  }
  const t = { type: 'text', minlength: null, maxlength: null, pattern: null };
  assert.notEqual(sample(t, 1), sample(t, 2));
  assert.ok(sample({ ...t, maxlength: 4 }, 1).length <= 4);
  assert.ok(sample({ ...t, minlength: 20 }, 1).length >= 20);
  assert.equal(sample({ type: 'password' }, 1, 0), sample({ type: 'password' }, 1, 1), 'a password and its repetition are the same');
  assert.deepEqual([1, 2, 3].map((k) => sample({ type: 'select', options: [{ value: '' }, { value: 'a' }, { value: 'b' }] }, k)), ['a', 'b', 'a']);
});

test('walk: keys and choices are steps too', () => {
  const form = { path: 'form', fields: [{ path: '#kind', type: 'select', label: 'Kind' }], submit: { path: '#go', text: 'Go' } };
  assert.deepEqual(actionSteps('/', [{ kind: 'form', path: 'form', form, values: { '#kind': 'b' } }, { kind: 'keys', path: 'arrow', text: 'the right arrow key', keys: ['ArrowRight'] }]).map((s) => s.do), ['goto', 'select', 'click', 'press', 'expect_no_errors']);
});

test('walk: two sides that did the same are compared, and one kind of difference is known by where it is, not by how its words look', () => {
  const see = (lines, thrown = [], where = 'left') => ({ snap: { path: '/', lines, controls: [], texts: lines.map((l) => [l, `#${where}`]) }, problems: { thrown, console: [], failed: [] } });
  assert.equal(compare(see(['1 left']), see(['1 left'])), null);
  const a = compare(see(['1 left']), see(['2 left'])), b = compare(see(['5 left']), see(['7 left']));
  assert.equal(a.kind, 'state');
  assert.equal(kindOf(a), kindOf(b));
  assert.equal(kindOf(a), kindOf(compare(see(['1 left']), see(['gone']))));
  // a total and a count are two things, though both are only a number
  assert.notEqual(kindOf(compare(see(['1']), see(['2']))), kindOf(compare(see(['5'], [], 'total'), see(['7'], [], 'total'))));
  assert.deepEqual(shows(compare(see(['1', 'Hi']), { ...see(['1', 'Hi', 'sure?']), snap: { ...see(['1', 'Hi']).snap, lines: ['1', 'Hi', 'sure?'] } })), ['sure?']);   // what has no place is itself
  // a request is another one by what differs in it, not by what was typed
  const sends = (base, head) => kindOf({ kind: 'state', d: { onlyBase: [], onlyHead: [], controlsBase: [], controlsHead: [], asked: { base: [base], head: [head] } } });
  assert.equal(sends('POST app/n {"name":"one","sum":1}', 'POST app/n {"name":"ONE","sum":1}'), sends('POST app/n {"name":"two","sum":2}', 'POST app/n {"name":"TWO","sum":2}'));
  assert.notEqual(sends('POST app/n {"name":"one","sum":1}', 'POST app/n {"name":"ONE","sum":1}'), sends('POST app/n {"name":"one","sum":1}', 'POST app/n {"name":"one","sum":2}'));
  assert.equal(compare(see(['1 left']), see(['1 left'], ['TypeError: x'])).kind, 'errors');
  // after a step only the new version has, what it shows is held against nothing; what goes wrong is
  assert.equal(compare(see(['1 left']), see(['2 left']), true), null);
  assert.equal(compare(see(['1 left']), see(['2 left'], ['TypeError: x']), true).kind, 'errors');
});

test('held: the names the changed lines use, and what kinds their values are of', async () => {
  const { HOLD_SCRIPT, namesIn } = await import('./held.js'), { runInNewContext } = await import('node:vm');
  assert.deepEqual(namesIn("cart.items.push({ id: next, ...extra }); return `${total(cart)} of 'x' ${left}`; // note"), ['cart', 'next', 'total', 'left', 'extra']);
  const w = {};
  Object.assign(w, { window: w, Node: class {}, Event: class {}, Array, Map, Set, Date, Object, Promise, Number, JSON, String });
  runInNewContext(HOLD_SCRIPT({ cuts: [0, 1, 10], words: ['items', 'state'], values: ['open'] }), w);
  const cart = w.eval ? null : { items: [], state: 'open' }, say = () => { w.__wrkrHold.hit('a.js|3', { cart: () => cart, gone: () => { throw new ReferenceError('gone'); } }); return w.__wrkrHold.look().held['a.js cart']; };
  const kind = (x) => x.parts.join(', '), kinds = [kind(say())];
  for (const x of [3, 12, 14]) { cart.items.push(x); kinds.push(kind(w.__wrkrHold.look().held['a.js cart'])); }   // changed by other code: looked at all the same
  assert.equal(new Set(kinds).size, 3, `none, one and many: ${kinds.join(' / ')}`);
  cart.items.push(15);
  assert.equal(kind(w.__wrkrHold.look().held['a.js cart']), kinds[3], 'one more of the same is nothing new');
  assert.ok(kinds[0].includes('"open"'), 'a word of the code is itself');
  cart.state = 'Ann'; assert.ok(!kind(say()).includes('Ann'), 'any other text is data');
});

test('base copy: a package its server refuses is put inside with what it needs, and cleaning up touches the project in nothing', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync, existsSync, lstatSync, realpathSync, symlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'), { join, dirname } = await import('node:path'), { spawnSync } = await import('node:child_process'), { createRequire } = await import('node:module');
  const { checkoutBase, takeIn } = await import('./git.js');
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'wrkr-takein-'))), root = join(top, 'app'), copy = join(top, 'old');
  const put = (p, text) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); };
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: root, encoding: 'utf8' });
  const all = (d) => readdirSync(d, { recursive: true }).map(String).sort();
  try {
    put('package.json', '{"name":"app"}'); put('.gitignore', 'node_modules');
    // as pnpm lays it out: the package in a store, what it needs beside it
    const store = 'node_modules/.pnpm/ui@1/node_modules';
    put(`${store}/ui/package.json`, '{"name":"ui","main":"src/a.js"}'); put(`${store}/ui/src/a.js`, 'module.exports = require("deep");');
    put('node_modules/.pnpm/deep@1/node_modules/deep/index.js', 'module.exports = "deep";');
    symlinkSync(join(root, 'node_modules/.pnpm/deep@1/node_modules/deep'), join(root, store, 'deep'), 'junction');
    symlinkSync(join(root, store, 'ui'), join(root, 'node_modules/ui'), 'junction');
    put('node_modules/@other/thing/index.js', '1;');
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'one');
    const before = all(join(root, 'node_modules')), co = checkoutBase(root, git('rev-parse', 'HEAD').stdout.trim(), copy);
    assert.ok(lstatSync(join(copy, 'node_modules/ui')).isSymbolicLink());
    assert.deepEqual(takeIn(copy, ['GET /src/a.js → 403']), []);
    assert.deepEqual(takeIn(copy, [`GET /@fs/${join(root, store, 'ui/src/a.js').replace(/\\/g, '/')} → 403`]), ['ui']);
    assert.ok(!lstatSync(join(copy, 'node_modules/ui')).isSymbolicLink() && lstatSync(join(copy, 'node_modules/@other/thing')).isSymbolicLink());
    assert.equal(createRequire(join(copy, 'x.js'))('ui'), 'deep');
    // what a package inside needs can be refused too
    assert.deepEqual(takeIn(copy, [`GET /@fs/${join(root, 'node_modules/.pnpm/deep@1/node_modules/deep/index.js').replace(/\\/g, '/')} → 403`]), ['deep']);
    assert.equal(createRequire(join(copy, 'x.js'))('ui'), 'deep');
    assert.equal(co.remove(), true);
    assert.ok(!existsSync(copy));
    assert.deepEqual(all(join(root, 'node_modules')), before);
    assert.equal(readFileSync(join(root, store, 'ui/src/a.js'), 'utf8'), 'module.exports = require("deep");');
  } finally { rmSync(top, { recursive: true, force: true }); }
});

test('a saved test asks for what differed, as often as the old version had it', async () => {
  const { asBefore, notAsBefore } = await import('./walk.js');
  const was = { path: '/', lines: ['Total', '-$19.00', 'Paid'], controls: ['button "Pay"'] }, now = { path: '/', lines: ['Total', '-$19.00', '-$19.00', 'Paid'], controls: ['button "Pay"', 'button "Pay"'] };
  const step = asBefore(was, diffSnaps(was, now));
  assert.deepEqual(step, { do: 'expect_as_before', lines: [['-$19.00', 1]], controls: [['button "Pay"', 1]] });
  assert.equal(notAsBefore(was, step), null);
  assert.equal(notAsBefore(now, step), '"-$19.00" is there 2 times, not 1');
  assert.match(notAsBefore({ ...was, path: '/done' }, asBefore(was, diffSnaps(was, { ...was, path: '/done' }))), /ends at \/done, not at \//);
});

test('walk: the same steps show the same, however fast the browser is: an address that changed, sizes, movement, answers by event', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 120_000 }, async () => {
  const { chromium } = await import('playwright'), { createServer } = await import('node:http'), { launchOptions } = await import('../../engine/browser.js'), { side } = await import('./drive.js'), { each, enter, go, look } = await import('./walk.js');
  // the button lies far down, under something that slides in, and is only where it is seen once that has arrived
  const html = `<!doctype html><style>@keyframes in { from { transform: translateY(900px); } } #card { animation: in 700ms; height: 60px; background: #eee; }</style>
<a href="#a">A</a> <a href="#b">B</a><p id="at"></p><div id="box" style="width:100px"></div><p id="size"></p><p id="kept"></p><div id="card">Card</div><div style="height:1500px"></div><button>Keep</button><p id="n">0</p><script>
const $ = (id) => document.getElementById(id);
onhashchange = () => { $('at').textContent = 'at ' + location.hash; $('box').style.width = (location.hash === '#a' ? 200 : 300) + 'px'; };
new ResizeObserver(() => { $('size').textContent = 'size ' + $('box').offsetWidth; }).observe($('box'));
const db = new Promise((ok) => { const q = indexedDB.open('x', 1); q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onsuccess = () => ok(q.result); });
document.querySelector('button').onclick = async () => { const s = (await db).transaction('s', 'readwrite').objectStore('s'); s.put('kept ' + location.hash, 1).onsuccess = () => { s.get(1).onsuccess = (e) => { $('kept').textContent = e.target.result; $('n').textContent = Number($('n').textContent) + 1; }; }; };
</script>`;
  const server = createServer((q, r) => r.setHeader('content-type', 'text/html').end(html)).listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true }));
  try {
    const s = side(browser, { name: 'app', url: `http://127.0.0.1:${server.address().port}/`, ours: true }), vs = [await s.window(), await s.window(), await s.window()], shown = new Set(), click = (path) => ({ kind: 'click', path });
    for (let i = 0; i < 6; i++) await each(vs, async (v) => {
      await enter(v, '/');
      const lines = [];
      for (const a of ['a:nth-of-type(1)', 'button', 'a:nth-of-type(2)', 'button']) { await go(v, click(a)); lines.push((await look([v]))[0].snap.lines.slice(1).join(' | ')); }
      shown.add(lines.join('\n'));
    });
    assert.deepEqual([...shown], [['at #a | size 200 | Card | Keep | 0', 'at #a | size 200 | kept #a | Card | Keep | 1', 'at #b | size 300 | kept #a | Card | Keep | 1', 'at #b | size 300 | kept #b | Card | Keep | 2'].join('\n')]);
  } finally { await browser.close(); server.closeAllConnections(); server.close(); }
});

test('walk: one cause is told once, with everything it shows; another line and a line nobody knows stay apart', () => {
  const at = (line) => [{ file: 'a.js', line }], d = (name, steps, cause) => ({ name, steps: Array(steps).fill({}), cause });
  const list = [d('click dragons', 3, at(7)), d('click git', 2, at(7)), d('click git, signed out', 4, at(7)),
    d('the button stays', 5, at(7)), d('another line', 2, at(9)), d('no line', 2, null), d('no line either', 2, null)];
  // what has been shown while the walk went on is not taken back for a shorter way
  assert.deepEqual(gather([list[1], { ...list[0], early: true }]).map((x) => [x.name, x.also.length]), [['click dragons', 1]]);
  assert.deepEqual(gather(list).map((x) => [x.name, x.also.map((y) => y.name)]), [['click git', ['click dragons', 'click git, signed out', 'the button stays']], ['another line', []], ['no line', []], ['no line either', []]]);
  // the worst one stands for all
  assert.deepEqual(gather([list[1], { ...list[3], severity: 'high' }]).map((x) => [x.name, x.also[0].name]), [['the button stays', 'click git']]);
  // What the page throws while it opens, and a button that is not there after that; but not on another page, nor what shows something else, nor what another line did
  const pay = { kind: 'click', path: '#pay' }, more = { kind: 'click', path: '#more' }, threw = { ...d('open', 2, null), walkKind: 'errors', route: '/desk', way: [], where: '' }, lost = (o) => ({ ...d('pay', 3, null), walkKind: 'gone', route: '/desk', way: [pay], where: '', ...o });
  const names = (...l) => gather(l).map((x) => [x.name, x.also.map((y) => [y.name, !!y.follows])]);
  assert.deepEqual(names(lost(), threw), [['open', [['pay', true]]]]);
  for (const o of [{ route: '/' }, { walkKind: 'state' }, { cause: at(3) }, { where: ' (signed out)' }]) assert.equal(names(lost(o), threw).length, 2);
  assert.equal(names(lost(), { ...threw, way: [more] }).length, 2); assert.equal(names(lost({ way: [more, pay] }), { ...threw, way: [more] }).length, 1);
});

// What the server sets when it starts is the same in every page of one version, and another one in the other.
test('settle: what an app sets when it starts is no finding, and is taken out of the one beside it', async () => {
  const { settle } = await import('./walk.js'), { Seen } = await import('./seen.js');
  const app = (name) => ({ name, ours: true, app: {}, starts: 0, async again() { this.starts++; } }), none = { thrown: [], console: [], failed: [] };
  const told = async (total, release = (s) => `Release ${s.name}${s.starts}`, ours = true, more = {}) => {
    const sides = [app('a'), app('b')].map((s) => Object.assign(s, { ours })), end = (s) => ({ waits: '', at: 1, hangs: [], came: [], problems: none, change: { ran: ['p.js:1'] }, snap: { path: '/', lines: [release(s), `Total ${total(s)}`], controls: [], gaveUp: [] } });
    let gone = 0; const both = async (sides, route, acts) => ({ ...(more.ways !== undefined && gone++ >= more.ways ? { over: true } : {}), ends: sides.map(end), before: sides.map(end), failed: sides.map(() => null), errors: [], parted: [{ file: 'p.js', line: 1 }], through: ['p.js:1'], acts });
    const raw = [{ ...compare(...sides.map(end)), route: '/', acts: [{ kind: 'click', path: '#a', text: 'Add' }], act: null, change: { ran: ['p.js:1'] }, did: ['p.js:1'] }];
    const ledger = new Seen();
    return { sides, r: await settle({ sides, raw: raw.map((r) => ({ ...r, ...more })), kept: !!more.sent, both, ledger }), open: ledger.list('open') };
  };
  for (const release of [undefined, (s) => `${s.name}${s.starts}`]) {
    const { r, sides, open } = await told(() => 5, release);
    assert.deepEqual([r.length, new Set(open.map(whyOf)), sides.map((s) => s.starts)], [0, new Set(['varies']), [1, 1]]);
  }
  const { r: far, sides } = await told(() => 5, undefined, false);
  assert.deepEqual([far.length, far.same, sides.map((s) => s.starts)], [1, 'the app was not started here', [0, 0]]);   // told, and said why nobody can know
  // The time is over in the middle of a way, the first time it is shown again or after the new start: seen, and no finding.
  for (const [n, starts] of [[0, 0], [2, 1]]) {
    const t = await told((s) => (s.name === 'a' ? 5 : 6), undefined, true, { ways: n });
    assert.deepEqual([t.r.length, t.open.map(whyOf), t.sides.map((s) => s.starts)], [0, ['time'], [starts, starts]]); assert.match(t.open[0].what, /Total 5.*Total 6/);
  }
  // A server that keeps what it was sent and cannot be started anew: the same steps are not the same twice. Seen once, it is not told.
  const once = await told((s) => (s.name === 'a' ? 5 : 6), undefined, false, { sent: true });
  assert.deepEqual([once.r.length, once.open.map(whyOf)], [0, ['once']]); assert.match(once.open[0].what, /Total 5.*Total 6/);
  const { r: [f, ...more], r } = await told((s) => (s.name === 'a' ? 5 : 6)); assert.equal(r.same, null);
  assert.equal(more.length, 0); assert.match(f.head, /Total 6/); assert.doesNotMatch(f.head, /Release/);
});

// Two versions of a made-up app, in as many runs as it takes: what each shows in its nth run after its nth start, by these steps.
const played = async (base, head, { known, sent = false, turns = false, looks: most = Infinity, more = [], acts: way = [{ kind: 'click', path: '#a', text: 'Add' }] } = {}) => {
  const { settle } = await import('./walk.js'), { Seen } = await import('./seen.js'), ledger = new Seen(), none = { thrown: [], console: [], failed: [] };
  const sides = [base, head].map((of) => ({ of, runs: 0, starts: 0, turns, ours: true, app: {}, async again() { this.starts++; } }));
  const end = (s, acts) => { const x = s.of(s.runs++, s.starts, acts), l = Array.isArray(x) ? { lines: x } : x; return { waits: '', at: 1, hangs: [], came: [], problems: { ...none, thrown: l.thrown ?? [] }, change: { ran: ['p.js:1'] }, did: { ran: ['p.js:1'] }, knew: l.knew, data: l.data, snap: { path: '/', title: l.title ?? 'Shop', lines: l.lines ?? [], texts: (l.lines ?? []).map((t, i) => [t, l.at?.[i] ?? `#l${i}`]), controls: [], gaveUp: [] } }; };
  const both = async (_, route, acts) => { const ends = sides.map((s) => end(s, acts)); return { ends, before: ends, failed: [null, null], errors: [], parted: [{ file: 'p.js', line: 1 }], through: ['p.js:1'], acts }; };
  const looks = [sides.map((s) => end(s, way))], c = compare(...looks[0]), told = await settle({ sides, both, known, ledger, left: () => (sides[0].runs < most ? 1e6 : 0), raw: [c, ...more].flatMap((d, i) => (d ? [{ ...d, ...(i ? {} : { looks }), sent, route: '/', acts: i ? [{ kind: 'click', path: `#a${i}`, text: `Add ${i}` }] : way, change: { ran: ['p.js:1'] }, did: ['p.js:1'] }] : [])) });
  return { told: told.map((f) => f.head), like: told.flatMap((f) => [...f.like ?? []]), ways: told.map((f) => f.actions.map((a) => a.text)), open: ledger.list('open').map((x) => [whyOf(x), x.what]), all: ledger.list().length, runs: sides[0].runs };
};
const each = (l) => (n) => l[Math.min(n, l.length - 1)];

test('settle: the order of what is said, and the title, are part of what is said', async () => {
  const names = await played(() => ['Ann', 'Bob', 'Cid'], () => ['Cid', 'Bob', 'Ann']);
  assert.deepEqual(names, { like: [], ways: [['Add']], told: ['the order is another: before "Ann", "Bob", "Cid"; now "Cid", "Bob", "Ann"'], open: [], all: 1, runs: 4 });
  assert.match((await played(() => ['Price', '10', 'Tax', '2'], () => ['Price', '2', 'Tax', '10'])).told[0], /before "10", "Tax", "2"; now "2", "Tax", "10"/);
  assert.match((await played(() => ({ title: 'Cart (2)' }), () => ({ title: 'Cart (NaN)' }))).told[0], /the title of the page is "Cart \(NaN\)" \(before: "Cart \(2\)"\)/);
  // one that has another order each time by itself
  const lots = [['Ann', 'Bob', 'Cid'], ['Cid', 'Ann', 'Bob'], ['Bob', 'Ann', 'Cid'], ['Cid', 'Bob', 'Ann']], any = await played(each(lots), each([...lots].reverse()));
  assert.deepEqual([any.told, any.open.length], [[], 1]);
});

test('settle: one place that is wrong with other words after other steps is told once, and with those words', async () => {
  const at = (was, now) => { const s = (lines) => ({ waits: '', problems: { thrown: [], console: [], failed: [] }, snap: { path: '/', title: 'Shop', lines, texts: lines.map((t, i) => [t, `#l${i}`]), controls: [], gaveUp: [] } }); return compare(s(['Tags', was]), s(['Tags', now])); };
  const r = await played(() => ['Tags', 'About garden'], () => ['Tags', 'none'], { more: [at('About kitchen', 'none'), at('About kitchen', 'none'), at('About music', 'none')] });
  assert.equal(r.told.length, 1); assert.deepEqual(r.like.map(([w]) => /About (\w+)/.exec(w)[1]), ['kitchen', 'music']); assert.deepEqual(r.open, []);
});

test('settle: what varies by itself hides nothing beside it, and what cannot be known is said', async () => {
  const order = (n) => [`Order ${1000 + n}`];
  // (The old version shows another one each time by itself, and the new one the same each time, which the old one never did.)
  for (const x of ['NaN', 'undefined', '0']) { const r = await played(order, () => [`Order ${x}`]); assert.deepEqual([r.told, r.open], [[`before, the page showed "Order 1001"; now it shows "Order ${x}"`], []]); }
  // (Did the old one show it as well, once, it is nothing the change has done.)
  for (let k = 1; k < 4; k++) { const r = await played((n) => (n === k ? ['Order 0'] : order(n)), () => ['Order 0']); assert.deepEqual(r.told, [], `${k}`); assert.equal(r.open.length > 0, true); }
  // set when it starts
  const build = (_, start) => [`Build a${start}`];
  { const r = await played(build, () => ['Build undefined']); assert.deepEqual([r.told, r.open], [['before, the page showed "Build a0"; now it shows "Build undefined"'], []]); }
  assert.deepEqual((await played(build, (_, start) => [`Build b${start}`])).told, []);
  // a clock of the server, and a broken number, are the same from here: no alarm, and never without a word
  for (const now of [(n) => [`Order ${2000 + n}`], (n) => [`Order undefined-${n}`]]) { const r = await played(order, now); assert.deepEqual([r.told, new Set(r.open.map(([w]) => w))], [[], new Set(['varies'])]); assert.match(r.open.map(([, x]) => x).join(), new RegExp(`before "Order 1001", "Order 1002".*, now "${now(1)}"`)); }
  // some times and other times not
  const late = await played(() => ['2 left'], each([['3 left'], ['2 left'], ['3 left'], ['2 left']]));
  assert.deepEqual([late.told, late.open], [[], [['between', 'before "2 left", now "2 left", "3 left"']]]);
  const threw = await played(() => ['a'], each([{ lines: ['a'], thrown: ['Error: x'] }, { lines: ['a'] }]));
  assert.deepEqual([threw.told, threw.open.length], [[], 1]);
  assert.match((await played(() => ['a'], (n) => ({ lines: ['a'], thrown: [`Error: no order ${n}`] }))).told[0], /threw or failed: Error: no order/);
});

// With fewer steps only the number is another: that is not the break, however few steps it takes.
test('open: what the change does not lead to is named, and costs no pass', async () => {
  const { asideOf, entries, openOf, quietText, summaryOf } = await import('./open.js'), { Seen } = await import('./seen.js'), { makeRun } = await import('../runs.js');
  const off = entries(['point at "Help"'], 'not tried: the check stopped', { led: false }), raw = (open) => ({ findings: [], notes: [], compared: true, exercised: { state: 'ran' }, open });
  assert.deepEqual([openOf(raw(off)), asideOf(raw(off)).map((x) => x.what), quietText(summaryOf(raw(off)))], [[], ['point at "Help"'], null]);
  const run = (open) => makeRun({ root: process.cwd(), check: 'verify', raw: raw(open) }), a = run(off), b = run([...off, ...entries(['click "Pay"'], 'not tried: the check stopped')]);
  assert.deepEqual([a.result, a.summary.headline, a.details.aside.length, a.details.open], ['pass', 'nothing found', 1, undefined]);
  assert.deepEqual([b.result, b.summary.headline], ['neutral', 'no finding; open: not tried: the check stopped: click "Pay"']);
  // What is another each time says nothing of the change where no changed line had run by then; seen with one once, it is open. Two that parted are open whatever ran.
  const seen = new Seen(), at = { at: '/', was: ['1'], now: ['2'] };
  seen.varies([{ at: 'a' }], { ...at, ran: false }); seen.varies([{ at: 'b' }], { ...at, ran: false }); seen.varies([{ at: 'b' }], { ...at, ran: true }); seen.take('x', { ...at, ran: false });
  assert.deepEqual(seen.list('open').map((x) => !!x.idle), [true, false, false]);
});

test('what several share is changed when nobody is at it, and nobody begins meanwhile', async () => {
  const { sharing } = await import('./walk.js'), s = sharing(), said = [], wait = () => new Promise((ok) => setTimeout(ok, 5));
  const does = (name) => async () => { said.push(name); await wait(); said.push(`${name} done`); };
  const two = [s.at(does('a')), s.at(does('b'))]; await wait();
  await Promise.all([...two, s.alone(does('C')), s.at(does('d')), s.alone(does('E')).then(() => s.at(does('f')))]);
  const [c, e] = ['C', 'E'].map((x) => said.indexOf(x)); assert.ok(said.indexOf('a done') < c && said.indexOf('b done') < c, said.join());
  assert.deepEqual([said[c + 1], said[e + 1], said.length], ['C done', 'E done', 12]);
  await assert.rejects(s.alone(async () => { throw new Error('no'); })); await s.at(does('g'));
});

test('settle: a way is made no shorter than what it shows, beside a number that is another each time', async () => {
  let nr = 1000; const add = (text) => ({ kind: 'click', path: `#${text}`, text }), price = { Soup: 6, Cake: 4, Tea: 2 };
  const till = (by) => (n, start, acts) => [`Order ${nr++}`, ...acts.filter((a) => price[a.text]).map((a) => `${a.text} ${price[a.text]}`).sort(by)], cheap = (a, b) => (a.split(' ')[1] - b.split(' ')[1]);
  const r = await played(till((a, b) => cheap(b, a)), till(cheap), { acts: ['Tea', 'Menu', 'Cake'].map(add) });
  assert.deepEqual([r.told, r.ways], [['the order is another: before "Cake 4", "Tea 2"; now "Tea 2", "Cake 4"'], [['Tea', 'Cake']]]);
});

// Pages that are another each time by themselves, seen two thousand times over: how often is that told as a difference? And is a
// break beside it found? (The dice begin at the same number, so this gives the same every time.)
test('settle: what a page does by itself is hardly ever told, and a break beside it is always found', { timeout: 300_000 }, async () => {
  let x = 1; const dice = (n) => { x = (Math.imul(x, 48271) >>> 0) % 2147483647; return Math.floor((x / 2147483647) * n); };
  const mixed = (l) => { l = [...l]; for (let i = l.length - 1; i > 0; i--) { const j = dice(i + 1); [l[i], l[j]] = [l[j], l[i]]; } return l; }, rows = (n) => Array.from({ length: n }, (_, i) => `Row ${i}`), page = (...l) => () => ['Top', ...l.flatMap((f) => f()), 'End'];
  const told = async (base, head, tries) => { let n = 0; for (let i = 0; i < tries; i++) n += (await played(base, head)).told.length > 0; return n / tries; };
  const own = { ...Object.fromEntries([3, 4, 8, 12].map((n) => [`${n} rows in any order`, () => mixed(rows(n))])), 'one word of two': () => [`Hi ${dice(2)}`], 'one word of four': () => [`Hi ${dice(4)}`], 'a line that is there or not': () => (dice(2) ? ['Late'] : []), 'some of four rows': () => rows(4).filter(() => dice(2)), 'a number that is another each time': () => [`Order ${dice(1e9)}`] };
  const often = {}, missed = [];
  for (const [name, f] of Object.entries(own)) {
    often[name] = await told(page(f), page(f), 2000);
    if (await told(page(f, () => ['Total 9']), page(f, () => ['Total 8']), 50) < 1) missed.push(name);
  }
  assert.deepEqual(missed, []); if (process.env.WRKR_DEBUG) console.log(JSON.stringify(often));
  // A coin that falls the same way three times in the one and the other way three times in the other: 1 in 32, and the walk has to have seen it before.
  assert.ok(Object.values(often).every((n) => n < 1 / 32), JSON.stringify(often));
  for (const k of ['4 rows in any order', '8 rows in any order', '12 rows in any order', 'a number that is another each time']) assert.equal(often[k], 0, k);
});

test('versus: requests in another order, what goes wrong while the old version stands earlier, and after a request that was held back, is said', () => {
  const see = (more = {}, snap = {}) => ({ waits: '', at: 1, hangs: [], came: [], problems: { thrown: [], console: [], failed: [] }, snap: { path: '/', title: 'Shop', lines: ['Hi'], texts: [], controls: [], gaveUp: [], asked: [], ...snap }, ...more }), threw = { problems: { thrown: ['Error: x'], console: [], failed: [] } };
  const a = ['POST app/one 1', 'POST app/two 2'], o = versus(see({}, { asked: a }), see({}, { asked: [...a].reverse() })).c;
  assert.deepEqual([o.kind, o.open], ['open', [{ why: 'order', was: ['POST app/one 1, then POST app/two 2'], now: ['POST app/two 2, then POST app/one 1'], at: 'the order of its requests' }]]);
  const m = versus(see({ apart: 'clock' }), see({ apart: 'clock', at: 2, ...threw })).c; assert.deepEqual([m.kind, m.open.map((x) => [x.why, x.now])], ['open', [['moment', ['Error: x']]]]);
  assert.equal(versus(see({ apart: 'clock', at: 2 }), see({ apart: 'clock', at: 1, ...threw })).c.kind, 'errors');
  const r = versus(see(), see(threw, { asked: ['POST app/one 1'] })).c; assert.deepEqual([r.kind, r.h.thrown, r.open.map((x) => [x.why, x.now])], ['state', [], [['request', ['Error: x']]]]);
});

test('settle: what a version showed when the walk was there counts, too', async () => {
  // the old version says both words, the second of them only when it was looked at first
  const words = (...l) => { let n = 0; return () => [`Hi ${l[Math.min(n++, l.length - 1)]}`]; };
  const r = await played(words('Ann', 'Bob'), words('Bob', 'Ann')); assert.deepEqual([r.told, r.open.length > 0], [[], true]);
  assert.equal((await played(words('Ann'), words('Bob'))).told.length, 1);
});

test('settle: a look from before it was known what goes on for good on the page stands at another moment, and is none like the others', async () => {
  // (a countdown: the page is waited for 20 s until the countdown is known, and a second from then on)
  const r = await played((n) => ({ lines: [n < 2 ? '29:42' : '30:00'], knew: n < 2 ? 0 : 1 }), (n) => ({ lines: [n < 2 ? '24:42' : '25:01'], knew: n < 2 ? 0 : 1 }));
  assert.equal(r.told.length, 1, JSON.stringify(r.open)); assert.match(r.told[0], /25:01/); assert.deepEqual(r.open, []);
});

test('settle: what stands at a place that was seen to vary by itself is no finding until it was there too often for luck, and it is said', async () => {
  const see = (lines, thrown = []) => ({ waits: '', problems: { thrown, console: [], failed: [] }, snap: { path: '/', title: 'Shop', lines, texts: lines.map((t, i) => [t, `#l${i}`]), controls: [], gaveUp: [] } });
  // (Only the old version was seen to do it, and once.)
  const known = new Known(); learn(known, seenAs([see(['Total 5']), see(['Total 7'])]), seenAs([see(['Total 6']), see(['Total 6'])]));
  const { c, varies } = versus(see(['Total 9']), see(['Total NaN']), false, known);
  assert.equal(c, null); assert.deepEqual(varies.map((x) => [x.was, x.now, x.one]), [[['Total 9'], ['Total NaN'], true]]);
  const r = await played(() => ['Total 9'], () => ['Total NaN'], { known, looks: 2 }); assert.deepEqual(r.told, []); const moves = r.open.find(([why]) => why === 'moves'); assert.match(moves?.[1] ?? JSON.stringify(r), /Total 9.*Total NaN/);
  assert.equal((await played(() => ['Total 9'], () => ['Total NaN'], { known })).told.length, 1); assert.equal((await played(() => ['Total 9'], () => ['Total NaN'])).told.length, 1);
  // (When both were seen to change there nobody knows, however still they stand.)
  { const both = new Known(); for (const n of [5, 6]) learn(both, seenAs([see([`Total ${n}`]), see(['Total 7'])]), seenAs([see([`Total ${n}`]), see(['Total 8'])])); assert.deepEqual((await played(() => ['Total 9'], () => ['Total NaN'], { known: both })).told, []); }
  // an error that comes some times is one of these
  const errors = new Known(); learn(errors, seenAs([see(['Hi']), see(['Hi'], ['Error: late'])]), seenAs([see(['Hi']), see(['Hi'])]));
  const e = versus(see(['Hi']), see(['Hi'], ['Error: late', 'Error: new']), false, errors).c; assert.deepEqual([e.h.thrown, e.open.map((x) => [x.why, x.now])], [['Error: new'], [['moves', ['Error: late']]]]);
});

test('an app that was stopped: what was seen by then is said, and none of it told', async () => {
  const { Seen } = await import('./seen.js'), l = new Seen(); l.end(l.take('a', { after: 'x', what: 'y' }), 'told'); l.take('b', { after: 'x', what: 'z' }); l.varies([{ was: ['1', '2'], now: ['3', '4'], at: '#c' }], { at: '/', after: 'x', lines: [] });
  l.stopped(); assert.deepEqual(l.list('open').map((x) => x.why), [WHY.stopped.text, WHY.stopped.text, WHY.varies.text]);
});

test('what was seen has one of three ends, and the headline names what is no finding', async () => {
  const { answers, answerText, standing } = await import('./answers.js'), { quietText, summaryOf } = await import('./open.js'), { Seen } = await import('./seen.js'), { Ran } = await import('./ran.js'), ran = new Ran(new Map(), 'head');
  ran.ran.add('a.js:1'); ran.seen.add('a.js');
  const ledger = new Seen(), x = ledger.take('k', { after: 'click "Add" on /', what: 'before "1"; now "2"', lines: ['a.js:1'] });
  const of = (differences = []) => { const open = ledger.list('open'), l = answers({ lines: new Map([['a.js', new Set([1])]]), runs: new Map([['a.js', new Set([1])]]), ran, walks: [{ stopped: null, lines: [], ran_after: { 'a.js:1': ['click "Add"'] } }], differences, open }); return [answerText(l[0]), quietText(summaryOf({ open: [...open, ...standing({ answers: l, files: [], walks: [] }).open], meant: differences.filter((d) => !d.severity) }))]; };
  // nobody has said anything about it yet: it is open
  assert.deepEqual(of(), ['a.js:1 ran, but was not compared, because a difference was seen with it and not settled: seen to differ, and not tried again before the check came to its end.', 'no finding; open: seen to differ, and not tried again before the check came to its end: after click "Add" on /, before "1"; now "2"; not checked: the changed line']);
  ledger.end(x, 'open', 'again'); assert.match(of()[1], /^no finding; open: seen to differ, and not again after the same steps: /);
  ledger.end(x, 'meant', 'the goal says so');
  assert.deepEqual(of([{ name: 'click "Add"', lines: ['a.js:1'], severity: null }]), ['a.js:1 ran, and what came of it is different now (the AI holds that for what the change was made for: click "Add").', 'no finding; the AI holds 1 difference for what the change was made for']);
  ledger.end(x, 'told'); ledger.varies([{ was: ['1', '2'], now: ['3', '4'], at: '#clock' }, { was: ['2'], now: ['5'], at: '#clock' }], { at: '/', after: 'open the screen on /', lines: ['a.js:1'] });
  assert.deepEqual(of(), [`a.js:1 ran, and both versions showed the same for what it met. It ran after: click "Add". Not settled: open the screen on /, before "1", "2", now "3", "4", "5" (${WHY.varies.text}).`, `no finding; open: ${WHY.varies.text}: after open the screen on /, before "1", "2", now "3", "4", "5"`]);
});

// Which one is chosen is said by how it looks: whatever its class is called, and whatever the style is made into.
test('walk: the one that is marked is told by its look, and a page in other clothes is no difference', () => {
  const of = (...looks) => ({ path: '/', lines: [], controls: looks.map((l, i) => `button "Tab ${i}" look ${l}`) }), told = (a, b) => { const d = diffSnaps(of(...a), of(...b)); return d && describeDiff(d); };
  assert.equal(told(['on', 'off'], ['on', 'off']), null);
  assert.equal(told(['on', 'off', 'off'], ['on2', 'off2', 'off2']), null);
  assert.deepEqual(sameLooks(of('on', 'off').controls, of('on2', 'off').controls).dressed, ['Tab 0']);   // that is said, not told
  assert.equal(told(['on', 'off'], ['off', 'on']), 'button "Tab 0", button "Tab 1" look different');
  assert.equal(told(['on', 'off', 'off'], ['on2', 'off2', 'on2']), 'button "Tab 2" looks different');
  assert.equal(told(['on', 'off'], ['off', 'off']), 'button "Tab 0" looks different');
  assert.equal(told(['on', 'off'], ['other', 'other']), 'button "Tab 1" looks different');
});

// A wrong total and a wrong count are both a number that is another one. Seen after two presses, by two changed lines or in
// two places of the page, they are two findings; the same place by the same line, with other numbers, is one.
test('settle: two numbers that are wrong are told each by itself, and one that is wrong in two states once', async () => {
  const { settle } = await import('./walk.js'), side = (name) => ({ name, ours: true, app: {}, async again() {} }), sides = [side('a'), side('b')];
  const end = (s, { at, line, n }) => ({ waits: '', at: 1, hangs: [], came: [], problems: { thrown: [], console: [], failed: [] }, change: { ran: [line] }, snap: { path: '/', lines: [String(n + (s.name === 'b'))], texts: [[String(n + (s.name === 'b')), at]], controls: [], gaveUp: [] } });
  const told = async (...l) => {
    const both = async (sides, route, [{ text }]) => { const x = l[Number(text)], ends = sides.map((s) => end(s, x)); return { ends, before: ends, failed: [null, null], errors: [], parted: [], through: [x.line], acts: [{ kind: 'click', path: '#b', text }] }; };
    return (await settle({ sides, both, raw: l.map((x, i) => ({ ...compare(...sides.map((s) => end(s, x))), route: '/', acts: [{ kind: 'click', path: '#b', text: String(i) }], change: { ran: [x.line] }, did: [x.line] })) })).map((f) => f.states);
  };
  assert.deepEqual(await told({ at: '#total', line: 'p.js:1', n: 5 }, { at: '#count', line: 'p.js:1', n: 7 }), [1, 1]);
  assert.deepEqual(await told({ at: '#total', line: 'p.js:1', n: 5 }, { at: '#total', line: 'p.js:9', n: 7 }), [1, 1]);
  assert.deepEqual(await told({ at: '#total', line: 'p.js:1', n: 5 }, { at: '#total', line: 'p.js:1', n: 7 }), [2]);
});

test('a question in a window of the browser: what was answered is kept beside it', () => {
  const page = new EventEmitter(), w = watch(page, 'http://localhost', { ours: true }), given = [];
  const ask = (type, message, suggests = '') => page.emit('dialog', { type: () => type, message: () => message, defaultValue: () => suggests, accept: async (t) => { given.push(t); }, dismiss: async () => { given.push('no'); } });
  ask('confirm', 'Delete this?'); ask('prompt', 'Its name?'); ask('prompt', 'Its name?', 'Untitled'); ask('alert', 'Done');
  w.no = true; ask('confirm', 'Delete this?'); ask('beforeunload', '');   // (the walk itself leaves the page)
  assert.deepEqual(given, [undefined, 'Sample item 9', 'Untitled', undefined, 'no', undefined]);
  assert.deepEqual(w.asks.map((x) => [x.what, x.answer, x.leaves]), [['"Delete this?"', 'yes', false], ['"Its name?"', '"Sample item 9"', false], ['"Its name?"', '"Untitled"', false], ['"Delete this?"', 'no', false], ['"leave this page?"', 'yes', true]]);
  assert.deepEqual(w.said, ['confirm: Delete this?', 'prompt: Its name?', 'prompt: Its name?', 'alert: Done', 'confirm: Delete this?']);
});

test('learn: from looks that cannot be held against each other nothing is learned, and none of them is an error', () => {
  const see = (text, more = {}) => ({ waits: '', problems: { thrown: [], console: [], failed: [] }, snap: { path: '/', title: 'Shop', lines: [text], texts: [[text, '#l0']], controls: [], gaveUp: [] }, ...more });
  const known = new Known(), other = seenAs([see('Total 6'), see('Total 6')]);
  learn(known, seenAs([see('Total 5', { apart: 'clock' }), see('Total 7', { apart: 'clock' })]), other); learn(known, seenAs([see('Total 5', { apart: 'clock' }), see('Total 7')]), other);
  assert.equal(versus(see('Total 9'), see('Total NaN'), false, known).c?.kind, 'state');
});

test('settle: on data both versions change every way leaves something there, and that is no change by itself', async () => {
  // (Each article that is added is there for both, and the new version lists the tags of all of them wrong.
  // Their server is none of the app's own. Something that changes by itself while nobody has changed the data is known as ever.)
  let n = 0; const list = (tags) => () => { n++; return { data: n, lines: ['Articles', ...Array.from({ length: n }, () => `Tags: ${tags}`)] }; };
  const shared = await played(list('a, b'), list(','), { turns: true }); assert.equal(shared.told.length, 1, JSON.stringify(shared)); assert.match(shared.told[0], /Tags: ,/);
});

test('settle: where the server may keep what a step sent, every look begins on a server nobody has used, and those are the words that are told', async () => {
  // (Nobody has asked yet whether it keeps anything: `kept` is not given.)
  const notes = (say) => { let start = 0, n = 2; return (_, now) => { if (now !== start) { start = now; n = 2; } n++; return ['Notes', say(n)]; }; };
  const r = await played(notes((n) => `${n} notes`), notes((n) => (n > 2 ? 'many notes' : `${n} notes`)), { sent: true });
  assert.deepEqual([r.told, r.open], [['before, the page showed "3 notes"; now it shows "many notes"'], []]);
  const { settle } = await import('./walk.js'), { Seen } = await import('./seen.js');
  // Two that are tried at once, the second one slower: each stands on its own servers, whatever the first one finds out meanwhile.
  const tasks = (by) => (s) => { if (s.now !== s.starts) { s.now = s.starts; s.n = 2; } return `${++s.n * by} tasks`; }, two = [tasks(1), tasks(2)];
  const sides = two.map((of) => ({ of, starts: 0, ours: true, app: {}, async again() { this.starts++; } })), ledger = new Seen(), nap = (ms) => new Promise((ok) => setTimeout(ok, ms)), none = { thrown: [], console: [], failed: [] };
  const end = (s, line) => ({ waits: '', at: 1, hangs: [], came: [], problems: none, change: { ran: [`p.js:${line}`] }, did: { ran: [`p.js:${line}`] }, snap: { path: '/', title: 'Tasks', lines: [s.of(s)], texts: [], controls: [], gaveUp: [] } });
  const both = async (_, route, acts) => { const line = acts[0].path === '#a' ? 1 : 2, ends = sides.map((s) => end(s, line)); await nap(line === 1 ? 5 : 60); return { ends, before: ends, failed: [null, null], errors: [], parted: [{ file: 'p.js', line }], through: [`p.js:${line}`], acts }; };
  const raw = ['#a', '#b'].map((path, i) => ({ ...compare(...sides.map((s) => { s.now = null; return end(s, i + 1); })), sent: true, route: '/', acts: [{ kind: 'click', path, text: path }], change: { ran: [`p.js:${i + 1}`] }, did: [`p.js:${i + 1}`] }));
  const at = await settle({ sides, both, ledger, raw });
  assert.deepEqual([at.map((f) => f.head), ledger.list('open').map((x) => x.why)], [['before, the page showed "3 tasks"; now it shows "6 tasks"', 'before, the page showed "3 tasks"; now it shows "6 tasks"'], []]);
  // A number that is another each time is so on a new server too.
  assert.deepEqual((await played((n) => [`Order ${1000 + n}`], (n) => [`Order ${2000 + n}`], { sent: true })).told, []);
});

test('learn: what was seen between two changes of data both versions look at is no change by itself, and without one it is', () => {
  const see = (text, data) => ({ data, waits: '', problems: { thrown: [], console: [], failed: [] }, snap: { path: '/', title: 'Shop', lines: [text], texts: [[text, '#l0']], controls: [], gaveUp: [] } }), after = (...data) => { const known = new Known(); learn(known, seenAs(data.map((d, i) => see(`Total ${i}`, d))), seenAs(data.map((d) => see('Total 6', d)))); return versus(see('Total 9', 9), see('Total NaN', 9), false, known).c?.kind ?? null; };
  assert.deepEqual([after(1, 2), after(2, 2)], ['state', null]);
});

test('settle: other markup around a text that is another one each time is no break; a word that is wrong each time is one, in whatever box', async () => {
  // (Where a text stands is no name of it: a box that is another kind of box now is at another place, and what stood in it is still there.)
  const page = (text, at) => ({ lines: ['Mug', 'Cup', text, 'Pay'], at: ['main > ul > li:1', 'main > ul > li:2', at, 'main > p:3'] }), p = 'main > p:1', div = 'main > div:1';
  const order = (n) => `Order ${1000 + 37 * n}`, clock = (n) => `12:04:${10 + n}`, tip = (n) => `Tip ${[3, 1, 4, 2, 5][n % 5]}`;
  const row = (text) => (n) => ({ lines: [text(n), text(n + 3)], at: ['main > ul > li:1', 'main > ul > li:2'] }), listed = (f) => (n) => { const l = f(n); return { ...l, at: l.at.map((a) => a.replace('ul', 'ol')) }; };
  const pairs = [
    ['a number, p to div', (n) => page(order(n), p), (n) => page(order(n + 50), div)], ['one more div around it', (n) => page(order(n), p), (n) => page(order(n + 50), `${div} > p:1`)],
    ['an empty div before it', (n) => page(order(n), div), (n) => page(order(n + 50), 'main > div:2')], ['a clock, p to div', (n) => page(clock(n), p), (n) => page(clock(n + 9), div)],
    ['a tip, p to div', (n) => page(tip(n), p), (n) => page(tip(n + 2), div)], ['two of a list, ul to ol', row(tip), listed(row((n) => tip(n + 2)))],
  ];
  for (const [what, base, head] of pairs) for (const turns of [false, true]) assert.deepEqual((await played(base, head, { turns })).told, [], what);
  for (const at of [p, div]) assert.equal((await played((n) => page(order(n), p), () => page('Order undefined', at))).told.length, 1, at);
});
