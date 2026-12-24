// The accessibility conformance target (.wrkr.yml accessibility.standard): findings of a level
// above it are reported, labelled, and never blocking. Default WCAG 2.2 AA.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inStandard } from './findings.js';
import { makeRun } from './runs.js';

test('inStandard: levels up to the target count; best practice and no level always do', () => {
  assert.equal(inStandard('AA'), true);
  assert.equal(inStandard('AAA'), false);
  assert.equal(inStandard('AAA', 'wcag22-aaa'), true);
  assert.equal(inStandard('AA', 'wcag22-a'), false);
  assert.equal(inStandard('A', 'wcag22-a'), true);
  assert.equal(inStandard('AA', 'wcag21-aa'), true);
  assert.equal(inStandard('best-practice'), true);
  assert.equal(inStandard(undefined), true);
});

test('an AAA fail is reported but blocks only when the target is AAA', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-std-'));
  const finding = (rule, level) => ({ fingerprint: `fp-${rule}`, rule, kind: 'fail', sc: [], level, locator: 'p', occurrences: [{ page: 'http://x/' }] });
  const report = { findings: [finding('axe/color-contrast-enhanced', 'AAA'), finding('axe/image-alt', 'A')] };
  const aa = makeRun({ root, check: 'accessibility', raw: { report }, failOn: 'fail' });
  assert.equal(aa.findings.length, 2, 'both reported');
  assert.equal(aa.summary.blocking, 1, 'only the A fail blocks under AA');
  assert.equal(aa.findings.find((f) => f.rule === 'axe/color-contrast-enhanced').above_standard, true);
  const aaa = makeRun({ root, check: 'accessibility', raw: { report }, failOn: 'fail', standard: 'wcag22-aaa' });
  assert.equal(aaa.summary.blocking, 2);
  fs.rmSync(root, { recursive: true, force: true });
});
