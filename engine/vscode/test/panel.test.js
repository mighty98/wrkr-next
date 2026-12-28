'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { render, esc } = require('../media/panel-render');

const f = (o) => ({ id: 'review:a', n: 1, check: 'review', severity: 'high', title: 'T', message: '', howChecked: '', file: 'src/a.js', line: 3, ...o });

test('three panes: filters, list, details', () => {
  const h = render({ findings: [f({})], ranAt: 1, selectedId: 'review:a' });
  assert.match(h, /<nav[^>]*>[\s\S]*<main>[\s\S]*<aside/);
  assert.match(h, /All checks <span class="n">1<\/span>/);
  assert.match(h, /Code review <span class="n">1<\/span>/);
  assert.match(h, /data-act="fix"/); assert.match(h, /data-act="explain"/); assert.match(h, /data-act="dismiss"/);
  assert.match(h, />Not a problem</);
});

test('what an AI or the code under review wrote is escaped everywhere', () => {
  const evil = '<img src=x onerror=alert(1)>"\'&';
  const h = render({ findings: [f({ title: evil, message: evil, file: 'a"><b>.js', snippet: evil, howChecked: evil })], ranAt: 1, selectedId: 'review:a', explanation: { id: 'review:a', text: evil }, ai: evil, repo: evil, error: evil });
  assert.ok(!/<img/i.test(h) && !/<b>/.test(h), 'no raw tag from data');
  assert.ok(h.includes(esc(evil)));
});

test('filters hide rows; the empty states say what is true', () => {
  const rows = [f({}), f({ id: 'security:b', check: 'security', severity: 'medium', n: 2 })];
  const h = render({ findings: rows, ranAt: 1, filter: { check: 'security', severity: 'any' } });
  assert.ok(h.includes('data-select="security:b"') && !h.includes('data-select="review:a"'));
  assert.match(render({ findings: [] }), /No check has run yet/);
  const none = render({ findings: [], ranAt: 1, runs: [{ check: 'review', found: 0, headline: 'nothing new found; 2 findings your team already answered' }, { check: 'security', found: 1, headline: '1 finding' }] });
  assert.match(none, /Code review: nothing new found; 2 findings your team already answered\./);
  assert.match(none, /Security: nothing open any more\./);
  assert.match(render({ findings: rows, ranAt: 1, filter: { check: 'verify' } }), /Nothing matches this filter/);
});

test('while a check runs the buttons are off; an error is announced', () => {
  const h = render({ findings: [], running: true, error: 'boom' });
  assert.match(h, /Checking…/); assert.match(h, /disabled/); assert.match(h, /role="alert">boom/);
});

test('the panel shows the cost and the AI that was used', () => {
  const h = render({ findings: [], ranAt: 1, ai: 'your coding agent (claude)', runs: [{ usd: 0.25 }, { usd: 0.1 }] });
  assert.match(h, /your coding agent \(claude\)/); assert.match(h, /\$0\.35/);
});
