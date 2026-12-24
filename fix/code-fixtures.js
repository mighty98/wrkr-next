// Fixture repositories for `wrkr fix` on code review and security findings (fix/code.test.mjs and
// the acceptance run fix/code-accept.mjs). Each is a base commit and a change with a planted
// problem, written as strings so no vulnerable file sits in this repository.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const pkg = (name, extra = {}) => `${JSON.stringify({ name, version: '1.0.0', private: true, type: 'module', ...extra }, null, 2)}\n`;

export const FIXTURES = {
  'off-by-one': {
    check: 'review',
    base: {
      'package.json': pkg('stats-fixture', { scripts: { build: 'node --check src/stats.js', test: 'node --test' } }),
      'src/stats.js': `export function sum(values) {\n  let total = 0;\n  for (const v of values) total += v;\n  return total;\n}\n`,
      'test/stats.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../src/stats.js';\n\ntest('sum', () => {\n  assert.equal(sum([1, 2, 3]), 6);\n});\n`,
    },
    change: {
      'src/stats.js': `export function sum(values) {\n  let total = 0;\n  for (const v of values) total += v;\n  return total;\n}\n\n/** The last n values, oldest first (all of them when there are fewer than n). */\nexport function lastN(values, n) {\n  const out = [];\n  for (let i = Math.max(0, values.length - n); i < values.length - 1; i++) out.push(values[i]);\n  return out;\n}\n\n/** The average of the last n values (0 for none). */\nexport function recentAverage(values, n) {\n  const xs = lastN(values, n);\n  return xs.length ? sum(xs) / xs.length : 0;\n}\n`,
    },
    // What a review reports for it (the unit test's stand-in for a real review run).
    finding: { id: 'review:off-by-one-lastn', rule: 'logic', severity: 'high', file: 'src/stats.js', line: 10, title: 'lastN drops the newest value (off by one)', message: 'The loop stops at values.length - 1, so the last element is never included: lastN([1,2,3], 2) returns [2] instead of [2, 3], and recentAverage is wrong.', fix: { description: 'Loop while i < values.length.' } },
  },
  'sql-injection': {
    check: 'security',
    base: {
      'package.json': pkg('users-fixture', { scripts: { build: 'node --check src/users.js' } }),
      'src/users.js': `export async function listUsers(req, res, db) {\n  const rows = await db.query('SELECT id, name FROM users ORDER BY id');\n  res.json(rows);\n}\n`,
    },
    change: {
      'src/users.js': `export async function listUsers(req, res, db) {\n  const rows = await db.query('SELECT id, name FROM users ORDER BY id');\n  res.json(rows);\n}\n\nexport async function findUser(req, res, db) {\n  const rows = await db.query("SELECT id, name FROM users WHERE name = '" + req.query.name + "'");\n  res.json(rows);\n}\n`,
    },
    finding: { id: 'security:sqli-finduser', rule: 'sql-injection', kind: 'code', severity: 'critical', file: 'src/users.js', line: 7, title: 'SQL injection in findUser', message: 'req.query.name is concatenated into the SQL text.', fix: { description: 'Use a parameterized query: db.query(sql, [values]).' } },
  },
  'vulnerable-dependency': {
    check: 'security',
    base: {
      'package.json': pkg('merge-fixture', { scripts: { build: 'node --check src/settings.js' } }),
      'src/settings.js': `const DEFAULTS = { theme: 'light', size: 12 };\n\nexport function withDefaults(options) {\n  return { ...DEFAULTS, ...options };\n}\n`,
    },
    change: {
      'package.json': pkg('merge-fixture', { scripts: { build: 'node --check src/settings.js' }, dependencies: { lodash: '4.17.15' } }),
      'src/settings.js': `import merge from 'lodash/merge.js';\n\nconst DEFAULTS = { theme: 'light', size: 12, colors: { text: '#222' } };\n\nexport function withDefaults(options) {\n  return merge({}, DEFAULTS, options);\n}\n`,
    },
    finding: { id: 'security:lodash-ghsa', rule: 'vulnerable-dependency', kind: 'dependency', severity: 'high', file: 'package.json', line: 1, title: 'lodash@4.17.15: GHSA-p6mc-m468-83gw', dependency: { package: 'lodash', version: '4.17.15', manifest: 'package.json', ecosystem: 'npm', advisory: 'GHSA-p6mc-m468-83gw', fixed_in: '4.17.19' }, fix: { description: 'Upgrade lodash to 4.17.19 or later.' } },
  },
};

function writeAll(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
}

/** Write a fixture to dir. git: a repository with the base on main and the change committed on a branch. */
export function writeFixture(name, dir, { git = false } = {}) {
  const fx = FIXTURES[name];
  fs.mkdirSync(dir, { recursive: true });
  writeAll(dir, fx.base);
  if (git) {
    const g = (...a) => { const r = spawnSync('git', ['-c', 'user.email=fixture@thewrkr.invalid', '-c', 'user.name=fixture', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout; };
    g('init', '-q', '-b', 'main');
    g('add', '-A'); g('commit', '-qm', 'base');
    g('checkout', '-qb', 'change');
    writeAll(dir, fx.change);
    g('add', '-A'); g('commit', '-qm', `change (${name})`);
  } else writeAll(dir, fx.change);
  return fx;
}
