// The org's AI policy for local runs (Cloud and Enterprise): GET /v1/policy, set by an admin in
// the dashboard. It says which AI sources a laptop run may use, and whether results must sync.
//   { version, local: { sources: [...], agents?: [...], endpoints?: [...] }, sync: { required }, message? }
// A missing field allows. The repository's .wrkr.yml (ai.allow, ai.agents) sets the same rules
// for everyone, the self-hosted community edition included; an org policy overrides it. Cached for an hour next to the settings; when the Cloud cannot be
// reached the cached copy is used (a policy never lapses because the network did).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './settings.js';

const cacheFile = (env) => join(configDir(env), 'policy.json');
const HOUR = 3600_000;

/** The policy, or null when not logged in / no key. cloud: a Cloud client (cli/cloud.js). */
export async function getPolicy(cloud, { env = process.env, now = () => Date.now(), fresh = false } = {}) {
  if (!cloud) return null;
  let cached = null;
  try { cached = JSON.parse(readFileSync(cacheFile(env), 'utf8')); } catch { /* none yet */ }
  if (!fresh && cached?.base === cloud.base && now() - cached.at < HOUR) return cached.policy;
  try {
    const policy = await cloud.get('/v1/policy');
    mkdirSync(configDir(env), { recursive: true });
    writeFileSync(cacheFile(env), JSON.stringify({ base: cloud.base, at: now(), policy }));
    return policy;
  } catch (e) {
    if (cached?.base === cloud.base) return cached.policy;
    if (e?.status === 404) return null; // a server without policies (community self-host)
    return null;
  }
}

/**
 * The rules that apply here, from the repository's .wrkr.yml (ai.allow, ai.agents) and the org's
 * policy. The org's policy (Enterprise) overrides the file for each field it sets; a field it
 * leaves out is the file's. Running with no AI is allowed unless the org's own list leaves it out.
 *   file: aiPolicy(effective) from @thewrkr/config ({ sources, agents|null }), or null
 *   org:  GET /v1/policy, or null.  ref: the git ref the file was read from (CI: the base branch)
 * -> { sources, agents|null, endpoints|null, by: { sources, agents }, fileName, message }
 */
export function effectivePolicy({ file = null, org = null, ref = null } = {}) {
  const local = org?.local ?? {};
  const fileName = ref ? `.wrkr.yml on ${ref.replace(/^refs\/remotes\/[^/]+\//, '')}` : '.wrkr.yml';
  const orgSources = Array.isArray(local.sources) ? local.sources : null;
  const orgAgents = Array.isArray(local.agents) ? local.agents : null;
  return {
    sources: orgSources ?? [...(file?.sources ?? ['agent', 'key', 'endpoint', 'credits']), 'none'],
    agents: orgAgents ?? file?.agents ?? null,
    endpoints: Array.isArray(local.endpoints) ? local.endpoints : null,
    by: { sources: orgSources ? 'org' : 'file', agents: orgAgents ? 'org' : 'file' },
    fileName,
    message: org?.message ?? null,
  };
}

const normal = (policy) => (!policy ? null : policy.by ? policy : policy.local ? effectivePolicy({ org: policy }) : null);

/** May a run use this source? { ok, message }: the message names what is allowed instead. */
export function allowed(policy, { source, agent, endpoint }) {
  const p = normal(policy);
  if (!p) return { ok: true };
  const who = (field) => (p.by[field] === 'org' ? "Your org's AI policy" : `${p.fileName} (ai.${field === 'sources' ? 'allow' : 'agents'})`);
  const say = (field, what, instead) => ({ ok: false, message: `${p.by[field] === 'org' && p.message ? `${p.message} ` : ''}${who(field)} does not allow ${what}. Allowed: ${instead}.` });
  if (!p.sources.includes(source)) return say('sources', SOURCE_TEXT[source] ?? source, describeSources(p));
  if (source === 'agent' && agent && p.agents && !p.agents.includes(agent)) return say('agents', `the agent ${agent}`, p.agents.length ? p.agents.join(', ') : 'no agent');
  if (source === 'endpoint' && endpoint && p.endpoints && !p.endpoints.some((e) => endpoint.startsWith(e))) {
    return { ok: false, message: `${p.message ? `${p.message} ` : ''}Your org's AI policy does not allow the endpoint ${endpoint}. Allowed: ${p.endpoints.join(', ') || 'no endpoint'}.` };
  }
  return { ok: true };
}

/** "your coding agent (claude, codex), your own model endpoint" — what a policy lets run. */
export function describeSources(policy) {
  const p = normal(policy);
  if (!p) return 'any AI source';
  const list = p.sources.filter((s) => s !== 'none').map((s) => (s === 'agent' && p.agents ? `${SOURCE_TEXT.agent} (${p.agents.join(', ') || 'none listed'})` : SOURCE_TEXT[s] ?? s));
  if (p.sources.includes('none')) list.push(list.length ? 'or no AI' : 'no AI only');
  return list.join(', ') || 'nothing';
}

/** The environment the review / security tools get, so they enforce the same rules themselves. */
export function policyEnv(policy) {
  const p = normal(policy);
  if (!p) return {};
  return {
    WRKR_AI_ALLOW: p.sources.filter((s) => s !== 'none').join(',') || 'none',
    ...(p.agents ? { WRKR_AI_AGENTS: p.agents.join(',') } : {}),
    // What is not allowed is not handed over either: a tool cannot fall back to a key it never sees.
    ...(!p.sources.includes('key') ? { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' } : {}),
    ...(!p.sources.includes('endpoint') ? { WRKR_AI_URL: '' } : {}),
  };
}

export const syncRequired = (policy) => !!policy?.sync?.required;

const SOURCE_TEXT = { agent: 'your coding agent', key: 'your own API key', endpoint: 'your own model endpoint', credits: 'the wrkr Cloud credits', none: 'running without AI' };
