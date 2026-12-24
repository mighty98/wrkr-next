// ai.allow / ai.agents: which AI sources may run, for this repository (in CI the base
// branch's .wrkr.yml counts). node --test cli/ai/allow.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAi, parseAiFlag, childEnv, AiError } from './resolve.js';
import { effectivePolicy, describeSources, policyEnv } from './policy.js';
import { rulesFor } from './index.js';
import { baseBranch, pinConfigToBase } from '../ci-base.js';

const tmp = (p = 'wrkr-allow-') => mkdtempSync(join(tmpdir(), p));
const CLI = fileURLToPath(new URL('../wrkr.js', import.meta.url));

// Claude Code and Codex both signed in.
const AGENTS = [
  { id: 'claude', label: 'Claude Code', installed: true, signedIn: true },
  { id: 'codex', label: 'Codex', installed: true, signedIn: true },
];
const env0 = (extra = {}) => ({ WRKR_CONFIG_DIR: tmp(), ...extra });
const ALL = env0({ ANTHROPIC_API_KEY: 'x', WRKR_AI_URL: 'https://llm.acme.internal/v1' });

test('agent-only (ACP, no keys): auto picks the agent; a key asked for by name is exit 2 naming what is allowed', async () => {
  const rules = effectivePolicy({ file: { sources: ['agent'], agents: null } });
  const r = await resolveAi({ agents: AGENTS, env: ALL, policy: rules });
  assert.deepEqual([r.source, r.agent], ['agent', 'claude']);
  assert.throws(() => resolveAi({ flag: parseAiFlag('key'), agents: AGENTS, env: ALL, policy: rules }), (e) => {
    assert.ok(e instanceof AiError);
    assert.equal(e.exitCode, 2);
    assert.equal(e.message, '.wrkr.yml (ai.allow) does not allow your own API key. Allowed: your coding agent, or no AI.');
    return true;
  });
  // No agent signed in: auto never falls back to the key, it runs without AI.
  const none = await resolveAi({ agents: [], env: ALL, policy: rules });
  assert.equal(none.source, 'none');
  assert.match(none.skipped.join(' '), /does not allow your own API key/);
});

test('ai.agents: auto picks only among the allowed agents; another agent by name is refused', async () => {
  const rules = effectivePolicy({ file: { sources: ['agent'], agents: ['codex'] } });
  const r = await resolveAi({ agents: AGENTS, env: ALL, policy: rules });
  assert.equal(r.agent, 'codex');
  // Named in .wrkr.yml's ai.agent or the settings but not allowed: still codex.
  assert.equal((await resolveAi({ agents: AGENTS, env: ALL, policy: rules, config: { agent: 'claude' } })).agent, 'codex');
  assert.throws(() => resolveAi({ flag: parseAiFlag('agent:claude'), agents: AGENTS, env: ALL, policy: rules }),
    /\.wrkr\.yml \(ai\.agents\) does not allow the agent claude\. Allowed: codex\./);
  assert.equal(describeSources(rules), 'your coding agent (codex), or no AI');
});

test('company-endpoint-only: auto skips agent and key and uses the endpoint', async () => {
  const rules = effectivePolicy({ file: { sources: ['endpoint'], agents: null } });
  const r = await resolveAi({ agents: AGENTS, env: ALL, policy: rules });
  assert.deepEqual([r.source, r.endpoint], ['endpoint', 'https://llm.acme.internal/v1']);
  assert.throws(() => resolveAi({ flag: parseAiFlag('agent:claude'), agents: AGENTS, env: ALL, policy: rules }),
    /does not allow your coding agent\. Allowed: your own model endpoint, or no AI\./);
});

test('the default (no ai.allow) allows every source, as before', async () => {
  const rules = effectivePolicy({ file: { sources: ['agent', 'key', 'endpoint'], agents: null } });
  assert.equal((await resolveAi({ flag: parseAiFlag('key'), agents: AGENTS, env: ALL, policy: rules })).source, 'key');
  assert.deepEqual(policyEnv(rules), { WRKR_AI_ALLOW: 'agent,key,endpoint' });
});

test('the tools get the rules too, and never see a key or endpoint they may not use', () => {
  const rules = effectivePolicy({ file: { sources: ['agent'], agents: ['claude', 'codex'] } });
  assert.deepEqual(childEnv({ source: 'agent', agent: 'claude' }, rules), {
    WRKR_AI: 'agent', WRKR_AGENT: 'claude', WRKR_AI_ALLOW: 'agent', WRKR_AI_AGENTS: 'claude,codex',
    ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', WRKR_AI_URL: '',
  });
  const ep = effectivePolicy({ file: { sources: ['endpoint'], agents: null } });
  assert.deepEqual(childEnv({ source: 'endpoint', endpoint: 'https://llm.acme.internal/v1' }, ep),
    { WRKR_AI: 'endpoint', WRKR_AI_URL: 'https://llm.acme.internal/v1', WRKR_AI_ALLOW: 'endpoint', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' });
});

// ---- CI: the base branch's .wrkr.yml ----

function prRepo() {
  const origin = tmp('wrkr-origin-');
  const g = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  g(origin, 'init', '-q', '-b', 'main');
  g(origin, 'config', 'user.email', 't@example.test'); g(origin, 'config', 'user.name', 't');
  writeFileSync(join(origin, 'app.js'), 'export const add = (a, b) => a + b;\n');
  writeFileSync(join(origin, '.wrkr.yml'), 'version: 1\nai:\n  allow: [agent]\n');
  g(origin, 'add', '.'); g(origin, 'commit', '-qm', 'base');
  const pr = tmp('wrkr-pr-');
  g(pr, 'clone', '-q', origin, '.');
  g(pr, 'config', 'user.email', 't@example.test'); g(pr, 'config', 'user.name', 't');
  g(pr, 'checkout', '-q', '-b', 'loosen');
  // The pull request tries to allow keys for itself.
  writeFileSync(join(pr, '.wrkr.yml'), 'version: 1\nai:\n  allow: [agent, key]\n');
  g(pr, 'commit', '-qam', 'allow keys');
  return { origin, pr };
}

test('base branch per CI host', () => {
  assert.equal(baseBranch({ GITHUB_BASE_REF: 'main' }), 'main');
  assert.equal(baseBranch({ CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'develop' }), 'develop');
  assert.equal(baseBranch({ BITBUCKET_PR_DESTINATION_BRANCH: 'master' }), 'master');
  assert.equal(baseBranch({ SYSTEM_PULLREQUEST_TARGETBRANCH: 'refs/heads/release/1.2' }), 'release/1.2');
  assert.equal(baseBranch({ CI: 'true' }), null);
});

test('in CI a pull request cannot loosen its own ai.allow: the base branch copy counts', () => {
  const { pr } = prRepo();
  const env = { GITHUB_BASE_REF: 'main' };
  const pinned = pinConfigToBase({ root: pr, env });
  assert.deepEqual(pinned, { ref: 'refs/remotes/wrkr-base/main', branch: 'main', changed: true });
  assert.equal(env.WRKR_CONFIG_REF, 'refs/remotes/wrkr-base/main');
  assert.deepEqual(rulesFor({ root: pr, env }).policy.sources, ['agent', 'none']);
  // Outside a pull request the working copy counts.
  assert.deepEqual(rulesFor({ root: pr, env: {} }).policy.sources, ['agent', 'key', 'none']);
  // A user-set WRKR_CONFIG_REF is left alone.
  assert.equal(pinConfigToBase({ root: pr, env: { GITHUB_BASE_REF: 'main', WRKR_CONFIG_REF: 'HEAD' } }), null);
});

test('in CI a base branch that cannot be read stops the run instead of using the pull request copy', () => {
  const { pr } = prRepo();
  assert.throws(() => pinConfigToBase({ root: pr, env: { GITHUB_BASE_REF: 'gone' } }), /Cannot read \.wrkr\.yml from the base branch gone .*own copy is not used/);
  assert.throws(() => pinConfigToBase({ root: pr, env: { GITHUB_BASE_REF: 'bad..name' } }), /not a branch name/);
});

// ---- the real command ----

function run(args, { cwd, env }) {
  const keep = {};
  for (const k of ['SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT', 'PATH', 'Path']) if (process.env[k]) keep[k] = process.env[k];
  const e = { ...keep, WRKR_CONFIG_DIR: tmp(), OPENAI_API_KEY: '', WRKR_AI_URL: '', CI: '', GITHUB_BASE_REF: '', ...env };
  return new Promise((ok) => execFile(process.execPath, [CLI, ...args], { cwd, env: e, timeout: 120000, windowsHide: true }, (err, stdout, stderr) => ok({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

test('wrkr doctor shows the policy and where it comes from; wrkr check --ai key in a pull request is exit 2', async () => {
  const { pr } = prRepo();
  const env = { GITHUB_BASE_REF: 'main', ANTHROPIC_API_KEY: 'sk-test-not-real' };
  const d = await run(['doctor'], { cwd: pr, env });
  assert.match(d.stdout, /AI allowed: your coding agent, or no AI \(from \.wrkr\.yml on main\)/);
  assert.match(d.stderr, /This pull request changes \.wrkr\.yml; the copy on main applies until it is merged\./);
  const c = await run(['check', '--checks', 'review', '--ai', 'key'], { cwd: pr, env });
  assert.equal(c.code, 2, c.stderr);
  assert.match(c.stderr, /\.wrkr\.yml on main \(ai\.allow\) does not allow your own API key\. Allowed: your coding agent, or no AI\./);
  // On the laptop (no pull request) the working copy allows the key.
  const local = await run(['doctor'], { cwd: pr, env: { ANTHROPIC_API_KEY: 'sk-test-not-real' } });
  assert.match(local.stdout, /AI allowed: your coding agent, your own API key, or no AI \(from \.wrkr\.yml\)/);
});
