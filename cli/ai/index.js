// One call for "who runs the AI here": detect agents, read .wrkr.yml's ai section, resolve
// (cli/ai/resolve.js), and give the environment for the tools.
import { detectAgents, defaultDetectDeps, detectKeys } from './detect.js';
import { resolveAi, childEnv, parseAiFlag, AiError, ORDER_TEXT } from './resolve.js';
import { effectivePolicy, describeSources } from './policy.js';
import { loadConfig, aiPolicy } from '#config';

export { AiError, parseAiFlag, ORDER_TEXT, describeSources };

/**
 * The rules for this repository: .wrkr.yml's ai.allow / ai.agents (in CI read from the base branch,
 * WRKR_CONFIG_REF). Throws AiError when the file cannot be read at that ref: a pull request never
 * gets its own copy instead.
 */
export function rulesFor({ root = process.cwd(), env = process.env } = {}) {
  let c;
  try { c = loadConfig(root, { ref: env.WRKR_CONFIG_REF || null }); } catch (e) { throw new AiError(e.message); }
  return { config: c, policy: effectivePolicy({ file: aiPolicy(c.effective), ref: c.ref ?? null }) };
}

/** { source, agent?, endpoint?, label, why, skipped, env, rules }; throws AiError (exit 2). */
export async function aiFor({ root = process.cwd(), env = process.env, flag = null, agents } = {}) {
  const { config, policy: rules } = rulesFor({ root, env });
  const list = agents ?? detectAgents(defaultDetectDeps(env));
  const r = resolveAi({ flag: typeof flag === 'string' ? parseAiFlag(flag) : flag, config: config.effective.ai ?? {}, agents: list, env, policy: rules });
  return { ...r, env: childEnv(r, rules), rules };
}

/** Everything `wrkr ai` shows: agents, keys, endpoint, the order, the rules and the choice. */
export async function aiReport({ root = process.cwd(), env = process.env, flag = null, agents } = {}) {
  const list = agents ?? detectAgents(defaultDetectDeps(env));
  let choice;
  let rules = null;
  try { rules = rulesFor({ root, env }).policy; } catch (e) { choice = { error: e.message }; }
  if (!choice) try { choice = await aiFor({ root, env, flag, agents: list }); } catch (e) { choice = { error: e.message }; }
  return { agents: list, ...detectKeys(env), rules, allowedText: rules ? describeSources(rules) : null, order: ORDER_TEXT, choice };
}
