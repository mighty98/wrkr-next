// The whole product on one small shop, as a person runs it: one command, no setting, no AI. A change with four bugs gives
// these four and nothing else; the same shop in other words gives nothing. (WRKR_SKIP_BROWSER=1 skips it.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeMugShop } from './fixtures/mug-shop.mjs';

const CLI = fileURLToPath(new URL('../wrkr.js', import.meta.url)), skip = !!process.env.WRKR_SKIP_BROWSER;
function check(change) {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-mug-')), env = { ...process.env, CI: '', WRKR_DEBUG: '1' };
  for (const k of Object.keys(env)) if (/^WRKR_(VERIFY|PREVIEW|BASE)/.test(k)) delete env[k];
  try {
    const r = spawnSync(process.execPath, [CLI, 'check', '--checks', 'review,security,accessibility,verify', '--ai', 'none', '--json'], { cwd: makeMugShop(join(top, 'shop'), change), encoding: 'utf8', env, maxBuffer: 1 << 26 });
    const out = JSON.parse(r.stdout);
    // (a review without an AI says itself that it is only a part of one)
    for (const x of out.runs.filter((y) => y.check !== 'review')) assert.equal(x.summary.status === 'skipped' || x.summary.status === 'error', false, `${x.check}: ${x.summary.note}`);
    // (What was said on the way stands with a test that fails.)
    const all = out.runs.flatMap((x) => x.findings);
    return Object.assign(all.filter((f) => !f.merged_into), { log: [...all.map((f) => `${f.check} ${f.file}:${f.line} ${f.title}${f.merged_into ? ' (merged)' : ''} | ${f.message}`), r.stderr].join('\n') });
  } finally { rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
}

test('mug shop: four bugs, each found once and at its place', { skip, timeout: 600_000 }, () => {
  const found = check('broken'), one = (c) => found.find((f) => f.check === c);
  assert.deepEqual(found.map((f) => f.check).sort(), ['accessibility', 'review', 'security', 'verify'], found.log);
  assert.match(one('security').title, /SQL injection/); assert.equal(one('security').file, 'src/voucher.js');
  assert.match(one('accessibility').title, /hidden/i);
  assert.deepEqual([one('verify').file, one('verify').line], ['src/shop.js', 2]);
  assert.match(one('verify').title, /Bad card.*Pay.*Good card.*Pay/, `${one('verify').title}\n${found.log}`);
  assert.deepEqual([one('review').file, one('review').line, one('review').title], ['src/books.js', 4, 'POST /api/paid no longer reads `sum`']);
  assert.match(one('review').message, /src\/paid\.js:2 still sends `sum`\. The server now reads `total`/);
});

test('mug shop: the same thing in other words gives nothing', { skip, timeout: 600_000 }, () => {
  const found = check('same');
  assert.deepEqual(found.map((f) => f.title), [], found.log);
});
