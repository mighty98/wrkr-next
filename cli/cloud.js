// The wrkr Cloud client: every wrkr tool can run in the Cloud (history kept, cheaper than your own
// runner) when WRKR_API_KEY is set. The endpoint contract is docs/MCP.md ("Cloud API"); this
// client implements the client half of it and nothing more. Server behaviour is not assumed
// beyond that contract: an answer outside it is reported as it came, never guessed around.
//
//   POST {base}/v1/runs            {tool, input, client}  -> 202 {id, status, ...}
//   GET  {base}/v1/runs/:id        -> {id, status: queued|running|done|failed, result?, error?, reportUrl?, usage?}
//   GET  {base}/v1/findings/:id    -> {finding}
//   POST {base}/v1/findings/:id/fix {input} -> {id, status, ...} (a run, polled the same way)
//
// Auth: "Authorization: Bearer <WRKR_API_KEY>". Errors: {error: {code, message}} with an HTTP status.

import { cloudAuth, DEFAULT_API } from './credentials.js';
export { DEFAULT_API };

export class CloudError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// A key (WRKR_API_KEY, for CI) or the token of `wrkr login`.
export function cloudConfig(env = process.env) {
  const a = cloudAuth(env);
  return { key: a.key, base: a.base, via: a.via, org: a.org };
}

export class Cloud {
  // fetch, sleep and now are injectable for tests.
  constructor({ key, base = DEFAULT_API, client = { name: 'wrkr-mcp', version: '0' }, fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() } = {}) {
    if (!key) throw new Error('the wrkr Cloud needs WRKR_API_KEY');
    Object.assign(this, { key, base: base.replace(/\/+$/, ''), client, fetch, sleep, now });
  }

  async request(method, path, body, extraHeaders = {}) {
    let res;
    try {
      res = await this.fetch(`${this.base}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.key}`, accept: 'application/json', ...(body !== undefined && { 'content-type': 'application/json' }), 'user-agent': `${this.client.name}/${this.client.version}`, ...extraHeaders },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new CloudError(0, 'unreachable', `the wrkr Cloud (${this.base}) could not be reached: ${e.message ?? e}`);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON: reported below */ }
    if (!res.ok) {
      const code = data?.error?.code ?? data?.code ?? (typeof data?.error === 'string' ? data.error : null) ?? `http_${res.status}`;
      const why = data?.error?.message ?? data?.detail ?? data?.title ?? data?.message ?? (text.slice(0, 200) || res.statusText);
      throw new CloudError(res.status, code, `${HINTS[res.status] ? `${HINTS[res.status]} ` : ''}(${res.status} ${code}: ${why})`);
    }
    if (data === null || typeof data !== 'object') throw new CloudError(res.status, 'bad_response', `the wrkr Cloud answered ${method} ${path} with something that is not JSON`);
    return data;
  }

  // Start a run and wait for it (up to timeoutMs). A run still going at the deadline is returned
  // as it stands (status queued/running), with its id, so the caller can look again.
  async run(tool, input, { timeoutMs = 10 * 60_000, pollMs = 2000 } = {}) {
    const started = await this.request('POST', '/v1/runs', { tool, input, client: this.client });
    return this.wait(started, { timeoutMs, pollMs });
  }

  async wait(run, { timeoutMs = 10 * 60_000, pollMs = 2000 } = {}) {
    if (!run.id) throw new CloudError(0, 'bad_response', 'the wrkr Cloud started a run without an id');
    const deadline = this.now() + timeoutMs;
    let r = run;
    while (r.status === 'queued' || r.status === 'running') {
      if (this.now() >= deadline) return r;
      await this.sleep(r.pollAfterMs ?? pollMs);
      r = await this.request('GET', `/v1/runs/${encodeURIComponent(run.id)}`);
    }
    if (r.status !== 'done' && r.status !== 'failed') throw new CloudError(0, 'bad_response', `the wrkr Cloud answered run ${run.id} with status "${r.status}"`);
    return r;
  }

  get(path) { return this.request('GET', path); }
  post(path, body, headers) { return this.request('POST', path, body, headers); }

  finding(id) { return this.request('GET', `/v1/findings/${encodeURIComponent(id)}`); }

  async fix(id, input, opts) {
    const started = await this.request('POST', `/v1/findings/${encodeURIComponent(id)}/fix`, { input, client: this.client });
    return this.wait(started, opts);
  }
}

const HINTS = {
  401: 'WRKR_API_KEY was refused: check the key in your wrkr Cloud account.',
  402: 'This run needs a wrkr Cloud plan or more credit (see your wrkr Cloud account).',
  403: 'This key may not run that here.',
  429: 'Too many runs at once: wait a little and try again.',
};
