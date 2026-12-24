// One root cause, one finding (cli/root-cause.js), and the PR surface showing it once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeRootCauses } from './root-cause.js';
import { inlineCandidates, inlineBody, surfaceSummary } from './pr-surface.js';

const run = (check, findings) => ({ check, summary: { status: 'done', findings: findings.length, blocking: 0, fail_on: 'high' }, findings: findings.map((f) => ({ check, severity: 'high', ...f })) });

function shopRuns() {
  return [
    run('review', [
      { id: 'review:1', file: 'public/format.js', line: 2, title: 'formatPrice rounds away the cents', message: 'Math.round drops cents.' },
      { id: 'review:2', file: 'src/a.js', line: 9, title: 'Null check missing' },
      { id: 'review:3', file: 'src/a.js', line: 9, title: 'Off-by-one in the loop', severity: 'medium' },
    ]),
    run('security', [{ id: 'security:1', file: 'src/db.js', line: 4, title: 'SQL built from input' }]),
    run('verify', [
      ...['Add Mug to cart', 'Add Sticker to cart', 'Product prices keep their cents', 'Prices are not whole dollars', 'Adding products still works'].map((t, i) => ({ id: `verify:${i}`, file: 'public/format.js', line: 2, title: `Broken: ${t}`, url: 'http://localhost:3000/' })),
      { id: 'verify:9', file: 'public/login.js', line: 7, title: 'Broken: Sign in' },
    ]),
    run('accessibility', [{ id: 'a11y:1', url: 'http://localhost:3000/', title: 'Button has no name' }]),
  ];
}

test('5 flows broken by one line and the review finding there are one finding', () => {
  const rs = shopRuns();
  const n = mergeRootCauses(rs);
  assert.equal(n, 5);
  const shown = rs.flatMap((r) => r.findings).filter((f) => !f.merged_into);
  const at = shown.filter((f) => f.file === 'public/format.js');
  assert.equal(at.length, 1);
  const p = at[0];
  assert.equal(p.id, 'review:1', 'the review finding explains it best');
  assert.match(p.title, /formatPrice rounds away the cents \(breaks 5 flows\)/);
  assert.deepEqual(p.found_by, ['review', 'verify']);
  assert.equal(p.related.length, 5);
  assert.deepEqual(p.broken_flows.slice(0, 2), ['Add Mug to cart', 'Add Sticker to cart']);
  assert.match(p.message, /Broken in test & verify: Add Mug to cart; .*Adding products still works\./);
  // Untouched: another line's flow, two different review findings on one line, security elsewhere, url-only.
  assert.ok(shown.some((f) => f.id === 'verify:9'));
  assert.ok(shown.some((f) => f.id === 'review:2') && shown.some((f) => f.id === 'review:3'));
  assert.ok(shown.some((f) => f.id === 'security:1') && shown.some((f) => f.id === 'a11y:1'));
  assert.equal(rs.find((r) => r.check === 'verify').findings.length, 6, 'per-check counts stay true');
});

test('verify alone: the flows at one line become one verify finding', () => {
  const rs = shopRuns().filter((r) => r.check === 'verify');
  mergeRootCauses(rs);
  const shown = rs[0].findings.filter((f) => !f.merged_into);
  assert.equal(shown.length, 2);
  assert.match(shown.find((f) => f.file === 'public/format.js').title, /^Broken: Add Mug to cart \(breaks 5 flows\)$/);
});

test('one line found by review and security: one finding, also found by', () => {
  const rs = [run('review', [{ id: 'r', file: 'x.js', line: 3, title: 'Unvalidated redirect', severity: 'medium' }]), run('security', [{ id: 's', file: 'x.js', line: 3, title: 'Open redirect' }])];
  mergeRootCauses(rs);
  const shown = rs.flatMap((r) => r.findings).filter((f) => !f.merged_into);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].id, 's', 'the higher severity wins');
  assert.match(shown[0].title, /Open redirect \(also found by Code review\)/);
});

test('the PR surface shows the root cause once, with the same-cause evidence', () => {
  const rs = shopRuns();
  mergeRootCauses(rs);
  const inl = inlineCandidates(rs, { max: 20 });
  assert.equal(inl.filter((f) => f.file === 'public/format.js').length, 1);
  const body = inlineBody(inl.find((f) => f.file === 'public/format.js'));
  assert.match(body, /Same cause:\n- Test & verify: Broken: Add Mug to cart/);
  const md = surfaceSummary(rs, { inlined: new Set() });
  assert.equal((md.match(/public\/format\.js:2/g) ?? []).length, 1);
});

test('one hint about three buttons of a page is one finding with three places', () => {
  const hint = { rule: 'focus-visible', severity: 'low', title: 'The focus should be visible', url: '/' };
  const rs = [run('accessibility', [{ ...hint, id: 'accessibility:1' }, { ...hint, id: 'accessibility:2' }, { ...hint, id: 'accessibility:3' }, { ...hint, id: 'accessibility:4', url: '/cart' }])];
  assert.equal(mergeRootCauses(rs), 2);
  const shown = rs[0].findings.filter((f) => !f.merged_into);
  assert.deepEqual(shown.map((f) => [f.title, f.places?.length]), [['The focus should be visible (3 places)', 3], ['The focus should be visible', undefined]]);
});

test('clicks and a call that break at the same line are one finding, told by the clicks', () => {
  const rs = [run('verify', [
    { id: 'verify:call', rule: 'verify/changed-call', severity: 'medium', file: 'src/shop.js', line: 2, title: 'Changed, needs a look: pay()' },
    { id: 'verify:flow', rule: 'verify/changed-flow', severity: 'medium', file: 'src/shop.js', line: 2, title: 'Changed, needs a look: click "Pay"' },
  ])];
  mergeRootCauses(rs);
  assert.equal(rs[0].findings.find((f) => !f.merged_into).id, 'verify:flow');
});
