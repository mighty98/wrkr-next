import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentChoice, claudeSignedIn } from '../src/model/agents.js';

test('agentChoice: a known agent, the command in WRKR_AGENT_CMD, and an unknown name in plain words', () => {
  assert.deepEqual(agentChoice('codex').cmd.slice(0, 2), ['npx', '-y']);
  assert.throws(() => agentChoice('nobody'), /unknown agent "nobody" \(known: claude, codex, gemini, copilot, opencode; any other ACP agent: set WRKR_AGENT_CMD/);
  process.env.WRKR_AGENT_CMD = 'my-agent --acp';
  try { assert.deepEqual(agentChoice().cmd, ['my-agent', '--acp']); } finally { delete process.env.WRKR_AGENT_CMD; }
});

test('claudeSignedIn: a real sign-in is signed in; a key alone (authMethod api_key) is not; junk is unknown', () => {
  assert.equal(claudeSignedIn(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })), true);
  assert.equal(claudeSignedIn('noise before ' + JSON.stringify({ loggedIn: true })), true);
  assert.equal(claudeSignedIn(JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' })), false);
  assert.equal(claudeSignedIn(JSON.stringify({ loggedIn: false, authMethod: 'none' })), false);
  assert.equal(claudeSignedIn('command not found'), null);
});
