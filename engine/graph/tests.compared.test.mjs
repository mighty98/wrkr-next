// The patterns of tests.mjs against the tools themselves, for the tools that are here: Node, and Playwright, which this
// project depends on. The table is a fact only as far as this goes; what is not compared says so in tests.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { NODE, RUNNERS, toRegExp } from './tests.mjs';

const ENDS = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts', 'jsx', 'tsx', 'json', 'py'];
const NAMES = ['a.test', 'a.spec', 'a-test', 'a_test', 'a_spec', 'test-a', 'test', 'spec', 'tests', 'atest', 'a', 'a.test.more', 'a.e2e'];
const FILES = ['', 'src/', 'test/', 'test/deep/', 'tests/', '__tests__/', 'spec/'].flatMap((d) => NAMES.flatMap((n) => ENDS.map((e) => `${d}${n}.${e}`)));
// each file Node picks up is a process of its own: every name once, every ending once by its name and once by its folder
const FEW = [...NAMES.map((n) => `${n}.js`), ...NAMES.map((n) => `src/${n}.txt`), ...ENDS.flatMap((e) => [`src/b.test.${e}`, `test/deep/b.${e}`]), 'tests/b.js', '__tests__/b.js', 'spec/b.js', 'src/test.js'];
const ours = (patterns, files = FILES) => files.filter((f) => patterns.some((p) => toRegExp(p).test(f)));

test('Node runs the files the table says', (t) => {
  // before it could run TypeScript, Node looked for JavaScript only
  if (!process.features.typescript) return t.skip('this Node does not run TypeScript');
  const dir = mkdtempSync(join(tmpdir(), 'picks-'));
  try {
    for (const f of FEW) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), ''); }
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const said = execFileSync(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=2'], { cwd: dir, encoding: 'utf8', env, maxBuffer: 1e8 });
    assert.deepEqual([...said.matchAll(/^# Subtest: (.*)$/gm)].map((m) => m[1].replace(/\\+/g, '/')).sort(), ours(NODE, FEW).sort());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Playwright looks for the files the table says', () => {
  const lib = join(dirname(createRequire(import.meta.url).resolve('playwright/package.json')), 'lib', 'common');
  const own = readdirSync(lib).filter((f) => f.endsWith('.js')).map((f) => /testMatch: takeFirst\([^"`]*"([^"]+)"\)/.exec(readFileSync(join(lib, f), 'utf8'))?.[1]).find(Boolean);
  assert.ok(own, 'the default testMatch is not where it was in playwright');
  assert.deepEqual(ours(RUNNERS['@playwright/test'].picks), ours([own]));
});
