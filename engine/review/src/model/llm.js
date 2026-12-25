// Claude calls with exact cost accounting. Texts are looked at for secrets first, pictures are not: every way out of here, a client's fetch or a coding
// agent's line, takes them out first (engine/secrets). Every call records tokens (incl.
// cache reads/writes) and dollars, so each review reports what it cost.
import { allows, agentAllowed, requireAllowed } from './ai-policy.js';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import Anthropic from '@anthropic-ai/sdk';
import { all, counting, ours, own, sending, written, together } from '../../../secrets/index.js';
import { isQuestion } from '../../../secrets/judge.js';
import { AcpAgent, extractJSON, schemaErrors } from './acp.js';
import { agentChoice, KNOWN, loginCommand, showCmd } from './agents.js';

// $ per million tokens. cache_write = 5-minute cache write (1.25x input).
// Haiku 5.5 cache rates are not in our price sheet; 0.1x / 1.25x input assumed.
export const PRICES = {
  'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  'claude-opus-4-5': { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  'claude-opus-4-5-20251101': { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
};

export const DEFAULT_MODELS = {
  ask: process.env.WRKR_MODEL || 'claude-haiku-5-5',      // who reads
  judge: process.env.WRKR_JUDGE_MODEL || process.env.WRKR_MODEL || 'claude-haiku-5-5', // who settles the suspicions, and tells the summary
  talk: process.env.WRKR_TALK_MODEL || 'claude-opus-5-5', // explaining, answering and fixing one finding
};

export function costOf(model, u) {
  const p = PRICES[model] || PRICES['claude-opus-5-5'];
  return ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output
    + (u.cache_read_input_tokens || 0) * p.cache_read + (u.cache_creation_input_tokens || 0) * p.cache_write) / 1e6;
}

export class Ledger {
  constructor() { this.calls = []; }
  add(entry) {
    this.calls.push(entry);
    const log = process.env.WRKR_SPEND_LOG;
    if (log) { try { fs.appendFileSync(log, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n'); } catch { /* best effort */ } }
  }
  get total() { return this.calls.reduce((s, c) => s + c.usd, 0); }
  summary() {
    const t = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
    for (const c of this.calls) { t.input += c.input; t.output += c.output; t.cache_read += c.cache_read; t.cache_write += c.cache_write; }
    return { total_usd: round(this.total), tokens: t, calls: this.calls.map((c) => ({ ...c, usd: round(c.usd) })) };
  }
}

function round(x) { return Math.round(x * 1e5) / 1e5; }

let client = null;
/** Forget the cached client (the library calls this when it changes the key or endpoint). */
export function resetClient() { client = null; }
/** Calls go to this address, with its own key (WRKR_AI_KEY), until resetClient. */
export function useEndpoint(url) { client = new Anthropic({ baseURL: url, apiKey: process.env.WRKR_AI_KEY || 'none', maxRetries: 4, timeout: 15 * 60 * 1000, fetch: sending }); }
export function getClient() {
  // Never a key or endpoint the AI policy rules out, whatever path got here.
  requireAllowed(process.env.ANTHROPIC_BASE_URL ? 'endpoint' : 'key');
  if (!client) client = new Anthropic({ maxRetries: 4, timeout: 15 * 60 * 1000, fetch: sending });
  return client;
}

export function hasKey() {
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) && allows(process.env.ANTHROPIC_BASE_URL ? 'endpoint' : 'key');
}

// ---- Who runs the AI: your own coding agent (ACP), your own key, or nobody.
// An agent named with --agent / WRKR_AGENT / WRKR_AGENT_CMD wins over a key,
// because the user asked for it by name.
export function agentMode() {
  const id = process.env.WRKR_AGENT || (process.env.WRKR_AGENT_CMD ? 'custom' : null);
  return !!id && agentAllowed(id);
}
export function hasAI() { return agentMode() || hasKey(); }

/** One line for people: what will run the AI for this review. */
export function aiSource() {
  if (agentMode()) { const c = agentChoice(); return { mode: 'agent', id: c.id, label: c.label, text: `${c.id === 'custom' ? 'Your agent' : c.label} on this computer (your own plan pays; no API key)` }; }
  if (hasKey()) return { mode: 'key', text: 'your Anthropic API key' };
  return { mode: 'none', text: 'no AI: static checks only (sign in to a coding agent: `wrkr ai`, or set ANTHROPIC_API_KEY)' };
}

// One agent process per repository, so reviews of different repos can run at
// the same time. The repo of the review in progress travels with its async work.
const agentRepo = new AsyncLocalStorage();
const agents = new Map();
/** The repository the agent works in (it may read files there, nothing else). */
export function setAgentCwd(dir) { if (dir) agentRepo.enterWith(path.resolve(dir)); }
export function closeAgent() { for (const a of agents.values()) a.close(); agents.clear(); }
function theAgent() {
  const cwd = agentRepo.getStore() || process.cwd();
  requireAllowed('agent', process.env.WRKR_AGENT || (process.env.WRKR_AGENT_CMD ? 'custom' : null));
  if (!agents.has(cwd)) agents.set(cwd, new AcpAgent(agentChoice(), { cwd, timeoutMs: Number(process.env.WRKR_AGENT_TIMEOUT_MS) || 15 * 60 * 1000 }));
  return agents.get(cwd);
}

/** A question to a model: what it costs to ask first which texts may be shown is written down with it. */
const asked = (ledger, fn) => { const t0 = Date.now(); return counting(({ model, usage }) => ledger.add({ stage: 'texts', model, ...usage, usd: costOf(model, { input_tokens: usage.input, output_tokens: usage.output, cache_read_input_tokens: usage.cache_read, cache_creation_input_tokens: usage.cache_write }), ms: Date.now() - t0 }), fn); };

/** What a model answered with a key. It was shown what went through the door and nothing else, so its words can be shown as ours; not so once it was given a picture, which nobody looks at for secrets. */
function answered(text, saw) {
  let json;
  try { json = JSON.parse(text); } catch { return { json: null, raw: text }; }
  return saw ? { json } : { json: written(json), ours: true };
}
const picturesOf = (content) => (Array.isArray(content) ? content.filter((c) => c?.type === 'image') : []);
/** Text for an agent; each picture is named where it stood, and goes along beside the text. */
function asText(content, seen = { n: 0 }) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text : c?.type === 'image' ? ours`[picture ${own(++seen.n)}]` : '')).join('\n\n');
  return '';
}

/** Can whoever answers be shown a picture? With a key, yes; a coding agent says so itself. */
export async function takesPictures() { return agentMode() ? theAgent().takesPictures() : hasKey(); }
/** A question with a picture for somebody who cannot take one: said, never asked without it. */
const noPictures = (who) => Object.assign(new Error(`${who} cannot be shown a picture, so this was not asked.`), { noPictures: true });
/** An address of one's own refused a question that had a picture. Whether the picture was the reason, only its own words can say. */
async function withPictures(user, call) {
  try { return await call(); } catch (e) { if (e?.status === 400 && process.env.ANTHROPIC_BASE_URL && picturesOf(user).length) throw Object.assign(new Error(`The AI at your own address refused a question with a picture: ${String(e.message || e).slice(0, 300)}`), { cause: e }); throw e; }
}

/**
 * The same structured call, run on the user's own agent over ACP. The agent
 * gets the whole conversation as one prompt and must answer with JSON that
 * matches the schema; a bad answer gets one retry that names what was wrong.
 * Cost is 0 to us and recorded as "paid by your plan".
 */
export async function agentJSON({ ledger, stage, system, messages, schema, model, reads = false }) {
  const a = theAgent(), pictures = messages.flatMap((m) => picturesOf(m.content)), seen = { n: 0 };
  if (pictures.length && !await a.takesPictures()) throw noPictures(a.choice.label);
  const answerRule = ['Answer with exactly one JSON object and nothing else (no prose, no code fence). It must match this JSON Schema:', JSON.stringify(schema)].join('\n');
  const convo = messages.map((m, i) => (messages.length === 1 ? asText(m.content, seen)
    : ours`### ${own(m.role === 'assistant' ? 'YOUR EARLIER ANSWER' : i === 0 ? 'TASK' : 'FOLLOW-UP')}\n${asText(m.content, seen)}`)).join('\n\n');
  const base = [ours(`You are running as a code reviewer for thewrkr. ${reads ? 'You may read and search the files of this project; do not edit anything or run commands.' : 'Everything you need is below; do not edit files or run commands.'}`), '', ...system, '', convo, '', answerRule].join('\n');
  ours(answerRule);
  // the same size of model as with a key, by the name agents give it; what the person set themselves comes first
  const size = process.env.WRKR_AGENT_MODEL || /haiku|sonnet|opus/.exec(model || '')?.[0];
  let prompt = base;
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now();
    let r;
    try {
      // (the question which texts may be shown has none in it)
      r = await a[isQuestion(system[0]) ? 'session' : 'prompt'](prompt, { ...(size ? { model: size } : {}), pictures });
    } catch (e) {
      const msg = friendlyAgentError(a, e);
      ledger.add({ stage, model: `agent:${a.choice.id}`, input: 0, output: 0, cache_read: 0, cache_write: 0, usd: 0, paid_by: 'your plan', ms: Date.now() - t0, error: msg });
      throw Object.assign(new Error(msg), { agentFailed: true });
    }
    const json = extractJSON(r.text);
    const errs = json ? schemaErrors(json, schema) : ['the answer was not JSON'];
    ledger.add({ stage, model: `agent:${a.choice.id}`, input: r.usage?.inputTokens || 0, output: r.usage?.outputTokens || 0, cache_read: 0, cache_write: 0, usd: 0, paid_by: 'your plan', ms: r.ms, stop: r.stopReason, ...(r.model ? { agent_model: r.model } : {}), ...(r.tools ? { tool_calls: r.tools } : {}), ...(errs.length ? { problem: errs.slice(0, 3).join('; ') } : {}) });
    if (!errs.length) return { json, assistant: [{ type: 'text', text: JSON.stringify(json) }] };
    if (json === null && looksLikeAgentRefusal(r.text)) throw Object.assign(new Error(`${a.choice.label} said: ${r.text.trim().slice(0, 300)}`), { agentFailed: true });
    const again = ours`Your previous answer could not be used: ${together(errs.slice(0, 5), '; ')}. Answer again with only the JSON object.`;
    prompt = `${base}\n\n${again}`;
  }
  return { json: null, assistant: [] };
}

function looksLikeAgentRefusal(t) { return /not authori[sz]ed|log ?in|sign ?in|authenticat|quota|rate limit|subscription/i.test(t || ''); }

export function friendlyAgentError(a, e) {
  const m = String(e?.message || e);
  const label = a.choice.label;
  if (/auth/i.test(m)) {
    const k = KNOWN[a.choice.id];
    const cmd = k ? loginCommand({ id: a.choice.id, where: k.find() }) : null;
    return `${label} is installed but not signed in: ${k ? `run \`wrkr ai signin ${a.choice.id}\`${cmd ? ` (or \`${showCmd(cmd)}\`)` : ''}` : 'sign in to it the usual way'}, then try again.`;
  }
  if (/ENOENT|not recognized|not found/i.test(m)) return `${label} could not be started. Is it installed? (${m.slice(0, 160)})`;
  return `${label}: ${m.slice(0, 300)}`;
}

/**
 * One structured call. `system` is an array of text blocks; the last stable
 * block gets a cache breakpoint so repeated units in a PR reuse it. `user` is text, or a list of
 * { type: 'text', text } and { type: 'image', source: { type: 'base64', media_type, data } }; where nobody can take a
 * picture the call fails with `noPictures`.
 */
export async function callJSON({ ledger, stage, model, system, user, schema, effort = 'medium', maxTokens = 32000 }) {
  all(schema);
  if (agentMode()) return agentJSON({ ledger, stage, system, messages: [{ role: 'user', content: user }], schema, model });
  const c = getClient();
  const sys = system.map((text, i) => ({ type: 'text', text, ...(i === system.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }));
  const params = {
    model,
    max_tokens: maxTokens,
    system: sys,
    messages: [{ role: 'user', content: user }],
    output_config: { effort, format: { type: 'json_schema', schema } },
  };
  // Haiku 5.5 does not take server-side fallbacks; the Opus/Sonnet 5.5 line does.
  const useFallback = /^claude-(opus|sonnet)-5-5/.test(model) && process.env.WRKR_NO_FALLBACK !== '1';
  const t0 = Date.now();
  let msg;
  if (useFallback) {
    msg = await asked(ledger, () => withPictures(user, () => c.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }).finalMessage()));
  } else {
    msg = await asked(ledger, () => withPictures(user, () => c.messages.stream(params).finalMessage()));
  }
  const u = msg.usage || {};
  const servedBy = msg.model || model;
  const usd = costOf(servedBy, u);
  ledger.add({ stage, model: servedBy, input: u.input_tokens || 0, output: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0, cache_write: u.cache_creation_input_tokens || 0, usd, ms: Date.now() - t0, stop: msg.stop_reason });
  if (msg.stop_reason === 'refusal') return { json: null, refused: true };
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return answered(text, picturesOf(user).length);
}

/**
 * One structured answer from a reader who may look things up first. `run(name, input)` answers a lookup in words.
 * After `turns` rounds of lookups the answer is due.
 */
export async function lookJSON({ ledger, stage, model, system, user, schema, tools, run, effort = 'medium', maxTokens = 16000, turns = 8 }) {
  all(schema);
  // an agent has its own way to read the project it works in
  if (agentMode()) return agentJSON({ ledger, stage, system, messages: [{ role: 'user', content: user }], schema, model, reads: true });
  const c = getClient(), sys = system.map((text, i) => ({ type: 'text', text, ...(i === system.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }));
  const messages = [{ role: 'user', content: typeof user === 'string' ? [{ type: 'text', text: user }] : [...user] }];
  let looked = 0;
  for (let turn = 0; ; turn++) {
    // what was said so far is read from the cache on the next turn
    const last = messages.at(-1).content.at(-1), t0 = Date.now();
    last.cache_control = { type: 'ephemeral' };
    const msg = await asked(ledger, () => withPictures(user, () => c.messages.stream({ model, max_tokens: maxTokens, system: sys, messages, tools, ...(turn >= turns ? { tool_choice: { type: 'none' } } : {}), output_config: { effort, format: { type: 'json_schema', schema } } }).finalMessage()));
    delete last.cache_control;
    const u = msg.usage || {};
    ledger.add({ stage, model: msg.model || model, input: u.input_tokens || 0, output: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0, cache_write: u.cache_creation_input_tokens || 0, usd: costOf(msg.model || model, u), ms: Date.now() - t0, stop: msg.stop_reason });
    if (msg.stop_reason === 'refusal') return { json: null, refused: true, looked };
    const calls = msg.content.filter((b) => b.type === 'tool_use');
    if (msg.stop_reason !== 'tool_use' || !calls.length) {
      const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      return { ...answered(text, picturesOf(user).length), looked };
    }
    looked += calls.length;
    messages.push({ role: 'assistant', content: msg.content });
    const answers = await Promise.all(calls.map(async (b) => {
      try { return { type: 'tool_result', tool_use_id: b.id, content: String(await run(b.name, b.input ?? {})).slice(0, 16000) }; } catch (e) { return { type: 'tool_result', tool_use_id: b.id, is_error: true, content: String(e?.message || e).slice(0, 300) }; }
    }));
    messages.push({ role: 'user', content: [...answers, ...(turn + 1 >= turns ? [{ type: 'text', text: ours('That was the last lookup. Decide with what you have seen.') }] : [])] });
  }
}
