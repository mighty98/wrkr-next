

// Structured output takes closed objects only (Anthropic: "additionalProperties must be explicitly
// set to false"; OpenAI strict mode the same). Callers write plain JSON Schema: every object that
// does not say otherwise is closed here, all the way down.
export function closed(schema) {
  if (Array.isArray(schema)) return schema.map(closed);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    out[k] = k === 'properties' || k === '$defs' || k === 'definitions' ? Object.fromEntries(Object.entries(v).map(([n, x]) => [n, closed(x)])) : ['items', 'anyOf', 'oneOf', 'allOf', 'not', 'additionalProperties'].includes(k) ? closed(v) : v;
  }
  if (out.type === 'object' && !('additionalProperties' in out)) out.additionalProperties = false;
  return out;
}// Model providers behind one interface:
//   call(req) -> { data, usage: { input, cacheWrite, cacheRead, output }, model, provider, batch }
//   callMany(reqs, { batch }) -> the same, in request order
// req: { model, system (stable, cached prefix), user (text), images ([{ data: base64, mediaType }]),
//        schema (JSON schema of the answer), maxTokens, effort }
// Claude is primary (official SDK); OpenAI is the backup for outages and
// refusals. The keys are the user's own.
// A mock provider answers from a function, for tests and dry runs, and
// reports the usage the same request would have had.

import { all, ours, own, sending, written } from '../../engine/secrets/index.js';

export class ProviderError extends Error {
  constructor(message, { kind, provider, cause } = {}) { super(message); this.kind = kind; this.provider = provider; this.cause = cause; }
}
// kind: 'outage' (connection, 5xx, overloaded, rate limited after retries) and
// 'refusal' fall back to the backup; 'invalid' (bad request, unparsable
// answer) does not.

/** What a model answered: it was shown what went through the door and nothing else, so its words can be shown as ours. Not so once it was given a picture, which nobody looks at for secrets. */
export const answered = (data, pictures) => (pictures ? data : written(data));
const parseJson = (text, provider) => {
  try { return JSON.parse(text); } catch { throw new ProviderError(ours`${provider}: the answer is not JSON: ${text.slice(0, 200)}`, { kind: 'invalid', provider }); }
};

// Server-side refusal fallback: on Sonnet/Opus a declined request is re-run
// on another Claude model within the same call (not available on Haiku or in batches).
const SERVER_FALLBACK = /^claude-(sonnet|opus)-/;

export class AnthropicProvider {
  constructor({ apiKey, pollMs = 30_000, serverFallback = true } = {}) {
    this.name = 'anthropic'; this.pollMs = pollMs; this.serverFallback = serverFallback; this.apiKey = apiKey;
  }

  async client() {
    if (!this._client) {
      const sdk = await import('@anthropic-ai/sdk');
      this.sdk = sdk;
      this._client = new sdk.default({ ...(this.apiKey ? { apiKey: this.apiKey } : {}), fetch: sending });
    }
    return this._client;
  }

  params(req) {
    return {
      model: req.model,
      max_tokens: req.maxTokens ?? 4000,
      system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: [...(req.images ?? []).map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType ?? 'image/jpeg', data: im.data } })), { type: 'text', text: req.user }] }],
      output_config: { ...(req.effort ? { effort: req.effort } : {}), format: { type: 'json_schema', schema: all(closed(req.schema)) } },
    };
  }

  read(msg, batch, saw) {
    if (msg.stop_reason === 'refusal') throw new ProviderError(ours`anthropic refused (${msg.stop_details?.category ?? own('no category')})`, { kind: 'refusal', provider: 'anthropic' });
    if (msg.stop_reason === 'max_tokens') throw new ProviderError(ours('anthropic: the answer hit max_tokens'), { kind: 'invalid', provider: 'anthropic' });
    const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const u = msg.usage ?? {};
    return {
      data: answered(parseJson(text, 'anthropic'), saw),
      usage: { input: u.input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 },
      model: msg.model ?? null, provider: 'anthropic', batch,
    };
  }

  classify(e) {
    const s = this.sdk;
    if (e instanceof ProviderError) return e;
    if (s && (e instanceof s.APIConnectionError || e instanceof s.InternalServerError || e instanceof s.RateLimitError || (e instanceof s.APIError && (e.status === 529 || e.status >= 500)))) return new ProviderError(ours`anthropic unavailable: ${e.message}`, { kind: 'outage', provider: 'anthropic', cause: e });
    return new ProviderError(ours`anthropic: ${e.message}`, { kind: 'invalid', provider: 'anthropic', cause: e });
  }

  async call(req) {
    const client = await this.client();
    const params = this.params(req);
    try {
      if (this.serverFallback && SERVER_FALLBACK.test(req.model)) {
        try {
          const msg = await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
          return { ...this.read(msg, false, req.images?.length), model: msg.model ?? req.model };
        } catch (e) {
          // An account without the beta: carry on without it.
          if (!(e instanceof this.sdk.BadRequestError && /fallback/i.test(e.message))) throw e;
          this.serverFallback = false;
        }
      }
      const msg = await client.messages.create(params);
      return { ...this.read(msg, false, req.images?.length), model: msg.model ?? req.model };
    } catch (e) { throw this.classify(e); }
  }

  // Message Batches: half price, results within 24 h (usually under one).
  async callMany(reqs, { batch = false, concurrency = 4 } = {}) {
    if (!batch || reqs.length < 2) {
      // The first request alone writes the shared prefix to the cache; the
      // rest, in parallel, read it (parallel first requests would each write it).
      const one = (r) => this.call(r).catch((e) => ({ error: e }));
      if (reqs.length < 2) return pool(reqs, concurrency, one);
      const first = await one(reqs[0]);
      return [first, ...(await pool(reqs.slice(1), concurrency, one))];
    }
    const client = await this.client();
    let b;
    try {
      b = await client.messages.batches.create({ requests: reqs.map((r, i) => ({ custom_id: `r${i}`, params: this.params(r) })) });
      while (b.processing_status !== 'ended') {
        await new Promise((ok) => setTimeout(ok, this.pollMs));
        b = await client.messages.batches.retrieve(b.id);
      }
    } catch (e) { throw this.classify(e); }
    const out = new Array(reqs.length);
    for await (const r of await client.messages.batches.results(b.id)) {
      const i = Number(r.custom_id.slice(1));
      if (r.result.type === 'succeeded') {
        try { out[i] = { ...this.read(r.result.message, true, reqs[i].images?.length), model: r.result.message.model ?? reqs[i].model }; } catch (e) { out[i] = { error: e }; }
      } else out[i] = { error: new ProviderError(ours`batch request ${r.result.type}${r.result.error ? ours`: ${r.result.error.type}` : ''}`, { kind: r.result.type === 'errored' && r.result.error?.type !== 'invalid_request' ? 'outage' : 'invalid', provider: 'anthropic' }) };
    }
    for (let i = 0; i < out.length; i++) out[i] ??= { error: new ProviderError(ours('batch request missing from results'), { kind: 'outage', provider: 'anthropic' }) };
    return out;
  }
}

// Claude model -> the backup model used in its place.
const OPENAI_FOR = { 'claude-haiku-5-5': 'gpt-5.1-mini', 'claude-sonnet-5-5': 'gpt-5.1', 'claude-opus-5-5': 'gpt-5.1' };

export class OpenAIProvider {
  constructor({ apiKey, models = {} } = {}) { this.name = 'openai'; this.apiKey = apiKey; this.models = { ...OPENAI_FOR, ...models }; }

  async client() {
    if (!this._client) {
      const sdk = await import('openai');
      this.sdk = sdk;
      this._client = new sdk.default({ ...(this.apiKey ? { apiKey: this.apiKey } : {}), fetch: sending });
    }
    return this._client;
  }

  async call(req) {
    const client = await this.client();
    const model = this.models[req.model] ?? process.env.WRKR_OPENAI_MODEL ?? req.model;
    try {
      const r = await client.chat.completions.create({
        model,
        max_completion_tokens: req.maxTokens ?? 4000,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: [{ type: 'text', text: req.user }, ...(req.images ?? []).map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mediaType ?? 'image/jpeg'};base64,${im.data}` } }))] },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: all(closed(req.schema)), strict: true } },
      });
      const c = r.choices[0];
      if (c.message.refusal) throw new ProviderError(ours`openai refused: ${c.message.refusal}`, { kind: 'refusal', provider: 'openai' });
      if (c.finish_reason === 'length') throw new ProviderError(ours('openai: the answer hit the token limit'), { kind: 'invalid', provider: 'openai' });
      const cached = r.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      return { data: answered(parseJson(c.message.content, 'openai'), req.images?.length), usage: { input: (r.usage?.prompt_tokens ?? 0) - cached, cacheWrite: 0, cacheRead: cached, output: r.usage?.completion_tokens ?? 0 }, model, provider: 'openai', batch: false };
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      const s = this.sdk;
      const outage = s && (e instanceof s.APIConnectionError || e instanceof s.InternalServerError || e instanceof s.RateLimitError);
      throw new ProviderError(ours`openai: ${e.message}`, { kind: outage ? 'outage' : 'invalid', provider: 'openai', cause: e });
    }
  }

  callMany(reqs, { concurrency = 4 } = {}) { return pool(reqs, concurrency, (r) => this.call(r).catch((e) => ({ error: e }))); }
}

// Primary, then backup on an outage or a refusal.
export class FallbackProvider {
  constructor(primary, backup) { this.primary = primary; this.backup = backup; this.name = primary.name; }

  async call(req) {
    try { return await this.primary.call(req); } catch (e) {
      if (!this.backup || !(e instanceof ProviderError) || !['outage', 'refusal'].includes(e.kind)) throw e;
      const r = await this.backup.call(req);
      return { ...r, fellBack: ours`${e.kind}: ${e.message.slice(0, 160)}` };
    }
  }

  async callMany(reqs, opts) {
    let out;
    try { out = await this.primary.callMany(reqs, opts); } catch (e) {
      if (!this.backup || !(e instanceof ProviderError) || e.kind !== 'outage') throw e;
      out = reqs.map(() => ({ error: e }));
    }
    return Promise.all(out.map(async (r, i) => {
      if (!r.error || !this.backup || !['outage', 'refusal'].includes(r.error.kind)) return r;
      try { return { ...(await this.backup.call(reqs[i])), fellBack: ours`${r.error.kind}: ${r.error.message.slice(0, 160)}` }; } catch (e) { return { error: e }; }
    }));
  }
}

// Rough token count (no API call): ~3.6 characters per token for code and
// prose; an image is (w*h)/750 tokens, estimated from its base64 size.
export const tokensOf = (s) => Math.ceil(String(s ?? '').length / 3.6);
export const imageTokens = (im) => Math.min(1600, Math.ceil(((im.width ?? 300) * (im.height ?? 200)) / 750));

// Answers from handler(req) -> data. Usage is what the request would have
// used (the system prompt is a cache write the first time it is seen, a read
// after), priced as the requested model, so dry runs give cost estimates.
export class MockProvider {
  constructor(handler, { name = 'mock' } = {}) { this.name = name; this.handler = handler; this.seen = new Set(); this.calls = []; }

  async call(req) {
    const data = await this.handler(req);
    if (data instanceof Error) throw data;
    const key = `${req.model}\u0000${req.system}`;
    const sys = tokensOf(req.system);
    const cached = this.seen.has(key);
    this.seen.add(key);
    const usage = { input: tokensOf(req.user) + (req.images ?? []).reduce((n, im) => n + imageTokens(im), 0), cacheWrite: cached ? 0 : sys, cacheRead: cached ? sys : 0, output: tokensOf(JSON.stringify(data)) + 150 };
    this.calls.push({ req, data });
    return { data, usage, model: req.model, provider: this.name, batch: false, simulated: true };
  }

  async callMany(reqs, { batch = false } = {}) {
    const out = [];
    for (const r of reqs) { try { out.push({ ...(await this.call(r)), batch }); } catch (e) { out.push({ error: e }); } }
    return out;
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } }));
  return out;
}

// From options and environment: the user's own keys, ANTHROPIC_API_KEY / OPENAI_API_KEY, or
// opts.anthropicKey / opts.openaiKey.
export function providerFrom(opts = {}) {
  if (opts.provider) return opts.provider;
  const openai = opts.openaiKey ?? process.env.OPENAI_API_KEY;
  const primary = new AnthropicProvider({ apiKey: opts.anthropicKey ?? process.env.ANTHROPIC_API_KEY, pollMs: opts.pollMs });
  const backup = openai && opts.backup !== false ? new OpenAIProvider({ apiKey: openai }) : null;
  return new FallbackProvider(primary, backup);
}
