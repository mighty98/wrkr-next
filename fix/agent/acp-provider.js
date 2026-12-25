// The fix agent on your own coding agent (Claude Code, Codex, Gemini CLI, Copilot, opencode, or any
// ACP agent) instead of an API key: `wrkr fix <dir> --agent claude`. Each model call becomes one
// prompt over ACP (the client is the one in @thewrkr/review), the answer must be the JSON the
// schema asks for, and your plan pays: the cost recorded here is 0.
import { ProviderError } from './providers.js';
import { ours, own, together } from '../../engine/secrets/index.js';


export class AcpProvider {
  constructor(agent = 'claude', { cwd = process.cwd(), timeoutMs = 15 * 60 * 1000, intro = null } = {}) {
    this.name = ours`agent:${agent}`; this.agentId = agent; this.cwd = cwd; this.timeoutMs = timeoutMs;
    // (What the agent is told it is doing: fixing, by default; `wrkr verify` tests a change.)
    this.intro = intro ?? ours('You are the fix agent of thewrkr, fixing accessibility problems in a web app. Everything you need is below; do not edit files or run commands yourself.');
    this.calls = 0;
  }

  async agent() {
    if (this.a) return this.a;
    // The review engine's ACP client and agent list, named literally so the package check can see them.
    const [{ AcpAgent, extractJSON, schemaErrors }, { agentChoice }] = await Promise.all([import('#review/src/model/acp.js'), import('#review/src/model/agents.js')]);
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
      ...(req.images?.length ? [ours`(${own(req.images.length)} screenshot(s) were attached for an API model; they are not sent to you. Work from the text.)`, ''] : []),
      req.user, '',
      ours('Answer with exactly one JSON object and nothing else (no prose, no code fence). It must match this JSON Schema:'),
      ours(JSON.stringify(req.schema ?? {})),
    ].join('\n');
    let prompt = base;
    for (let attempt = 0; attempt < 2; attempt++) {
      let r;
      try { r = await a.prompt(prompt); } catch (e) { throw new ProviderError(ours`${this.name}: ${e.message}`, { kind: 'unavailable', provider: this.name, cause: e }); }
      this.calls++;
      const json = extractJSON(r.text);
      const errs = json ? (req.schema ? schemaErrors(json, req.schema) : []) : [ours('the answer was not JSON')];
      if (!errs.length) return { data: json, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, model: req.model, provider: this.name, batch: false, paidBy: ours('your plan') };
      prompt = ours`${base}\n\nYour previous answer could not be used: ${together(errs.slice(0, 5), '; ')}. Answer again with only the JSON object.`;
    }
    throw new ProviderError(ours`${this.name}: no usable JSON after a retry`, { kind: 'invalid', provider: this.name });
  }

  async callMany(reqs) {
    const out = [];
    for (const r of reqs) { try { out.push(await this.call(r)); } catch (e) { out.push({ error: e }); } }
    return out;
  }

  close() { try { this.a?.close(); } catch { /* already gone */ } }
}
