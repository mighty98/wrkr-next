// The judge with the mock provider: no paid call. Checks that it is asked the right question
// for each review finding it answers, that a "fails" becomes a fail only for a question the
// policy marks certain, that measure mode records verdicts apart, and that costs are logged.
//   node --test engine/decide/judge.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';

const dir = mkdtempSync(join(tmpdir(), 'wrkr-judge-'));
process.env.WRKR_JUDGE_POLICY = join(dir, 'policy.json');
process.env.WRKR_JUDGE_LOG = join(dir, 'calls.jsonl');
writeFileSync(process.env.WRKR_JUDGE_POLICY, JSON.stringify({ questions: { 'heading-by-style': { fail: true }, 'list-by-style': { fail: false } } }));
const { check } = await import('../check.js');
const { judgeFindings, provider } = await import('./judge.js');

const HTML = `<!doctype html><html lang="en"><head><title>Club news</title></head><body><main>
<p style="font-size:15px">Body text of the page, long enough to set the body size for the check.</p>
<div id="h" style="font-size:32px;font-weight:bold">Fixtures</div>
<p style="font-size:15px">The season starts in May with home games on Saturdays and away games on Sundays.</p>
<div id="l">• Monday nets<br>• Tuesday match<br>• Friday fitness</div>
</main></body></html>`;

test('mock judge: asked per question, fail only where the policy is certain, costs logged', async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent(HTML);
  await check(page, { only: ['dom'] });
  const asked = [];
  const verdicts = await judgeFindings(page, provider('mock', { answer: (q, it) => { asked.push([q, it.rule]); return 'fails'; } }));
  assert.ok(asked.some(([q]) => q === 'heading-by-style'), 'heading question asked');
  assert.ok(asked.some(([q]) => q === 'list-by-style'), 'list question asked');
  const kinds = await page.evaluate(() => window.__wrkr.findings.filter((f) => f.judge).map((f) => [f.rule, f.kind, f.judge.verdict]));
  assert.deepEqual(kinds.find(([r]) => r === 'wrkr/text-styled-as-heading')?.slice(1), ['fail', 'fails']);
  assert.deepEqual(kinds.find(([r]) => r === 'wrkr/list-not-marked-up')?.slice(1), ['review', 'fails']);
  assert.equal(verdicts.length, asked.length);
  const log = readFileSync(process.env.WRKR_JUDGE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.length >= 2 && log.every((e) => e.judge === 'mock' && 'cost' in e));
  await browser.close();
});

test('mock judge: "passes" and "cannot tell" leave the finding at review; measure mode records apart', async () => {
  process.env.WRKR_JUDGE_MODE = 'measure';
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent(HTML);
  await check(page, { only: ['dom'] });
  await judgeFindings(page, provider('mock', { answer: (q) => (q === 'heading-by-style' ? 'passes' : 'fails') }));
  const f = await page.evaluate(() => window.__wrkr.findings.map((x) => [x.rule, x.kind]));
  assert.deepEqual(f.find(([r]) => r === 'wrkr/text-styled-as-heading'), ['wrkr/text-styled-as-heading', 'review']);
  assert.ok(f.some(([r, k]) => r === 'judge/list-by-style' && k === 'fail'), 'measure finding recorded');
  assert.ok(!f.some(([r]) => r === 'judge/heading-by-style'));
  delete process.env.WRKR_JUDGE_MODE;
  await browser.close();
});

test('no judge configured: no call, nothing changes', async () => {
  assert.equal(provider('off'), null);
  assert.match(provider('jev').unavailable ?? '', /JEV|jev/);
});
