import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalize, subcommandsFromHelp, cliInvocations, driveCli, cliDifferences } from './cli.js';

test('normalize masks timings, timestamps and paths', () => {
  const n = normalize('took 12ms at 2026-12-16T03:06:30Z in /tmp/abc/x');
  assert.ok(!/12ms/.test(n) && !/2026-12-16/.test(n) && !/\/tmp\/abc/.test(n), n);
});

test('subcommandsFromHelp: names under a Commands: block, ignoring help/options', () => {
  const help = 'Usage: tool [cmd]\n\nCommands:\n  add   add a thing\n  list  list things\n  help  show help\n\nOptions:\n  --json\n';
  assert.deepEqual(subcommandsFromHelp(help).sort(), ['add', 'list']);
});

test('cliInvocations: version, help, and each subcommand help', () => {
  const inv = cliInvocations('Commands:\n  add\n  list\n');
  assert.deepEqual(inv, [['--version'], ['--help'], ['add', '--help'], ['list', '--help']]);
});

// A fixture CLI: base is clean; head throws on `add`.
function bin(broken) {
  return `const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('1.2.3'); process.exit(0); }
if (a[0] === '--help') { console.log('Usage: tool\\n\\nCommands:\\n  add   add a thing\\n  list  list things\\n'); process.exit(0); }
if (a[0] === 'add') { ${broken ? "throw new Error('boom: cannot find module x');" : "console.log('add help'); process.exit(0);"} }
if (a[0] === 'list') { console.log('list help'); process.exit(0); }
process.exit(0);`;
}

test('cliDifferences: a subcommand that breaks on head is caught (high); clean ones are not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-cli-'));
  try {
    writeFileSync(join(dir, 'base.js'), bin(false));
    writeFileSync(join(dir, 'head.js'), bin(true));
    const invs = cliInvocations('Commands:\n  add\n  list\n');
    const baseObs = driveCli(dir, { cmd: 'node', baseArgs: [join(dir, 'base.js')] }, invs);
    const headObs = driveCli(dir, { cmd: 'node', baseArgs: [join(dir, 'head.js')] }, invs);
    const findings = cliDifferences(baseObs, headObs, { workspace: '@mono/cli', bin: 'tool', file: 'cli/add.js' });
    assert.equal(findings.length, 1, JSON.stringify(findings, null, 1));
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].surface, 'cli:@mono/cli');
    assert.match(findings[0].title, /Broken: tool add --help/);
    assert.match(findings[0].message, /exits 1 where the base exited 0|prints an error/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cliDifferences: identical base and head → no findings (no false alarm)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-cli-'));
  try {
    writeFileSync(join(dir, 'b.js'), bin(false));
    const invs = cliInvocations('Commands:\n  add\n  list\n');
    const obs = driveCli(dir, { cmd: 'node', baseArgs: [join(dir, 'b.js')] }, invs);
    assert.deepEqual(cliDifferences(obs, obs, { workspace: 'x', bin: 'tool' }), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cliDifferences: a cosmetic help-text change is NOT flagged (0 false alarms)', () => {
  // same exit codes, no new error, only stdout wording differs → not a regression
  const base = [{ argv: ['--help'], exitCode: 0, stdout: 'old help', stderr: '', timedOut: false }];
  const head = [{ argv: ['--help'], exitCode: 0, stdout: 'new shinier help', stderr: '', timedOut: false }];
  assert.deepEqual(cliDifferences(base, head, { bin: 'tool' }), []);
});
