// Self-test of the findings model, delta store and ledger (no browser).
//   node cli/test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.js';
import { locatorOf, pageInstances, findingsDigest } from './findings.js';
import { describeState, stateId } from './states.js';

const el = (over = {}) => ({
  tag: 'button', connected: true, excerpt: '<button class="x">', shape: 'html>body|button{class}()', rect: null, styles: {}, order: 0,
  attrName: '', attrRole: null, key: null, heading: 'Checkout',
  ax: { role: 'button', name: 'Pay now', ignored: false, path: [{ role: 'main', name: null }, { role: 'form', name: 'Payment' }] }, ...over,
});
const page = (els, findings) => ({ elements: els, findings, checkErrors: [] });
const ref = { key: '/checkout', url: 'http://x/checkout', state: { id: 'initial' } };

// Locators: role path + name; class and wrapper changes do not matter.
assert.equal(locatorOf(el()), 'main > form "Payment" > button "Pay now"');
const a = pageInstances(page([el()], [{ rule: 'r', kind: 'fail', sc: ['2.4.7'], e: 0 }]), ref)[0];
const b = pageInstances(page([el({ excerpt: '<button class="y">', shape: 'html>body>div|button{class}()' })], [{ rule: 'r', kind: 'fail', sc: ['2.4.7'], e: 0 }]), ref)[0];
assert.equal(a.fingerprint, b.fingerprint, 'class / wrapper churn keeps the fingerprint');
assert.notEqual(a.group, b.group, 'different markup is a different component');
// Unnamed elements: identified by resource / destination, else section heading.
assert.equal(locatorOf(el({ tag: 'img', ax: { role: 'image', name: '', ignored: false, path: [] }, key: { attr: 'src', value: '/a.png' } })), 'image src="/a.png"');
assert.equal(locatorOf(el({ tag: 'b', ax: null })), '<b> (under heading "Checkout")');
// Two identical locators on one page are numbered in document order.
const two = pageInstances(page([el(), el({ order: 1 })], [{ rule: 'r', kind: 'fail', sc: ['2.4.7'], e: 0 }, { rule: 'r', kind: 'fail', sc: ['2.4.7'], e: 1 }]), ref);
assert.equal(new Set(two.map((i) => i.fingerprint)).size, 2);
// Regression (fingerprints renumbered by position): two unnamed paragraphs
// under one heading. Fixing the first, or inserting a third before them, must
// not move the second into another fingerprint.
{
  const p = (text, order) => el({ tag: 'p', ax: null, heading: 'News', order, excerpt: `<p class="muted">${text}</p>` });
  const fps = (els) => pageInstances(page(els, els.map((_, e) => ({ rule: 'axe/color-contrast', kind: 'fail', sc: ['1.4.3'], e }))), ref).map((i) => i.fingerprint);
  const [first, second] = fps([p('Posted Monday', 0), p('Posted Tuesday', 1)]);
  assert.notEqual(first, second);
  assert.deepEqual(fps([p('Posted Tuesday', 0)]), [second], 'fixing the first keeps the second');
  assert.deepEqual(fps([p('Posted Sunday', 0), p('Posted Monday', 1), p('Posted Tuesday', 2)]).slice(1), [first, second], 'an earlier sibling keeps both');
  assert.deepEqual(fps([p('Posted Tuesday', 0), p('Posted Monday', 1)]), [second, first], 'reordering keeps both');
  // Unrelated churn: class, wrapper and a fix-set style attribute.
  assert.deepEqual(fps([el({ tag: 'p', ax: null, heading: 'News', order: 0, excerpt: '<p class="x" style="color:#000">Posted Monday</p>', shape: 'html>body>div|p{class style}()' })]), [first]);
  // Truly identical elements are still told apart (numbered).
  assert.equal(new Set(fps([p('Same', 0), p('Same', 1)])).size, 2);
  // Attributes that say what an element is tell it apart; text churn of a named element's children does not matter for its name.
  const inp = (name, order) => el({ tag: 'input', ax: { role: 'textbox', name: '', ignored: false, path: [] }, order, excerpt: `<input type="text" name="${name}">` });
  const [x, y] = fps([inp('city', 0), inp('zip', 1)]);
  assert.deepEqual(fps([inp('zip', 0)]), [y]);
  assert.notEqual(x, y);
}

// Registry written with wrkr-fp/1 fingerprints carries over to fp/2.
{
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-test-'));
  try {
    const store = new Store(dir);
    const inst = pageInstances(page([el()], [{ rule: 'r', kind: 'fail', sc: ['2.4.7'], e: 0 }]), ref);
    const old = inst[0].legacy[0];
    writeFileSync(store.registryFile, JSON.stringify({ schema: 'wrkr-registry/1', findings: {
      [old]: { rule: 'r', sc: ['2.4.7'], kind: 'fail', locator: inst[0].locator, firstSeen: '0', pages: ['/checkout'], history: [{ run: '0', event: 'new' }], status: 'open', lastSeen: '0' },
    } }));
    const d = store.delta(inst, new Set(['/checkout']));
    assert.equal(d.status[inst[0].fingerprint], 'persisting', 'legacy entry recognised');
    assert.equal(d.fixed.length, 0, 'legacy entry not reported fixed');
    store.commit({ runId: '1', date: '2026-10-31', tool: {}, target: 't', pages: ['/checkout'], findings: inst, digest: findingsDigest(inst), delta: d, reportDigest: 'd' });
    const reg = store.registry();
    assert.equal(reg.fingerprints, 'wrkr-fp/2');
    assert.deepEqual(Object.keys(reg.findings), [inst[0].fingerprint]);
    assert.equal(reg.findings[inst[0].fingerprint].firstSeen, '0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
// The same rule twice on one element (two traversals) is one instance.
assert.equal(pageInstances(page([el()], [{ rule: 'r', kind: 'fail', sc: ['2.4.7'], e: 0 }, { rule: 'r', kind: 'fail', sc: ['2.4.7'], e: 0, detail: 'x' }]), ref).length, 1);

// Delta and ledger.
const dir = mkdtempSync(join(tmpdir(), 'wrkr-test-'));
try {
  const store = new Store(dir);
  const f = (fp, page = '/p') => ({ fingerprint: fp, rule: 'r', sc: ['1.1.1'], kind: 'fail', locator: fp, occurrences: [{ page }] });
  const run = (id, findings, clean) => {
    const delta = store.delta(findings, new Set(clean));
    store.commit({ runId: id, date: '2026-10-23', tool: {}, target: 't', pages: clean, findings, digest: findingsDigest(findings), delta, reportDigest: 'd' });
    return delta;
  };
  let d = run('1', [f('A'), f('B'), f('C', '/q')], ['/p', '/q']);
  assert.deepEqual(d.status, { A: 'new', B: 'new', C: 'new' });
  // B gone from a re-checked page: fixed. C's page not scanned: not re-checked.
  d = run('2', [f('A')], ['/p']);
  assert.equal(d.status.A, 'persisting');
  assert.deepEqual(d.fixed.map((x) => x.fingerprint), ['B']);
  assert.deepEqual(d.unverified.map((x) => x.fingerprint), ['C']);
  // B back: regressed.
  d = run('3', [f('A'), f('B')], ['/p']);
  assert.equal(d.status.B, 'regressed');
  assert.ok(store.verify().ok);
  assert.equal(store.verify().entries, 3);
  // Tampering: edit a past run's counts, or drop a run.
  const lines = readFileSync(store.ledgerFile, 'utf8').trim().split('\n');
  const edited = JSON.parse(lines[1]); edited.findings.fail = 0;
  writeFileSync(store.ledgerFile, [lines[0], JSON.stringify(edited), lines[2]].join('\n') + '\n');
  assert.equal(store.verify().ok, false, 'edited entry detected');
  writeFileSync(store.ledgerFile, [lines[0], lines[2]].join('\n') + '\n');
  assert.equal(store.verify().ok, false, 'dropped entry detected');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// Explored states: plain-English `how`, state class, stable ids.
{
  const ep = 'GET api.example/api/articles';
  const report = { bodies: { h1: { articles: [{ title: 'Lorem ipsum dolor 1' }], articlesCount: 3 }, h2: { articles: [] }, h3: { articles: [{ title: 'x '.repeat(30).trim() }] } } };
  const st = (over) => ({ route: '/', auth: false, world: { bodies: { [ep]: 'h1' }, storage: null, override: null }, ...over });
  assert.equal(describeState(report, st({})).cls, 'signed out');
  assert.equal(describeState(report, st({ auth: true, world: { bodies: {}, storage: ['localStorage:jwt'], override: null } })).cls, 'signed in');
  const err = describeState(report, st({ endpoint: ep, variant: 'error 500', data: { status: 500, body: 'h1' } }));
  assert.equal(err.cls, 'error');
  assert.match(err.how, /^GET api\.example\/api\/articles answered 500;/);
  assert.equal(describeState(report, st({ endpoint: ep, variant: 'never responds', data: 'pending' })).cls, 'loading');
  assert.equal(describeState(report, st({ endpoint: ep, variant: 'articles empty', data: { status: 200, body: 'h2' } })).cls, 'empty');
  assert.equal(describeState(report, st({ endpoint: ep, variant: 'articles x11', data: { status: 200, body: 'h1' } })).cls, 'many items');
  assert.equal(describeState(report, st({ endpoint: ep, variant: 'articles[0].title long', data: { status: 200, body: 'h3' } })).cls, 'long text');
  assert.equal(describeState(report, st({ endpoint: ep, variant: 'articlesCount = 0', data: { status: 200, body: 'h1' } })).cls, 'edge value');
  // A page that threw is an error state, base or not, and says so.
  const threw = describeState(report, st({ auth: true, threw: ['TypeError: x.map is not a function'], world: { bodies: {}, storage: ['localStorage:jwt'], override: null } }));
  assert.equal(threw.cls, 'page error');
  assert.match(threw.how, /the page threw: TypeError: x\.map is not a function$/);
  assert.match(describeState(report, st({})).how, /^every data request answered 200 with data synthesized/);
  // Data an in-browser mock answered is never called synthesized.
  const mocked = { ...report, data: { synthesized: [], serviceWorkers: ['https://x.example/mockServiceWorker.js'], answeredInBrowser: ['x.example/api/orders'] } };
  assert.match(describeState(mocked, st({})).how, /^data from the app's own in-browser mock \(service worker https:\/\/x\.example\/mockServiceWorker\.js\), not synthesized/);
  const two = { [ep]: 'h1', 'GET api.example/api/tags': 'h2' };
  const reordered = { 'GET api.example/api/tags': 'h2', [ep]: 'h1' };
  assert.equal(stateId(st({ world: { bodies: two, storage: null, override: null } })), stateId(st({ world: { bodies: reordered, storage: null, override: null } })), 'id ignores key order');
  assert.notEqual(stateId(st({})), stateId(st({ route: '/login' })), 'id depends on the route');
  assert.notEqual(stateId(st({})), stateId(st({ world: { bodies: { [ep]: 'h2' }, storage: null, override: null } })), 'id depends on the bodies');
}
// A finding only a judge makes is not "fixed" on a page where nobody was asked.
{
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-judged-')), store = new Store(dir), f = { ...a, rule: 'wrkr/link-purpose-unclear', occurrences: [{ page: '/' }] };
  store.commit({ runId: '1', date: '', tool: {}, target: '', pages: ['/'], findings: [f], digest: '', delta: store.delta([f], new Set(['/'])), reportDigest: '' });
  assert.deepEqual([false, true].map((asked) => { const d = store.delta([], new Set(['/']), () => asked); return [d.fixed.length, d.unverified.length]; }), [[0, 1], [1, 0]]);
  rmSync(dir, { recursive: true, force: true });
}
console.log('cli self-test: ok');
