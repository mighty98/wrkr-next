// Every rule the engine can report has its own plain-English explanation, credited to its source.
//   node --test report/rules.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WRKR_RULES, explain } from './rules.js';

const ENGINE = new URL('../engine/', import.meta.url);
const SKIP = /node_modules|^worlds-|^dynamic$|^review$|^security$|^test$|fixtures/;

function engineFiles(dir = ENGINE.pathname.replace(/^\/([A-Za-z]:)/, '$1'), out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.test(e.name)) engineFiles(p, out); } else if (/\.m?js$/.test(e.name) && !/test/.test(e.name)) out.push(p);
  }
  return out;
}

test('every wrkr/ rule the engine emits has an entry in WRKR_RULES', () => {
  const emitted = new Set();
  for (const f of engineFiles()) for (const m of readFileSync(f, 'utf8').matchAll(/rule:\s*['"`](wrkr\/[a-z0-9-]+)['"`]/g)) emitted.add(m[1]);
  assert.ok(emitted.size > 30, `found ${emitted.size} rules: the scan is looking in the wrong place`);
  const missing = [...emitted].filter((r) => !WRKR_RULES[r]);
  assert.deepEqual(missing, [], 'add a title, why and fix for each');
  for (const [rule, e] of Object.entries(WRKR_RULES)) for (const k of ['title', 'why', 'fix']) assert.ok(e[k], `${rule} has no ${k}`);
});

test('IBM rules are credited to IBM Equal Access with their own words; unknown wrkr rules never to axe', () => {
  const ibm = explain('ibm/input_label_visible', { 'ibm/input_label_visible': { help: 'An input element must have an associated visible label', description: 'The placeholder is the only visible label', helpUrl: 'https://able.ibm.com/x.html' } });
  assert.equal(ibm.source, 'IBM Equal Access');
  assert.equal(ibm.title, 'An input element must have an associated visible label');
  assert.match(ibm.why, /placeholder is the only visible label/);
  assert.equal(explain('ibm/whatever_rule').source, 'IBM Equal Access');
  assert.equal(explain('wrkr/not-a-rule-yet').source, 'the wrkr');
  assert.equal(explain('axe/image-alt', { 'image-alt': { help: 'Images must have alternative text', description: 'd', helpUrl: 'u' } }).source, 'axe-core');
});
