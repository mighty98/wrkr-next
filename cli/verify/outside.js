// Other people's servers. The wrkr presses every button of an app it started itself, twice, on two versions. When that
// app talks to a server elsewhere (a hosted API, a payment provider, perhaps production), nothing that would change
// data there may leave this machine. What it reads there is fetched once and given to both versions, so that data
// that moves meanwhile is not taken for a difference.

/** A server on this machine: the user's own, started for development. */
export const near = (host) => /^(localhost|.+\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|::1)$/i.test(host);

// A GraphQL document that holds only queries, as its grammar has it: operations and fragments, no `mutation` or
// `subscription` at the top level.
function onlyQueries(doc) {
  let depth = 0, word = '';
  const text = doc.replace(/"""[^]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*/g, ' '), top = [];
  for (const ch of `${text} `) {
    if (depth === 0 && /\w/.test(ch)) { word += ch; continue; }
    if (word) { top.push(word); word = ''; }
    if ('{([)]}'.includes(ch)) depth += '{(['.includes(ch) ? 1 : -1;
  }
  return depth === 0 && /\S/.test(text) && !top.includes('mutation') && !top.includes('subscription');
}

/** Does this request only read? GET and its kin, and GraphQL queries, which are sent as POST. */
export function reads(method, body) {
  if (/^(GET|HEAD|OPTIONS)$/i.test(method)) return true;
  if (!/^POST$/i.test(method) || !body) return false;
  try {
    const l = [JSON.parse(body)].flat();
    return l.length > 0 && l.every((x) => typeof x?.query === 'string' && onlyQueries(x.query));
  } catch { return false; }
}

const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
/** A held request in words that are the same for the same request: `POST api.example.com/users {"name":"A"}`. */
function said(method, url, body) {
  const u = new URL(url);
  let text = body ?? '';
  try { text = JSON.stringify(sorted(JSON.parse(text))); } catch { /* not JSON: as it is, but for the random line between the parts of a form */ text = text.replace(/-{4,}\w*(Boundary|formdata)\w*(--)?/gi, '--').replace(/\s+/g, ' '); }
  return `${method} ${u.host}${u.pathname}${u.search} ${text}`.trim().slice(0, 600);
}

const KEEP_MS = 20_000;

export class Outside {
  constructor() { this.sent = new WeakMap(); this.answers = new Map(); this.held = new Map(); this.asked = new Set(); }

  /** Stand between a browser context and every server that is not on this machine. `own`: the app's address. */
  async guard(context, own) {
    const mine = [];
    this.sent.set(context, mine);
    await context.route((url) => /^https?:$/.test(url.protocol) && url.origin !== own && !near(url.hostname), async (route) => {
      const rq = route.request(), method = rq.method(), body = rq.postData();
      try {
        if (!reads(method, body)) {
          const text = said(method, rq.url(), body), host = new URL(rq.url()).host;
          mine.push(text);
          this.held.set(host, [...(this.held.get(host) ?? []), text.split(/[ ?]/).slice(0, 2).join(' ')]);
          return await route.abort('blockedbyclient');
        }
        if (!/^(xhr|fetch)$/.test(rq.resourceType())) return await route.continue();
        this.asked.add(new URL(rq.url()).host);
        const a = await this.answer(route, rq, method, body);
        const headers = { ...a.headers }, from = rq.headers().origin;
        // a server that names the page it answers names the other version's
        if (from && headers['access-control-allow-origin'] === a.from) headers['access-control-allow-origin'] = from;
        await route.fulfill({ status: a.status, headers, body: a.body });
      } catch { await route.abort('failed').catch(() => {}); }
    });
    // a socket may listen; what the page says into it stays here
    await context.routeWebSocket((url) => !near(new URL(url).hostname) && new URL(url).host !== new URL(own).host, (ws) => {
      const u = new URL(ws.url()), say = `SEND ${u.host}${u.pathname}`;
      ws.connectToServer();
      ws.onMessage(() => { mine.push(say); this.held.set(u.host, [...(this.held.get(u.host) ?? []), say]); });
    });
  }

  /** The answer to a question asked before is the one given then; a server in trouble is asked again. */
  answer(route, rq, method, body) {
    const h = rq.headers(), key = JSON.stringify([method, rq.url(), h.authorization ?? '', h.cookie ?? '', h.accept ?? '', body ?? '']);
    if (!this.answers.has(key)) {
      const got = route.fetch({ timeout: KEEP_MS }).then(async (r) => {
        const headers = r.headers();
        for (const k of ['content-encoding', 'content-length', 'transfer-encoding']) delete headers[k];   // the body is unpacked already
        if (r.status() >= 500 || r.status() === 429) this.answers.delete(key);
        return { status: r.status(), headers, body: await r.body(), from: h.origin };
      });
      got.catch(() => this.answers.delete(key));
      this.answers.set(key, got);
    }
    return this.answers.get(key);
  }

  /** What the user should know, or null. */
  note() {
    if (!this.held.size) return null;
    const n = [...this.held.values()].flat().length, some = [...new Set([...this.held.values()].flat())].slice(0, 4);
    return `Your app talks to ${[...this.held.keys()].join(', ')}. ${n === 1 ? 'One request that does more than read was' : `${n} requests that do more than read were`} not sent (${some.join(', ')}). What only shows after such a request goes through was not checked.`;
  }
}
