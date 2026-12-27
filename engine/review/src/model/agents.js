// The coding agents that can run the AI over ACP: Claude Code (also the copy the Claude desktop app
// ships), Codex, Gemini CLI, Copilot CLI and OpenCode, plus any ACP agent named in WRKR_AGENT_CMD.
// How each is found, started and signed in to. We never read or store tokens: the agent keeps its
// own sign-in. `wrkr ai` (cli/ai) lists them and signs in.
import { findClaude, needsYes, safe, splitCmd } from './acp.js';
import { which } from '../../../project.js';

/**
 * Is Claude Code signed in, from the output of `claude auth status`? true / false / null (unreadable).
 * An API key in the environment makes it say loggedIn with authMethod "api_key", but as an agent
 * (ACP) it still answers "Authentication required" until someone signs in. So a key alone is not a
 * signed-in agent: the key itself is used instead (the key path), which is what that person pays for.
 */
export function claudeSignedIn(out) {
  let s;
  try { s = JSON.parse(String(out).slice(String(out).indexOf('{'))); } catch { return null; }
  if (!s || typeof s !== 'object') return null;
  if (!s.loggedIn) return false;
  return s.authMethod !== 'api_key' && s.authMethod !== 'none';
}

/** The agents we know well. cmd starts its ACP server; login is its own sign-in command; projectSettings 'off': see needsYes (acp.js). */
export const KNOWN = {
  claude: {
    label: 'Claude Code', projectSettings: 'off',
    find: () => findClaude(),
    cmd: () => ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.116.0'],
    env: () => { const exe = findClaude(); return exe ? { CLAUDE_CODE_EXECUTABLE: exe } : {}; },
    login: (exe) => [exe, 'auth', 'login'],
  },
  codex: {
    label: 'Codex',
    find: () => which('codex'),
    cmd: () => ['npx', '-y', '@agentclientprotocol/codex-acp@2.13.0'],
    login: () => ['codex', 'login'],
  },
  gemini: {
    label: 'Gemini CLI',
    find: () => which('gemini'),
    cmd: () => ['gemini', '--acp'],
    login: () => ['gemini'],
  },
  copilot: {
    label: 'GitHub Copilot CLI',
    find: () => which('copilot'),
    cmd: () => ['copilot', '--acp'],
    login: () => ['copilot', 'login'],
  },
  opencode: {
    label: 'OpenCode',
    find: () => which('opencode'),
    cmd: () => ['opencode', 'acp'],
    login: () => ['opencode', 'auth', 'login'],
  },
};

/** The --agent / WRKR_AGENT choice (or WRKR_AGENT_CMD for any ACP agent). */
export function agentChoice(name = process.env.WRKR_AGENT) {
  if (process.env.WRKR_AGENT_CMD) return { id: 'custom', label: 'your agent', cmd: splitCmd(process.env.WRKR_AGENT_CMD), env: {} };
  if (!name) return null;
  const k = KNOWN[name];
  if (!k) throw new Error(`unknown agent "${name}" (known: ${Object.keys(KNOWN).join(', ')}; any other ACP agent: set WRKR_AGENT_CMD to the command that starts it)`);
  return { id: name, label: k.label, cmd: k.cmd(), env: k.env ? k.env() : {}, projectSettings: k.projectSettings };
}

/** needsYes for an agent by name. */
export function agentNeedsYes(name, dir) {
  const choice = safe(() => agentChoice(name === 'custom' ? undefined : name)); // (an agent nobody knows: the review says so)
  return choice && needsYes(choice, dir);
}

/** The sign-in command shown to people. */
export function loginCommand(entry) { return KNOWN[entry.id]?.login(entry.where) ?? null; }
export const showCmd = (cmd) => cmd.map((p) => (/[\s"]/.test(p) ? `"${p}"` : p)).join(' ');
