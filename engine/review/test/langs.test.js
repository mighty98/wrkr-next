// Language coverage: every language we claim at launch is detected, shown to
// the readers and reviewed. The opt-in end-to-end test runs a real
// agent over a pull request with one planted bug per language and requires
// each bug to be reported on its line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { langOf, isCode, isConfig, isGenerated, isTest } from '../src/source/lang.js';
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

test('static review of a pull request touching every launch language', async () => {
  const { base, head } = fixtureFiles(), root = makeRepo(base, head);
  const r = await review({ root, base: 'main', head: 'feature', noLlm: true, includePacks: true });
  assert.equal(r.mode, 'static');
  const changed = new Set(r.blast_radius.changed_symbols.map((s) => `${s.file}:${s.name}`));
  assert.ok(changed.has('src/Billing/Wallet.cs:Wallet.Withdraw'), [...changed].join(', '));
  // every language is read, those the code graph has no reader for with the lines around the change
  for (const p of PLANTED) {
    const text = r._packs.filter((x) => x.files[0] === p.path).map((x) => x.context).join('\n');
    assert.ok(text.includes(p.line), `${p.path} is not shown`);
    assert.ok(text.split('\n').filter((l) => /^ *\d+ /.test(l)).length >= 3, `${p.path} is shown without what is around it`);
  }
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
