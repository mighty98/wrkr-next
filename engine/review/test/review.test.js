import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDiff, renderHunk } from '../src/source/diff.js';
import { review } from '../src/core/review.js';
import { toSarif, summaryMarkdown, commentBody } from '../src/report/output.js';
import { globToRe, matchesAny } from '../src/config/config.js';
import { makeRepo } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'bin', 'wrkr-review.js');

const DIFF = `diff --git a/a.py b/a.py
index 111..222 100644
--- a/a.py
+++ b/a.py
@@ -1,3 +1,4 @@
 def f(x):
-    return x
+    y = x + 1
+    return y

diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,2 @@
+export const a = 1;
+export const b = 2;
`;

test('diff parser keeps old/new line numbers and statuses', () => {
  const files = parseDiff(DIFF);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, 'a.py');
  assert.equal(files[0].added, 2);
  assert.equal(files[0].removed, 1);
  const plus = files[0].hunks[0].lines.filter((l) => l.type === '+').map((l) => l.newLine);
  assert.deepEqual(plus, [2, 3]);
  assert.equal(files[1].status, 'added');
  assert.match(renderHunk(files[0].hunks[0]), /\s+2 \+    y = x \+ 1/);
});

test('static pass: verified missing import, dangling reference, blast radius', async () => {
  const root = makeRepo({
    'app/pricing.py': 'def apply_discount(price, percent):\n    return price * (100 - percent) / 100\n\n\ndef legacy_total(items):\n    return sum(items)\n',
    'app/cart.py': 'from app.pricing import apply_discount\n\n\ndef checkout(total):\n    return apply_discount(total, 10)\n',
    'app/report.py': 'from app.pricing import legacy_total\n\n\ndef report(items):\n    return legacy_total(items)\n',
    'tests/test_cart.py': 'from app.cart import checkout\n\n\ndef test_checkout():\n    assert checkout(100) == 90\n',
    'requirements.txt': 'requests==2.0\n',
  }, {
    'app/pricing.py': 'def apply_discount(price, percent, cap=None):\n    off = price * percent / 100\n    return price - off\n\n\ndef unused_helper(items):\n    return compute(items)\n',
    'app/cart.py': 'from app.pricing import apply_discount, apply_coupon\n\n\ndef checkout(total):\n    print("debug", total)\n    return apply_discount(total, 10)\n',
    'requirements.txt': 'requests==2.0\nleftpad-py==1.0\n',
  });
  const r = await review({ root, base: 'main', head: 'feature', noLlm: true });
  assert.equal(r.schema, 'wrkr-review/1');
  assert.equal(r.mode, 'static');
  const titles = r.findings.map((f) => f.title).join('\n');
  assert.match(titles, /apply_coupon/);
  assert.match(titles, /legacy_total/);
  assert.ok(r.findings.every((f) => f.status === 'verified'));
  const sym = r.blast_radius.changed_symbols.find((s) => s.name === 'apply_discount');
  assert.equal(sym.change, 'signature');
  assert.ok(r.blast_radius.tests.includes('tests/test_cart.py'));
  assert.ok(r.blast_radius.callers.some((c) => c.file === 'app/cart.py'));
  const sarif = toSarif(r);
  assert.equal(sarif.version, '2.1.0');
  assert.ok(sarif.runs[0].results.length >= r.findings.length);
  assert.match(summaryMarkdown(r), /Blast radius/);
  assert.match(commentBody(r.findings[0]), /wrkr:fp=/);
});

test('config globs', () => {
  assert.ok(globToRe('src/**/*.ts').test('src/a/b/c.ts'));
  assert.ok(matchesAny('docs/x.md', ['*.md']));
  assert.ok(!matchesAny('src/x.ts', ['*.md']));
});

test('CLI --no-llm --json emits the stable schema and honors --fail-on', () => {
  const root = makeRepo({ 'm.py': 'def a():\n    return 1\n' }, { 'm.py': 'from os import path\nfrom m2 import nothing_here\n\ndef a():\n    return 2\n', 'm2.py': 'X = 1\n' });
  const out = execFileSync('node', [CLI, '--base', 'main', '--no-llm', '--legacy-json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const r = JSON.parse(out);
  assert.equal(r.schema, 'wrkr-review/1');
  for (const k of ['findings', 'show', 'blast_radius', 'cost', 'summary']) assert.ok(k in r, k);
  assert.ok(r.findings.some((f) => /nothing_here/.test(f.title)));
  let code = 0;
  try { execFileSync('node', [CLI, '--base', 'main', '--no-llm', '--fail-on', 'high'], { cwd: root, stdio: 'ignore' }); } catch (e) { code = e.status; }
  assert.equal(code, 1);
});
