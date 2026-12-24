// The AI rules a repository sets in its .wrkr.yml: ai.allow (which sources may run) and ai.agents
// (which coding agents). Running with no AI is always allowed.

/**
 *   file: aiPolicy(effective) from #config ({ sources, agents|null }), or null
 *   ref:  the git ref the file was read from (CI: the base branch)
 * -> { sources, agents|null, fileName }
 */
export function effectivePolicy({ file = null, ref = null } = {}) {
  return {
    sources: [...(file?.sources ?? ['agent', 'key', 'endpoint']), 'none'],
    agents: file?.agents ?? null,
    fileName: ref ? `.wrkr.yml on ${ref.replace(/^refs\/remotes\/[^/]+\//, '')}` : '.wrkr.yml',
  };
}

/** May a run use this source? { ok, message }: the message names what is allowed instead. */
export function allowed(p, { source, agent }) {
  if (!p) return { ok: true };
  const say = (key, what, instead) => ({ ok: false, message: `${p.fileName} (ai.${key}) does not allow ${what}. Allowed: ${instead}.` });
  if (!p.sources.includes(source)) return say('allow', SOURCE_TEXT[source] ?? source, describeSources(p));
  if (source === 'agent' && agent && p.agents && !p.agents.includes(agent)) return say('agents', `the agent ${agent}`, p.agents.length ? p.agents.join(', ') : 'no agent');
  return { ok: true };
}

/** "your coding agent (claude, codex), your own model endpoint": what the rules let run. */
export function describeSources(p) {
  if (!p) return 'any AI source';
  const list = p.sources.filter((s) => s !== 'none').map((s) => (s === 'agent' && p.agents ? `${SOURCE_TEXT.agent} (${p.agents.join(', ') || 'none listed'})` : SOURCE_TEXT[s] ?? s));
  list.push(list.length ? 'or no AI' : 'no AI only');
  return list.join(', ');
}

/** The environment the review / security tools get, so they enforce the same rules themselves. */
export function policyEnv(p) {
  if (!p) return {};
  return {
    WRKR_AI_ALLOW: p.sources.filter((s) => s !== 'none').join(',') || 'none',
    ...(p.agents ? { WRKR_AI_AGENTS: p.agents.join(',') } : {}),
    // What is not allowed is not handed over either: a tool cannot fall back to a key it never sees.
    ...(!p.sources.includes('key') ? { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' } : {}),
    ...(!p.sources.includes('endpoint') ? { WRKR_AI_URL: '' } : {}),
  };
}

const SOURCE_TEXT = { agent: 'your coding agent', key: 'your own API key', endpoint: 'your own model endpoint', none: 'running without AI' };
