// The fix agent on your own coding agent (Claude Code, Codex, Gemini CLI, Copilot, opencode, or any
// ACP agent) instead of an API key: `wrkr fix <dir> --agent claude`. Each model call becomes one
// prompt over ACP (the client is the one in @thewrkr/review), the answer must be the JSON the
// schema asks for, and your plan pays: the cost recorded here is 0.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { ProviderError } from './providers.js';

async function reviewModule(file) {
  const require = createRequire(import.meta.url);
  let dir;
  try { dir = dirname(require.resolve('@thewrkr/review/package.json')); } catch { throw new ProviderError('the fix agent on a coding agent needs @thewrkr/review (it comes with the wrkr; reinstall it)', { kind: 'invalid', provider: 'agent' }); }
  const p = join(dir, 'src', file);
  if (!existsSync(p)) throw new ProviderError(`@thewrkr/review has no src/${file}; update it`, { kind: 'invalid', provider: 'agent' });
  return import(pathToFileURL(p).href);
}

export class AcpProvider {
  constructor(agent = 'claude', { cwd = process.cwd(), timeoutMs = 15 * 60 * 1000, intro = null } = {}) {
    this.name = `agent:${agent}`; this.agentId = agent; this.cwd = cwd; this.timeoutMs = timeoutMs;
    // (What the agent is told it is doing: fixing, by default; `wrkr verify` tests a change.)
    this.intro = intro ?? 'You are the fix agent of thewrkr, fixing accessibility problems in a web app. Everything you need is below; do not edit files or run commands yourself.';
    this.byok = true; this.calls = 0;
  }

  async agent() {
    if (this.a) return this.a;
    const [{ AcpAgent, extractJSON, schemaErrors }, { agentChoice }] = await Promise.all([reviewModule('acp.js'), reviewModule('agents.js')]);
    this.tools = { extractJSON, schemaErrors };
    this.a = new AcpAgent(agentChoice(this.agentId), { cwd: this.cwd, timeoutMs: this.timeoutMs });
    return this.a;
  }

  async call(req) {
    const a = await this.agent();
    const { extractJSON, schemaErrors } = this.tools;
    const base = [
      this.intro,
      '', req.system, '',
      ...(req.images?.length ? [`(${req.images.length} screenshot(s) were attached for an API model; they are not sent to you. Work from the text.)`, ''] : []),
      req.user, '',
      'Answer with exactly one JSON object and nothing else (no prose, no code fence). It must match this JSON Schema:',
      JSON.stringify(req.schema ?? {}),
    ].join('\n');
    let prompt = base;
    for (let attempt = 0; attempt < 2; attempt++) {
      let r;
      try { r = await a.prompt(prompt); } catch (e) { throw new ProviderError(`${this.name}: ${e.message}`, { kind: 'unavailable', provider: this.name, cause: e }); }
      this.calls++;
      const json = extractJSON(r.text);
      const errs = json ? (req.schema ? schemaErrors(json, req.schema) : []) : ['the answer was not JSON'];
      if (!errs.length) return { data: json, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, model: req.model, provider: this.name, batch: false, paidBy: 'your plan' };
      prompt = `${base}\n\nYour previous answer could not be used: ${errs.slice(0, 5).join('; ')}. Answer again with only the JSON object.`;
    }
    throw new ProviderError(`${this.name}: no usable JSON after a retry`, { kind: 'invalid', provider: this.name });
  }

  async callMany(reqs) {
    const out = [];
    for (const r of reqs) { try { out.push(await this.call(r)); } catch (e) { out.push({ error: e }); } }
    return out;
  }

  close() { try { this.a?.close(); } catch { /* already gone */ } }
}
