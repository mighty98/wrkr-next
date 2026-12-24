'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../src/model');

const finding = (o) => ({ id: 'review:x', check: 'review', severity: 'medium', title: 't', message: '', how_checked: 'checked', file: 'a.js', line: 1, ...o });
const doc = (runs) => JSON.stringify({ schema: 'wrkr.check/v1', runs, exit: 1 });
const run = (check, findings, o = {}) => ({ check, summary: { status: 'fail', blocking: findings.length, headline: 'h' }, findings, ai: { label: 'your coding agent (claude)' }, cost: { usd: 0.25 }, ...o });

test('numbers findings the way `wrkr check` lists them: worst first, stable within a severity', () => {
  const p = m.parseCheck(doc([
    run('review', [finding({ id: 'review:m1', severity: 'medium' }), finding({ id: 'review:h1', severity: 'high' })]),
    run('security', [finding({ id: 'security:c1', check: 'security', severity: 'critical' }), finding({ id: 'security:m2', check: 'security', severity: 'medium' })]),
  ]));
  assert.deepEqual(p.findings.map((f) => [f.n, f.id]), [[1, 'security:c1'], [2, 'review:h1'], [3, 'review:m1'], [4, 'security:m2']]);
});

test('leaves out dismissed and merged findings, as `wrkr check` does', () => {
  const p = m.parseCheck(doc([run('review', [finding({ id: 'a' }), finding({ id: 'b', dismissed: true }), finding({ id: 'c', merged_into: 'a' }), finding({ id: 'd', state: 'fixed' })])]));
  assert.deepEqual(p.findings.map((f) => f.id), ['a']);
});

test('keeps file, line, evidence and the AI label', () => {
  const p = m.parseCheck(doc([run('review', [finding({ file: 'src\\x.js', line: 9, message: 'why', snippet: 'code' })])]));
  const f = p.findings[0];
  assert.equal(f.file, 'src/x.js'); assert.equal(f.line, 9); assert.equal(f.message, 'why'); assert.equal(f.snippet, 'code');
  assert.equal(p.ai, 'your coding agent (claude)');
});

test('a finding without a line or file has no place in the editor but stays in the panel', () => {
  const p = m.parseCheck(doc([run('accessibility', [finding({ id: 'accessibility:1', check: 'accessibility', file: undefined, line: undefined, url: 'http://localhost:3000' })])]));
  assert.equal(p.findings[0].file, null);
  assert.equal(m.byFile(p.findings).size, 0);
});

test('rejects output that is not wrkr.check/v1, with a plain message', () => {
  assert.throws(() => m.parseCheck('not json'), /not JSON/);
  assert.throws(() => m.parseCheck(JSON.stringify({ schema: 'other', runs: [] })), /wrkr\.check\/v1/);
  assert.throws(() => m.parseCheck(JSON.stringify({ schema: 'wrkr.check/v1' })), /wrkr\.check\/v1/);
});

test('severity maps to editor levels', () => {
  assert.deepEqual(['critical', 'high', 'medium', 'low', 'info'].map(m.diagnosticLevel), ['error', 'error', 'warning', 'information', 'hint']);
});

test('filters and counts', () => {
  const p = m.parseCheck(doc([run('review', [finding({ id: 'r1', severity: 'high' }), finding({ id: 'r2', severity: 'low' })]), run('security', [finding({ id: 's1', check: 'security', severity: 'critical' })])]));
  assert.deepEqual(m.counts(p.findings), { total: 3, byCheck: { review: 2, security: 1 }, severity: { high: 2, medium: 0, low: 1 } });
  assert.deepEqual(m.applyFilter(p.findings, { check: 'review', severity: 'high' }).map((f) => f.id), ['r1']);
  assert.deepEqual(m.applyFilter(p.findings, { severity: 'high' }).map((f) => f.id), ['s1', 'r1']);
});

test('checkArgs: only what is set; auto passes no --ai so the repository policy decides', () => {
  assert.deepEqual(m.checkArgs({ checks: ['review', 'security'] }), ['check', '--json', '--checks', 'review,security']);
  assert.deepEqual(m.checkArgs({ checks: ['review'], base: 'origin/main', ai: 'agent:claude' }), ['check', '--json', '--checks', 'review', '--base', 'origin/main', '--ai', 'agent:claude']);
  assert.deepEqual(m.checkArgs({ checks: ['agent_readiness'], url: 'http://localhost:3000' }), ['check', '--json', '--checks', 'agent-readiness', '--url', 'http://localhost:3000']);
  assert.ok(!m.checkArgs({ checks: ['review'], start: 'npm run dev' }).includes('--start'), 'start only goes with verify');
  assert.deepEqual(m.checkArgs({ checks: ['verify'], start: 'npm run dev' }).slice(-2), ['--start', 'npm run dev']);
});
