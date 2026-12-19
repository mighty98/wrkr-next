// Row 5.3 (docs/flows.md): the AI source resolver.
//   node --test cli/ai/ai.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectAgents, bundledClaude } from './detect.js';
import { resolveAi, parseAiFlag, childEnv, AiError } from './resolve.js';
import { allowed } from './policy.js';
import { readSettings } from './settings.js';
import { signIn } from './acp.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'wrkr-ai-'));

// A machine with Claude Code signed in and Codex installed but not signed in.
function machine({ claude = 'signed-in', codex = 'signed-out', bundled = null } = {}) {
  const home = tmp();
  const runs = [];
  return {
    home,
    runs,
    deps: {
      env: {}, home,
      which: (n) => ({ claude: claude ? '/usr/bin/claude' : null, codex: codex ? '/usr/bin/codex' : null }[n] ?? null),
      bundledClaude: () => bundled,
      run: (cmd) => {
        runs.push(cmd);
        if (cmd[1] === 'auth') return { code: 0, out: JSON.stringify(claude === 'key-only' ? { loggedIn: true, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' } : { loggedIn: claude === 'signed-in' }) };
        if (cmd[1] === 'login') return { code: codex === 'signed-in' ? 0 : 1, out: codex === 'signed-in' ? 'Logged in using ChatGPT' : 'Not logged in' };
        return { code: 1, out: '' };
      },
      exists: () => false, readJson: () => null, nonEmpty: () => false,
    },
  };
}

test('wrkr ai: Claude Code signed in, Codex installed and not signed in, the rest not installed', () => {
  const m = machine();
  const list = detectAgents(m.deps);
  const by = Object.fromEntries(list.map((a) => [a.id, a]));
  assert.deepEqual([by.claude.installed, by.claude.signedIn], [true, true]);
  assert.deepEqual([by.codex.installed, by.codex.signedIn], [true, false]);
  for (const id of ['gemini', 'opencode', 'copilot']) assert.equal(by[id].installed, false, id);
  assert.deepEqual(by.claude.login, ['/usr/bin/claude', 'auth', 'login']);
});

test('the Claude desktop app\'s own claude.exe is found when claude is not on PATH (newest version)', () => {
  const root = tmp();
  const base = join(root, 'Claude-Data', 'claude_abc', 'claude-code');
  for (const v of ['2.1.9', '2.1.335', '2.0.1']) { mkdirSync(join(base, v, 'h1'), { recursive: true }); writeFileSync(join(base, v, 'h1', 'claude.exe'), ''); }
  assert.equal(bundledClaude({ LOCALAPPDATA: root }), join(base, '2.1.335', 'h1', 'claude.exe'));
  const m = machine({ claude: 'signed-in', bundled: 'C:/x/claude.exe' });
  m.deps.which = () => null;
  const c = detectAgents(m.deps).find((a) => a.id === 'claude');
  assert.equal(c.where, 'C:/x/claude.exe');
  assert.match(c.label, /desktop app/);
  assert.equal(c.acpEnv.CLAUDE_CODE_EXECUTABLE, 'C:/x/claude.exe');
});

const env0 = (dir, extra = {}) => ({ WRKR_CONFIG_DIR: dir, ...extra });

test('auto order: agent, then key, then endpoint, then credits, then none', async () => {
  const dir = tmp();
  const agents = detectAgents(machine().deps);
  assert.equal((await resolveAi({ agents, env: env0(dir, { ANTHROPIC_API_KEY: 'x' }) })).agent, 'claude');
  const none = detectAgents(machine({ claude: null, codex: null }).deps);
  assert.equal((await resolveAi({ agents: none, env: env0(dir, { OPENAI_API_KEY: 'x', WRKR_AI_URL: 'http://llm.test/v1' }) })).source, 'key');
  const ep = await resolveAi({ agents: none, env: env0(dir, { WRKR_AI_URL: 'http://llm.test/v1' }) });
  assert.deepEqual([ep.source, ep.endpoint], ['endpoint', 'http://llm.test/v1']);
  assert.deepEqual(childEnv(ep), { WRKR_AI: 'endpoint', WRKR_AI_URL: 'http://llm.test/v1' });
  assert.equal((await resolveAi({ agents: none, env: env0(dir) })).source, 'none');
});

test('Claude Code whose only credential is ANTHROPIC_API_KEY is not a signed-in agent: the key is used', async () => {
  // `claude auth status` says loggedIn (authMethod api_key), but over ACP it answers
  // "Authentication required" until someone signs in. Picking it made every review fail.
  const m = machine({ claude: 'key-only' });
  const c = detectAgents(m.deps).find((a) => a.id === 'claude');
  assert.equal(c.signedIn, false);
  const r = await resolveAi({ agents: detectAgents(m.deps), env: env0(tmp(), { ANTHROPIC_API_KEY: 'x' }) });
  assert.equal(r.source, 'key');
});

test('credits are never used without a first-time yes', async () => {
  const dir = tmp();
  const none = detectAgents(machine({ claude: null, codex: null }).deps);
  // Logged in, not interactive: not used, never asked.
  let asked = 0;
  const ask = async () => { asked++; return false; };
  const a = await resolveAi({ agents: none, env: env0(dir), loggedIn: true, interactive: false, ask });
  assert.equal(a.source, 'none');
  assert.equal(asked, 0);
  assert.match(a.skipped.join(' '), /not used until you say yes/);
  // Asked by name without a yes: exit 2, still not used.
  await assert.rejects(resolveAi({ flag: parseAiFlag('credits'), agents: none, env: env0(dir), loggedIn: true }), (e) => e instanceof AiError && e.exitCode === 2);
  // Interactive: asked once; no is remembered and not asked again.
  assert.equal((await resolveAi({ agents: none, env: env0(dir), loggedIn: true, interactive: true, ask })).source, 'none');
  assert.equal(asked, 1);
  assert.equal(readSettings(env0(dir)).credits.consent, 'no');
  await resolveAi({ agents: none, env: env0(dir), loggedIn: true, interactive: true, ask });
  assert.equal(asked, 1);
  // A yes (another user) is remembered and used from then on.
  const dir2 = tmp();
  const yes = await resolveAi({ agents: none, env: env0(dir2), loggedIn: true, interactive: true, ask: async () => true });
  assert.equal(yes.source, 'credits');
  assert.equal((await resolveAi({ agents: none, env: env0(dir2), loggedIn: true, interactive: false })).source, 'credits');
  assert.deepEqual(childEnv(yes, 'tok'), { WRKR_AI: 'cloud', WRKR_API_KEY: 'tok' });
});

test('org policy: a source it rules out is skipped in auto, and exit 2 with the admin\'s words when asked for', async () => {
  const dir = tmp();
  const policy = { version: 3, local: { sources: ['endpoint', 'none'] }, message: 'Acme: use llm.acme.internal only.' };
  const agents = detectAgents(machine().deps);
  const env = env0(dir, { ANTHROPIC_API_KEY: 'x', WRKR_AI_URL: 'https://llm.acme.internal/v1' });
  const r = await resolveAi({ agents, env, policy, loggedIn: true });
  assert.equal(r.source, 'endpoint');
  for (const flag of ['credits', 'key', 'agent:claude']) {
    await assert.rejects(resolveAi({ flag: parseAiFlag(flag), agents, env, policy, loggedIn: true }), (e) => {
      assert.equal(e.exitCode, 2);
      assert.match(e.message, /Acme: use llm\.acme\.internal only\./);
      assert.match(e.message, /does not allow/);
      return true;
    });
  }
  assert.equal(allowed({ local: { sources: ['agent'], agents: ['claude'] } }, { source: 'agent', agent: 'codex' }).ok, false);
  assert.equal(allowed(null, { source: 'credits' }).ok, true);
});

test('asking for an agent that is not signed in says how to sign in (exit 2)', async () => {
  const agents = detectAgents(machine().deps);
  await assert.rejects(resolveAi({ flag: parseAiFlag('agent:codex'), agents, env: env0(tmp()) }), /not signed in: run `wrkr ai signin codex`/);
  assert.throws(() => parseAiFlag('magic'), AiError);
});

test('Sign in runs ACP authenticate with the agent\'s own method', async () => {
  const dir = tmp();
  const log = join(dir, 'acp.log');
  const agent = { id: 'custom', label: 'Fake agent', installed: true, acp: [process.execPath, new URL('./fake-acp-agent.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], acpEnv: { FAKE_ACP_LOG: log } };
  const r = await signIn(agent, { terminal: async () => { throw new Error('no terminal in this test'); }, timeoutMs: 20000 });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.how, 'acp:fake-login');
  assert.ok(existsSync(log));
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(log, 'utf8'), /authenticate fake-login/);
});
