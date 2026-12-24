// Acceptance checks of row 5.2 (docs/flows.md): the 4.2 example validates; the flat-parser
// bug stays fixed; old files migrate without losing a setting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, migrate, validate, loadConfig, withDefaults, failOn, SCHEMA } from '../index.js';

const EXAMPLE = `version: 1
ai:
  source: auto           # auto | agent | key | endpoint | none
  agent: claude          # claude | codex | gemini | opencode | copilot
  endpoint: https://llm.internal/v1
pr:
  comments: inline       # inline | summary | off
  max_inline: 10
  block_on: [review, security]   # which checks can fail "the wrkr"
paths:
  ignore: ["dist/**", "**/*.snap"]
review:
  enabled: true
  fail_on: high          # info | low | medium | high | critical | never
  show: brief            # brief | all
  instructions: "We use Result types, not exceptions."
security:
  enabled: true
  fail_on: high
  scanners: [dependencies, secrets, code]
  triage: true
  ignore: [{ id: GHSA-xxxx, reason: "not reachable", until: 2027-03-01 }]
accessibility:
  enabled: true
  urls: ["/", "/login", "/checkout"]   # relative to the preview URL
  standard: wcag22-aa
  fail_on: serious
agent_readiness:
  enabled: true
  url: https://staging.acme.dev
  min_score: 70
verify:
  enabled: true
`;

test('a full example validates with no warnings', () => {
  const r = parseConfig(EXAMPLE);
  assert.equal(r.dialect, 'v1');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.effective.security.ignore[0].until, '2027-03-01'); // a date stays a string
  assert.equal(r.effective.ai.endpoint, 'https://llm.internal/v1');
  assert.deepEqual(r.effective.pr.block_on, ['review', 'security']);
});

test('regression: security.fail_on never sets accessibility.fail_on (the flat-parser bug)', () => {
  for (const text of ['security:\n  fail_on: high\n', 'version: 1\nsecurity:\n  fail_on: high\n', 'url: http://localhost:3000\nsecurity:\n  fail_on: high\n']) {
    const r = parseConfig(text);
    assert.equal(r.effective.security.fail_on, 'high', text);
    assert.equal(r.effective.accessibility.fail_on, 'serious', text); // the default, untouched
    assert.equal(failOn(r.effective, 'accessibility'), 'serious');
  }
});

test('unknown keys warn with their line number', () => {
  const r = parseConfig('version: 1\nreview:\n  enabled: true\n  colour: blue\nbogus: 1\n');
  const w = r.warnings.map((x) => `${x.line}:${x.message}`);
  assert.ok(w.includes('4:unknown key review.colour (ignored)'), w.join('\n'));
  assert.ok(w.includes('5:unknown key bogus (ignored)'), w.join('\n'));
  assert.equal(r.effective.review.enabled, true);
});

test('a bad value is an error with its line, and is left out (the default stays)', () => {
  const r = parseConfig('version: 1\nreview:\n  fail_on: sometimes\n');
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].line, 3);
  assert.match(r.errors[0].message, /review\.fail_on must be one of/);
  assert.equal(r.effective.review.fail_on, 'high');
});

test('invalid YAML is reported, not thrown', () => {
  const r = parseConfig('version: 1\nreview: [\n');
  assert.ok(r.errors.length >= 1);
  assert.equal(r.effective.review.enabled, true);
});

const LEGACY_FLAT = `# The wrkr's settings for this project (all optional).
url: http://localhost:5173
app: dist
pages: 5
fail_on: review
`;
const LEGACY_REVIEW = `review:
  minSeverity: medium
  minConfidence: 0.6
  skeptic: false
  ignore: ["vendor/**"]
  rules: ["All SQL goes through db/query.ts"]
  failOn: none
  verify: { command: "pytest -x {file}" }
  contextTokens: 30000
`;
const LEGACY_SECURITY = `security:
  ignore: [vendor/, "**/generated/**"]
  disable_rules: [weak-hash]
  min_severity: low
  fail_on: high
  include_tests: false
  dependencies: false
  secrets: true
`;

test('old formats are read with a deprecation warning', () => {
  for (const [text, d] of [[LEGACY_FLAT, 'flat'], [LEGACY_REVIEW, 'review'], [LEGACY_SECURITY, 'security']]) {
    const r = parseConfig(text);
    assert.equal(r.dialect, d);
    assert.ok(r.warnings.some((w) => /old format .*wrkr config migrate/.test(w.message)), d);
    assert.deepEqual(r.errors, [], d);
  }
});

test('legacy files migrate to version 1', () => {
  const all = `${LEGACY_FLAT}${LEGACY_REVIEW}${LEGACY_SECURITY}`;
  const m = migrate(all);
  assert.equal(m.changed, true);
  assert.deepEqual(m.unmapped.sort(), ['review.contextTokens', 'review.minConfidence', 'review.skeptic', 'review.verify'], 'what is gone is named');
  const after = parseConfig(m.text);
  assert.equal(after.dialect, 'v1');
  assert.deepEqual(after.errors, []);
  assert.deepEqual(after.warnings, []);
  const e = after.effective;
  // flat
  assert.deepEqual(e.accessibility.urls, ['http://localhost:5173']);
  assert.equal(e.agent_readiness.url, 'http://localhost:5173');
  assert.equal(e.accessibility.app, 'dist');
  assert.equal(e.accessibility.pages, 5);
  assert.equal(e.accessibility.fail_on, 'review');
  // review
  assert.equal(e.review.min_severity, 'medium');
  assert.deepEqual(e.review.ignore_paths, ['vendor/**']);
  assert.deepEqual(e.review.rules, ['All SQL goes through db/query.ts']);
  assert.equal(e.review.fail_on, 'never');
  // settings of a review that no longer exists do not come along
  for (const k of ['min_confidence', 'skeptic', 'verify_command', 'context_tokens']) assert.ok(!(k in e.review), k);
  assert.equal(e.review.show, 'brief');
  // security
  assert.deepEqual(e.security.ignore_paths, ['vendor/', '**/generated/**']);
  assert.deepEqual(e.security.disable_rules, ['weak-hash']);
  assert.equal(e.security.min_severity, 'low');
  assert.equal(e.security.fail_on, 'high');
  assert.equal(e.security.include_tests, false);
  assert.deepEqual(e.security.scanners, ['secrets', 'code']);
  // same meaning before and after
  assert.deepEqual(parseConfig(all).effective, e);
  // and migrating again changes nothing
  assert.equal(migrate(m.text).changed, false);
});

test('defaults come from the schema; empty file is all defaults', () => {
  const r = parseConfig('');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.effective, withDefaults({}));
  assert.equal(r.effective.pr.max_inline, 10);
  assert.equal(r.effective.review.fail_on, 'high');
});

test('settings that are gone (sync, upload, where, ...) break nothing: one line says they are ignored', () => {
  const r = parseConfig('version: 1\nai:\n  source: credits\n  allow: [agent, credits]\nreview:\n  fail_on: low\n  bin: /opt/x\nwhere: cloud\nsync: true\nupload: true\n');
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 1, JSON.stringify(r.warnings));
  assert.match(r.warnings[0].message, /^sync, upload, where, review\.bin, ai\.source: credits, ai\.allow: credits: these settings are gone and ignored/);
  assert.equal(r.warnings[0].line, 9);
  assert.equal(r.effective.review.fail_on, 'low');
  assert.equal(r.effective.ai.source, 'auto');
  assert.deepEqual(aiPolicy(r.effective).sources, ['agent']);
  for (const k of ['sync', 'upload', 'where']) assert.equal(k in r.effective, false, k);
  // Alone: the rest of the file is the defaults. A list that allowed only credits still allows nothing else.
  assert.match(parseConfig('version: 1\nsync: false\n').warnings[0].message, /^sync: this setting is gone and ignored/);
  assert.deepEqual(aiPolicy(parseConfig('version: 1\nai:\n  allow: [credits]\n').effective).sources, []);
  // An old flat file: migrate leaves them out and says so.
  const m = migrate('url: http://localhost:3000\nmode: cloud\nsecurity_bin: ./x\n');
  assert.deepEqual(m.unmapped, ['mode', 'security_bin']);
  assert.doesNotMatch(m.text, /cloud|\.\/x/);
});

test('loadConfig finds .wrkr.yml and reads .wrkr.json', () => {
  const d = mkdtempSync(join(tmpdir(), 'wrkr-config-'));
  assert.equal(loadConfig(d).file, null);
  writeFileSync(join(d, '.wrkr.json'), JSON.stringify({ version: 1, review: { enabled: false } }));
  assert.equal(loadConfig(d).effective.review.enabled, false);
  assert.equal(failOn(loadConfig(d).effective, 'review'), 'never');
});

test('the schema is a valid draft 2020-12 document for a standard validator', async () => {
  let Ajv;
  try { Ajv = (await import('ajv/dist/2020.js')).default; } catch { return; } // ajv is optional here
  const ajv = new Ajv({ strict: false });
  const ok = ajv.validate(SCHEMA, parseConfig(EXAMPLE).config);
  assert.ok(ok, JSON.stringify(ajv.errors));
  assert.deepEqual(validate({ version: 1 }), []);
});

// ---- ai.allow / ai.agents: which AI sources may run (OSS included) ----
import { aiPolicy, AI_SOURCES } from '../index.js';
import { execFileSync } from 'node:child_process';

test('ai.allow defaults to every source; ai.agents to any agent', () => {
  assert.deepEqual(aiPolicy(parseConfig('').effective), { sources: AI_SOURCES, agents: null });
  assert.deepEqual(parseConfig('').effective.ai.allow, ['agent', 'key', 'endpoint']);
});

test('ai.allow: [agent] with ai.agents: [claude, codex] is an agent-only policy', () => {
  const r = parseConfig('version: 1\nai:\n  allow: [agent]\n  agents: [claude, codex]\n');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(aiPolicy(r.effective), { sources: ['agent'], agents: ['claude', 'codex'] });
  const ep = parseConfig('version: 1\nai:\n  allow: [endpoint]\n  endpoint: https://llm.acme.internal/v1\n');
  assert.deepEqual(aiPolicy(ep.effective).sources, ['endpoint']);
});

test('ai.source or ai.agent outside ai.allow / ai.agents is an error on its line, and left out', () => {
  const r = parseConfig('version: 1\nai:\n  allow: [agent]\n  agents: [codex]\n  source: key\n  agent: claude\n');
  assert.deepEqual(r.errors.map((e) => [e.line, e.message]), [
    [5, 'ai.source is key, but ai.allow only allows agent'],
    [6, 'ai.agent is claude, but ai.agents only allows codex'],
  ]);
  assert.equal(r.effective.ai.source, 'auto');
  assert.equal(r.effective.ai.agent, undefined);
  assert.deepEqual(aiPolicy(r.effective).sources, ['agent']);
});

test('a broken ai.allow allows nothing (never everything) until it is fixed', () => {
  for (const text of ['version: 1\nai:\n  allow: agent\n', 'version: 1\nai:\n  allow: [cloud, magic]\n']) {
    const r = parseConfig(text);
    assert.ok(r.errors.length, text);
    assert.deepEqual(aiPolicy(r.effective).sources, [], text);
  }
  // One bad item among good ones: the good ones stay (later items removed first, no shifting).
  assert.deepEqual(aiPolicy(parseConfig('version: 1\nai:\n  allow: [agent, cloud, magic, endpoint]\n').effective).sources, ['agent', 'endpoint']);
});

test('loadConfig({ ref }) reads the file as committed at a git ref, not the working tree', () => {
  const d = mkdtempSync(join(tmpdir(), 'wrkr-config-ref-'));
  const git = (...a) => execFileSync('git', a, { cwd: d, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t.test'); git('config', 'user.name', 't');
  writeFileSync(join(d, '.wrkr.yml'), 'version: 1\nai:\n  allow: [agent]\n');
  git('add', '.'); git('commit', '-q', '-m', 'base');
  // The pull request loosens it in its own copy.
  writeFileSync(join(d, '.wrkr.yml'), 'version: 1\nai:\n  allow: [agent, key]\n');
  assert.deepEqual(aiPolicy(loadConfig(d, { ref: null }).effective).sources, ['agent', 'key']);
  const base = loadConfig(d, { ref: 'main' });
  assert.equal(base.ref, 'main');
  assert.deepEqual(aiPolicy(base.effective).sources, ['agent']);
  assert.throws(() => loadConfig(d, { ref: 'no-such-branch' }), /Cannot read \.wrkr\.yml from no-such-branch/);
  // A base branch without a file: the defaults, still from the ref (the working copy is not used).
  git('checkout', '-q', '--orphan', 'empty'); git('rm', '-q', '-rf', '--cached', '.'); git('commit', '-q', '--allow-empty', '-m', 'empty');
  const none = loadConfig(d, { ref: 'empty' });
  assert.equal(none.file, null);
  assert.equal(none.ref, 'empty');
});
