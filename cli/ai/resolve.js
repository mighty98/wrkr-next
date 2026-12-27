// Who runs the AI part of a check: in this order, the first that works
//   agent     your coding agent on this computer over ACP (Claude Code, Codex, Gemini, opencode, Copilot)
//   key       your own ANTHROPIC_API_KEY / OPENAI_API_KEY
//   endpoint  your own model address (WRKR_AI_URL; ai.endpoint in .wrkr.yml once you named the same one)
//   none      the checks that need no AI, and a hand-off pack for an agent
// --ai (or ai.source in .wrkr.yml) picks one. ai.allow in .wrkr.yml can rule a source out: asked for
// by name, that is an error (exit 2).
import { allowed, policyEnv } from './policy.js';
import { readSettings } from './settings.js';

export class AiError extends Error {
  constructor(message) { super(message); this.exitCode = 2; }
}

/** --ai auto | agent[:id] | key | endpoint[:URL] | none */
export function parseAiFlag(s) {
  if (!s) return null;
  const m = String(s).match(/^(auto|agent|key|endpoint|none)(?::(.+))?$/);
  if (!m) throw new AiError(`--ai must be auto, agent, agent:<name>, key, endpoint, endpoint:<url> or none (got "${s}")`);
  return { source: m[1], agent: m[1] === 'agent' ? m[2] : undefined, endpoint: m[1] === 'endpoint' ? m[2] : undefined };
}

const keyName = (env) => (env.ANTHROPIC_API_KEY?.trim() ? 'ANTHROPIC_API_KEY' : env.OPENAI_API_KEY?.trim() ? 'OPENAI_API_KEY' : null);

/** The environment the review / security tools are started with, for a resolved source. */
export function childEnv(r, policy = null) {
  return { ...sourceEnv(r), ...policyEnv(policy) };
}

function sourceEnv(r) {
  switch (r.source) {
    case 'agent': return r.agent === 'custom' ? { WRKR_AI: 'agent' } : { WRKR_AI: 'agent', WRKR_AGENT: r.agent };
    case 'key': return { WRKR_AI: 'key' };
    case 'endpoint': return { WRKR_AI: 'endpoint', WRKR_AI_URL: r.endpoint };
    default: return { WRKR_AI: 'none' };
  }
}

/**
 * Decide. Inputs are plain data so this is easy to test:
 *   flag      parsed --ai (or null); config: effective .wrkr.yml `ai` section
 *   typed     --ai stands on the user's own command line (false: a calling agent asked for it)
 *   agents    detectAgents(); env; policy: the repository's rules (effectivePolicy), or null
 * Returns { source, agent?, endpoint?, label, why, skipped: [reasons] }.
 */
export function resolveAi({ flag = null, typed = true, config = {}, agents = [], env = process.env, policy = null, settingsEnv = env } = {}) {
  const want = flag ?? (config.source && config.source !== 'auto' ? { source: config.source, agent: config.agent, endpoint: config.endpoint } : { source: 'auto' });
  const byName = want.source !== 'auto';
  const from = flag ? '--ai' : 'ai.source in .wrkr.yml';
  const mine = readSettings(settingsEnv).ai?.agent ?? null; // `wrkr ai use <agent>`
  const skipped = [];
  // Only agents the rules let run are candidates in auto (and for a bare --ai agent).
  const agentOk = (id) => !policy?.agents || policy.agents.includes(id);
  const usable = (agentId) => agents.find((a) => a.id === agentId && a.installed);

  const check = (cand) => {
    const p = allowed(policy, cand);
    if (p.ok) return cand;
    if (byName) throw new AiError(p.message);
    skipped.push(p.message);
    return null;
  };

  const tryAgent = () => {
    const named = want.agent ?? config.agent ?? mine ?? (env.WRKR_AGENT_CMD ? 'custom' : null);
    if (byName) {
      const id = named ?? agents.find((a) => a.installed && a.signedIn === true && agentOk(a.id))?.id;
      if (!id) throw new AiError('No coding agent is signed in on this computer. Run `wrkr ai` to see them and sign in.');
      const a = usable(id);
      if (!a) throw new AiError(`${id} is not installed here (\`wrkr ai\` lists what is).`);
      if (a.signedIn === false) throw new AiError(`${a.label} is installed but not signed in: run \`wrkr ai signin ${id}\` (or ${a.login?.join(' ')}).`);
      return check({ source: 'agent', agent: id, label: `${a.label} (your agent; your plan pays)`, why: `asked for by ${from}` });
    }
    const pick = (named && agentOk(named) && usable(named)?.signedIn !== false && usable(named)) || agents.find((a) => a.installed && a.signedIn === true && agentOk(a.id));
    if (!pick || (pick.signedIn !== true && pick.id !== 'custom' && pick.id !== named)) return null;
    return check({ source: 'agent', agent: pick.id, label: `${pick.label} (your agent; your plan pays)`, why: pick.signedIn ? 'signed in on this computer' : 'named in your settings' });
  };
  const tryKey = () => {
    const k = keyName(env);
    if (!k) { if (byName) throw new AiError('--ai key needs ANTHROPIC_API_KEY or OPENAI_API_KEY in the environment.'); return null; }
    return check({ source: 'key', label: `your ${k === 'ANTHROPIC_API_KEY' ? 'Anthropic' : 'OpenAI'} key`, why: `${k} is set` });
  };
  const tryEndpoint = () => {
    const url = want.endpoint ?? env.WRKR_AI_URL?.trim() ?? config.endpoint;
    if (!url) { if (byName) throw new AiError('--ai endpoint needs a URL: --ai endpoint:https://..., or WRKR_AI_URL.'); return null; }
    try { new URL(url); } catch { throw new AiError(`Not a URL: ${url}`); }
    const c = check({ source: 'endpoint', endpoint: url, label: `your endpoint ${new URL(url).host}`, why: 'your own model address is set' });
    // The code goes there, and a key: only to an address the user named, never to one only the project (or a calling agent) names.
    const mine = [env.WRKR_AI_URL?.trim(), typed ? flag?.endpoint : null].some((u) => u && URL.canParse(u) && new URL(u).href === new URL(url).href);
    if (c && !mine) throw new AiError(`${flag?.endpoint ? 'The calling agent' : '.wrkr.yml'} names ${url} for the AI. Your code would be sent there, and you have not named this address yourself, so nothing was sent. To allow it: set WRKR_AI_URL=${url} in your shell, or run with --ai endpoint:${url}. To go on without it: --ai none.`);
    return c;
  };
  const tryNone = () => check({ source: 'none', label: 'none (only the checks that need no AI run)', why: byName ? `asked for by ${from}` : 'nothing else is set up' });

  const steps = { agent: tryAgent, key: tryKey, endpoint: tryEndpoint, none: tryNone };
  if (byName) return { ...steps[want.source](), skipped };
  for (const s of ['agent', 'key', 'endpoint', 'none']) {
    const r = steps[s]();
    if (r) return { ...r, skipped };
  }
  return null; // never: no AI is always allowed
}

export const ORDER_TEXT = 'agent, then key, then endpoint, then none';
