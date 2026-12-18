import { test } from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDiff, renderHunk } from '../src/source/diff.js';
import { review } from '../src/core/review.js';
import { toSarif, summaryMarkdown, commentBody } from '../src/report/output.js';
import { globToRe, matchesAny } from '../src/config/config.js';
import { extract } from '../src/source/symbols.js';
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

test('tree-sitter extraction finds functions, methods and calls across languages', async () => {
  const py = await extract('class A:\n    def m(self, x):\n        return helper(x)\n\ndef helper(v):\n    return v\n', 'python');
  assert.deepEqual(py.symbols.map((s) => s.name), ['A', 'm', 'helper']);
  assert.deepEqual(py.symbols[1].calls, ['helper']);
  const ts = await extract('export const run = async (x: number) => { return go(x); }\nclass K { method() { this.go(); } }\n', 'typescript');
  assert.ok(ts.symbols.some((s) => s.name === 'run' && s.calls.includes('go')));
  assert.ok(ts.symbols.some((s) => s.name === 'method'));
  const go = await extract('package main\nfunc Add(a int, b int) int { return sum(a, b) }\n', 'go');
  assert.equal(go.symbols[0].name, 'Add');
  const java = await extract('class S { int f(int a) { return g(a); } }', 'java');
  assert.ok(java.symbols.some((s) => s.name === 'f' && s.calls.includes('g')));
});

test('static pass: verified missing import, dangling reference, blast radius, bloat', async () => {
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
  const kinds = r.bloat.map((b) => b.kind);
  assert.ok(kinds.includes('dead-code'), kinds.join(','));
  assert.ok(kinds.includes('slop'));
  assert.ok(kinds.includes('unused-dependency'));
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

test('duplicate blocks and pass-through wrappers are flagged as bloat', async () => {
  const block = (n) => `def ${n}(rows):\n    total = 0\n    for row in rows:\n        if row.get("active") and row.get("amount"):\n            total = total + row["amount"] * row.get("rate", 1)\n        elif row.get("pending_amount_value"):\n            total = total + row["pending_amount_value"]\n    result_value = round(total, 2)\n    return result_value\n`;
  const root = makeRepo({ 'svc/a.py': block('sum_a') + '\n\ndef use():\n    return sum_a([])\n' }, {
    'svc/a.py': block('sum_a') + '\n\ndef use():\n    return sum_b([]) + wrap([])\n',
    'svc/b.py': block('sum_b') + '\n\ndef wrap(rows):\n    return sum_a(rows)\n',
  });
  const r = await review({ root, base: 'main', head: 'feature', noLlm: true });
  const kinds = r.bloat.map((b) => b.kind);
  assert.ok(kinds.includes('duplicate'), JSON.stringify(r.bloat));
  assert.ok(kinds.includes('needless-abstraction'), JSON.stringify(r.bloat));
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
  for (const k of ['findings', 'bloat', 'blast_radius', 'cost', 'summary']) assert.ok(k in r, k);
  assert.ok(r.findings.some((f) => /nothing_here/.test(f.title)));
  let code = 0;
  try { execFileSync('node', [CLI, '--base', 'main', '--no-llm', '--fail-on', 'high'], { cwd: root, stdio: 'ignore' }); } catch (e) { code = e.status; }
  assert.equal(code, 1);
});

test('fix patches apply with git apply (engine contract)', async () => {
  const { patchOf } = await import('../src/core/review.js');
  const { Repo } = await import('../src/source/repo.js');
  const src = ['a = 1', 'b = 2', 'def f(x):', '    if x > 0:', '        return x', '    return 0', 'c = 3', ''].join('\n');
  const dir = makeRepo({ 'm.py': 'z = 0\n' }, { 'm.py': src });
  const repo = new Repo({ root: dir, base: 'main', head: 'HEAD' });
  const p = patchOf('m.py', { start_line: 4, end_line: 4, replacement: '    if x >= 0:' }, repo);
  fs.writeFileSync(path.join(dir, 'fix.patch'), p);
  execFileSync('git', ['apply', 'fix.patch'], { cwd: dir });
  assert.match(fs.readFileSync(path.join(dir, 'm.py'), 'utf8'), /if x >= 0:\n        return x/);
});
