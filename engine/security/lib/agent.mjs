// AI triage on your own coding agent (Claude Code, Codex, Gemini CLI, Copilot CLI, OpenCode,
// or any ACP agent via WRKR_AGENT_CMD): no key, your plan pays, $0 to the wrkr.
// The ACP client (acp.mjs) is shared word for word with @thewrkr/review; the agent may read
// files in the repository and nothing else (every edit and command is refused).

import { AcpAgent, extractJSON, findClaude, schemaErrors, splitCmd } from "./acp.mjs";

const KNOWN = {
  claude: { label: "Claude Code", cmd: ["npx", "-y", "@agentclientprotocol/claude-agent-acp@0.116.0"], env: () => { const exe = findClaude(); return exe ? { CLAUDE_CODE_EXECUTABLE: exe } : {}; } },
  codex: { label: "Codex", cmd: ["npx", "-y", "@agentclientprotocol/codex-acp@2.13.0"] },
  gemini: { label: "Gemini CLI", cmd: ["gemini", "--acp"] },
  copilot: { label: "GitHub Copilot CLI", cmd: ["copilot", "--acp"] },
  opencode: { label: "OpenCode", cmd: ["opencode", "acp"] },
};

/** --agent <name> / WRKR_AGENT, or WRKR_AGENT_CMD for any ACP agent; null when none is asked for. */
export function agentChoice(name = process.env.WRKR_AGENT) {
  if (process.env.WRKR_AGENT_CMD) return { id: "custom", label: "your agent", cmd: splitCmd(process.env.WRKR_AGENT_CMD), env: {} };
  if (!name) return null;
  const k = KNOWN[name];
  if (!k) throw new Error(`unknown agent "${name}" (known: ${Object.keys(KNOWN).join(", ")}; or set WRKR_AGENT_CMD to any ACP agent's command)`);
  return { id: name, label: k.label, cmd: k.cmd, env: k.env ? k.env() : {} };
}

export class AgentJudge {
  constructor(choice, { cwd, timeoutMs = 10 * 60 * 1000 } = {}) {
    this.choice = choice;
    this.agent = new AcpAgent(choice, { cwd, timeoutMs });
  }

  /** One JSON answer that matches `schema`; one retry that names what was wrong. */
  async json(prompt, schema) {
    const base = `${prompt}\n\nAnswer with exactly one JSON object and nothing else (no prose, no code fence). It must match this JSON Schema:\n${JSON.stringify(schema)}`;
    let p = base;
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.agent.prompt(p);
      const j = extractJSON(r.text);
      const errs = j ? schemaErrors(j, schema) : ["the answer was not JSON"];
      if (!errs.length) return { json: j, model: r.model || null, usage: r.usage || null };
      p = `${base}\n\nYour previous answer could not be used: ${errs.slice(0, 5).join("; ")}. Answer again with only the JSON object.`;
    }
    return { json: null, model: this.agent.model };
  }

  close() {
    this.agent.close();
  }
}
