// The meaningful-names check, on the cases real agents failed (TASKS-RESULTS.md, 2026-12-08).
// Pure: facts as facts.js gives them, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreState, STATE_CHECKS } from './operability.js';

const c = (i, role, name, extra = {}) => ({ i, role, name, native: true, context: `row ${i}`, excerpt: `<x>${name}</x>`, ...extra });
const check = (controls) => scoreState({ controls, title: 't', structure: { main: 1, headings: 1, h1: 1 } }).checks.find((x) => x.id === 'meaningful');

test('state weights still add up to 100', () => {
  assert.equal(Object.values(STATE_CHECKS).reduce((n, d) => n + d.weight, 0), 100);
});

test('a name with no words says nothing (Angular favorite "12")', () => {
  const m = check([c(0, 'button', '12'), c(1, 'button', 'Sign in')]);
  assert.equal(m.status, 'partial');
  assert.match(m.evidence.join('\n'), /"12" \(no words\)/);
});

test('one generic word shared by links to different places says nothing (Vue "article", "profile")', () => {
  const m = check([c(0, 'link', 'article', { href: '/a/1' }), c(1, 'link', 'article', { href: '/a/2' }), c(2, 'link', 'profile', { href: '/p/x' }), c(3, 'link', 'profile', { href: '/p/y' }), c(4, 'link', 'Home', { href: '/' })]);
  assert.equal(m.score, 1 / 5);
});

test('a generic word used once, or names that say what they do, pass', () => {
  assert.equal(check([c(0, 'button', 'Edit'), c(1, 'link', 'Read: How to train your dragon', { href: '/a/1' })]).status, 'pass');
  assert.equal(check([c(0, 'link', 'Profile: jake', { href: '/p/jake' }), c(1, 'link', 'Profile: anna', { href: '/p/anna' })]).status, 'pass');
});
