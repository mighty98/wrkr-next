// Language coverage: every language we claim at launch is detected, parsed
// into symbols, graphed and reviewed. The opt-in end-to-end test runs a real
// agent over a pull request with one planted bug per language and requires
// each bug to be reported on its line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { langOf, isCode, isConfig, isGenerated, isTest } from '../src/source/lang.js';
import { extract, scriptView } from '../src/source/symbols.js';
import { review } from '../src/core/review.js';
import { makeRepo } from './helpers.js';
import { PLANTED, fixtureFiles, plantedLine } from './langs-fixture.js';

const require = createRequire(import.meta.url);

test('every launch language is detected by path', () => {
  const want = {
    'src/Api/Users.cs': 'c_sharp', 'Views/Home/Index.cshtml': 'c_sharp', 'src/Lib.fs': 'fsharp', 'infra/main.tf': 'hcl', 'prod.tfvars': 'hcl',
    'Dockerfile': 'dockerfile', 'docker/Dockerfile.prod': 'dockerfile', 'api.dockerfile': 'dockerfile', 'Containerfile': 'dockerfile',
    '.github/workflows/ci.yml': 'yaml', 'k8s/api.yaml': 'yaml', 'db/001_init.sql': 'sql', 'scripts/deploy.sh': 'bash', 'test/run.bats': 'bash',
    'web/App.vue': 'vue', 'web/Page.svelte': 'svelte', 'public/index.html': 'html', 'public/site.css': 'css', 'styles/app.scss': 'css',
    'ios/Store.m': 'objc', 'ios/Bridge.mm': 'objc', 'src/main.zig': 'zig', 'src/Stats.hs': 'haskell', 'analysis/report.R': 'r', 'tools/stock.pl': 'perl', 'lib/Shop/Cart.pm': 'perl',
  };
  for (const [p, l] of Object.entries(want)) assert.equal(langOf(p), l, p);
  assert.ok(isCode('infra/main.tf') && isConfig('infra/main.tf') && !isConfig('src/Lib.fs'));
  assert.ok(isGenerated('src/Api/obj/Debug/net8.0/Api.AssemblyInfo.cs') && isGenerated('Form1.Designer.cs') && isGenerated('terraform.tfstate') && isGenerated('.terraform/modules/x.tf'));
  assert.ok(isTest('tests/UsersTests.cs') && isTest('test/StatsSpec.hs') && isTest('test/run.bats'));
  assert.equal(langOf('README.md'), null);
});

test('symbols, ranges and calls for every launch language', async () => {
  const { head } = fixtureFiles();
  // the symbol that holds the planted line, where the language has one
  const holder = {
    'src/Billing/Wallet.cs': ['Withdraw', 'method'], 'src/Pricing/Discount.fs': ['applyDiscount', 'function'], 'infra/db.tf': ['db', 'type'],
    'Dockerfile': ['node', 'type'], '.github/workflows/pr-title.yml': ['check', 'function'], 'k8s/api.yaml': ['api', 'type'],
    'db/cleanup_sessions.sql': ['cleanup_sessions', 'function'], 'web/src/CheckoutButton.vue': null, 'tools/stock.pl': ['report', 'function'],
    'analysis/summary.R': ['squares', 'function'], 'ios/Session.m': ['isAdmin', 'method'], 'src/queue.zig': ['last', 'function'], 'src/Stats.hs': ['average', 'function'],
  };
  for (const p of PLANTED) {
    const { symbols } = await extract(head[p.path], langOf(p.path));
    const h = holder[p.path];
    if (!h) continue;
    const line = plantedLine(p);
    const s = symbols.filter((x) => x.start <= line && line <= x.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
    assert.ok(s, `${p.path}: no symbol around line ${line}: ${JSON.stringify(symbols)}`);
    assert.deepEqual([s.name, s.kind], h, p.path);
  }
  // component files: script blocks parsed with lines kept
  const vue = await extract(head['web/src/CheckoutButton.vue'], 'vue');
  const pay = vue.symbols.find((s) => s.name === 'pay');
  assert.equal(pay.start, 11);
  assert.ok(pay.calls.includes('emit'));
  const sv = await extract('<script>\n  export function toggle() { notify(open) }\n</script>\n<button on:click={toggle}>x</button>\n', 'svelte');
  assert.deepEqual(sv.symbols.map((s) => [s.name, s.start, s.calls]), [['toggle', 2, ['notify']]]);
  assert.equal(scriptView('<p>a</p>\n<script type="application/json">{"x":1}</script>\n').trim(), '');
  // grammar languages: C# local functions and records, Zig structs, Objective-C classes, shell functions and commands
  const cs = await extract('namespace A { public class B { public B(int x) { } public int Get(string n) { int Local(int y) => y; return Helper.Run(n); } } record R(int A); }', 'c_sharp');
  assert.deepEqual(cs.symbols.map((s) => `${s.kind}:${s.name}`), ['type:B', 'method:B', 'method:Get', 'function:Local', 'type:R']);
  assert.ok(cs.symbols.find((s) => s.name === 'Get').calls.includes('Run'));
  const zig = await extract('const Point = struct {\n    x: i32,\n    fn norm(self: Point) i32 { return abs(self.x); }\n};\n', 'zig');
  assert.deepEqual(zig.symbols.map((s) => `${s.kind}:${s.name}<${s.parent}`), ['type:Point<null', 'function:norm<Point']);
  const objc = await extract('@implementation Store\n- (void)save:(NSString *)n { [self write:n]; }\n@end\n', 'objc');
  assert.deepEqual(objc.symbols.map((s) => `${s.kind}:${s.name}`), ['type:Store', 'method:save']);
  assert.ok(objc.symbols[1].calls.includes('write'));
  const sh = await extract('deploy() {\n  build_it "$1"\n}\n', 'bash');
  assert.deepEqual(sh.symbols.map((s) => [s.name, s.end, s.calls]), [['deploy', 3, ['build_it']]]);
  const tf = await extract('resource "aws_instance" "web" {\n  subnet_id = aws_subnet.private.id\n  ami       = var.ami\n}\n', 'hcl');
  assert.deepEqual(tf.symbols.map((s) => [s.name, s.parent, s.end, s.calls]), [['web', 'aws_instance', 4, ['private', 'ami']]]);
  const hs = await extract('area :: Shape -> Double\narea (Circle r) = pi * r * r\narea (Square s) = s * s\n\nmain = print (area (Circle 1))\n', 'haskell');
  assert.deepEqual(hs.symbols.map((s) => [s.name, s.start, s.end]), [['area', 1, 3], ['main', 5, 5]]);
});

test('static review of a pull request touching every launch language', async () => {
  const { base, head } = fixtureFiles();
  const root = makeRepo(base, head);
  const r = await review({ root, base: 'main', head: 'feature', noLlm: true });
  assert.equal(r.mode, 'static');
  const changed = new Set(r.blast_radius.changed_symbols.map((s) => `${s.file}:${s.name}`));
  for (const k of ['src/Billing/Wallet.cs:Wallet.Withdraw', 'src/Pricing/Discount.fs:applyDiscount', 'infra/db.tf:aws_security_group.db', 'db/cleanup_sessions.sql:cleanup_sessions', 'src/Stats.hs:average', 'src/queue.zig:last', 'ios/Session.m:Session.isAdmin', 'analysis/summary.R:squares', 'tools/stock.pl:report']) {
    assert.ok(changed.has(k), `${k} not in changed symbols: ${[...changed].join(', ')}`);
  }
  // configuration files are not held to code-only checks
  assert.ok(!r.bloat.some((b) => /\.(tf|ya?ml|sql|css|html)$|Dockerfile$/.test(b.file)), JSON.stringify(r.bloat));
});

// Real agent, real review: one planted bug per language must be reported on (or next to) its line.
// Uses the signed-in Claude Code on this machine (your plan, no API key). WRKR_E2E_CLAUDE=1 npm test
test('--agent claude catches the planted bug in every launch language', { skip: !process.env.WRKR_E2E_CLAUDE && 'set WRKR_E2E_CLAUDE=1 (needs a signed-in Claude Code)', timeout: 45 * 60 * 1000 }, async () => {
  const lib = require('@thewrkr/review');
  const { base, head } = fixtureFiles();
  const root = makeRepo(base, head);
  const r = await lib.review({ root, base: 'main', ai: 'agent:claude' });
  assert.deepEqual(lib.validateReport(r), []);
  assert.equal(r.ai.source, 'agent');
  const rows = PLANTED.map((p) => {
    const line = plantedLine(p);
    const hit = r.findings.find((f) => f.file === p.path && f.line != null && Math.abs(f.line - line) <= 2);
    return { lang: p.lang, file: p.path, line, planted: p.what, caught: !!hit, finding: hit ? `${hit.severity}: ${hit.title}` : null };
  });
  const plantedFiles = new Set(PLANTED.map((p) => p.path));
  const elsewhere = r.findings.filter((f) => !rows.some((x) => x.file === f.file && f.line != null && Math.abs(f.line - x.line) <= 2));
  if (process.env.WRKR_E2E_OUT) fs.writeFileSync(process.env.WRKR_E2E_OUT, JSON.stringify({ rows, other_findings: elsewhere.map((f) => ({ file: f.file, line: f.line, severity: f.severity, title: f.title, in_fixture: plantedFiles.has(f.file) })), cost: r.cost, ai: r.ai }, null, 2));
  const missed = rows.filter((x) => !x.caught);
  assert.deepEqual(missed, [], `missed ${missed.length}/${rows.length}`);
});
