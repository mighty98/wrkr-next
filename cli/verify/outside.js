// Other people's servers. The wrkr presses every button of an app it started itself, twice, on two versions. When that
// app talks to a server elsewhere (a hosted API, a payment provider, perhaps production), nothing that would change
// data there may leave this machine. What each version tried to send is kept and compared instead. What it reads
// there is fetched once and given to both versions, so that data that moves meanwhile is not taken for a difference.

import { blankText } from './own-address.js';

/** A server on this machine: the user's own, started for development. */
const NEAR = /^(localhost|.+\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\]|::1)$/i;
export const near = (host) => NEAR.test(host);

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
function said(method, url, body, host, own = (t) => t) {
  const u = new URL(url);
  let text = body ?? '';
  try { text = JSON.stringify(sorted(JSON.parse(text))); } catch { /* not JSON: as it is, but for the random line between the parts of a form */ text = text.replace(/-{4,}\w*(Boundary|formdata)\w*(--)?/gi, '--').replace(/\s+/g, ' '); }
  return own(`${method} ${host}${u.pathname}${u.search} ${text}`.trim()).slice(0, 600);
}

/** What to write into .wrkr.yml so that these may be written to. */
export const allowing = (addresses) => `If both versions may change data there, say so in .wrkr.yml: verify: { may_write: [${addresses.map((a) => `"${a}"`).join(', ')}] }`;

const KEEP_MS = 20_000;

export class Outside {
  /**
   * mayWrite: servers on this machine that may be changed though both versions use them ('http://localhost:3999'), as the
   * one they belong to has allowed.
   */
  constructor({ mayWrite = [] } = {}) {
    this.may = new Set(mayWrite.flatMap((a) => { try { const u = new URL(a); return near(u.hostname) && u.port ? [Number(u.port)] : []; } catch { return []; } }));
    this.sent = new WeakMap(); this.answers = new Map(); this.held = new Map(); this.beside = new Set(); this.asked = new Set(); this.runs = new Map(); this.ready = null; this.why = null;
  }
  /** May the place that `shared` (data.js) names be written to? */
  allows(place) { const port = /^localhost:(\d+)$/.exec(place)?.[1]; return !!port && this.may.has(Number(port)); }

  /**
   * Stand between a browser context and every server that is not the app's own. app: the app's address. own: the wrkr
   * started it itself, and nobody else's data is behind it. Another server on this machine is its own when the app runs
   * it (runs: app -> the ports it listens on); any other is one place for both versions, and somebody's.
   */
  async guard(context, app, { own = true } = {}) {
    const mine = [], port = (url) => Number(url.port || (/^(https|wss):$/.test(url.protocol) ? 443 : 80));
    const theirs = (url) => !(near(url.hostname) && this.may.has(port(url))) && !(own && (url.origin === app || (near(url.hostname) && this.runs.get(app)?.has(port(url)))));
    if (!own) this.asked.add('app');
    this.sent.set(context, mine);
    await context.route((url) => /^https?:$/.test(url.protocol) && theirs(url), async (route) => {
      const rq = route.request(), method = rq.method(), body = rq.postData(), to = new URL(rq.url()), home = to.origin === app;
      try {
        // (which servers here are its own may not be known yet)
        if (near(to.hostname) && !home && this.ready) { await this.ready; if (!theirs(to)) return await route.continue(); }
        if (!reads(method, body)) {
          if (!home && near(to.hostname)) this.beside.add(`${to.protocol}//localhost:${port(to)}`);
          const host = home ? 'app' : to.host, text = said(method, rq.url(), body, host, (t) => blankText(t, app));   // two versions have two addresses, and name them
          mine.push(text);
          this.held.set(host, [...(this.held.get(host) ?? []), text.split(/[ ?]/).slice(0, 2).join(' ')]);
          return await route.abort('blockedbyclient');
        }
        if (home || near(to.hostname) || !/^(xhr|fetch)$/.test(rq.resourceType())) return await route.continue();
        this.asked.add(new URL(rq.url()).host);
        const a = await this.answer(route, rq, method, body);
        const headers = { ...a.headers }, from = rq.headers().origin;
        // a server that names the page it answers names the other version's
        if (from && headers['access-control-allow-origin'] === a.from) headers['access-control-allow-origin'] = from;
        await route.fulfill({ status: a.status, headers, body: a.body });
      } catch { await route.abort('failed').catch(() => {}); }
    });
    // A socket may listen; what the page says into it stays here. The page's own sockets are used, and only their `send`
    // is looked at: one put in their place hands messages on in its own time, and an app that gets them late or in
    // another order does what it does in no browser.
    await context.exposeBinding('__wrkrHeldBack', ({ page }, url) => {
      const u = new URL(url), host = u.host === new URL(app).host ? 'app' : u.host, say = `SEND ${host}${u.pathname}`;
      if (page) { mine.push(say); this.held.set(host, [...(this.held.get(host) ?? []), say]); }
    });
    await context.addInitScript(([app, own, near, may]) => {
      const isNear = new RegExp(near, 'i'), send = WebSocket.prototype.send, home = new URL(app).host;
      WebSocket.prototype.send = function (...data) {
        const u = new URL(this.url);
        if (u.host === home || isNear.test(u.hostname) ? own || may.includes(Number(u.port)) : false) return send.apply(this, data);
        window.__wrkrHeldBack(this.url);
        return undefined;
      };
    }, [app, own, NEAR.source, [...this.may]]);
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

  /** A context is used again: what it tried to send before is not this visit's. */
  begin(context) { const mine = this.sent.get(context); if (mine) mine.length = 0; }

  /** What a context tried to send and was not let through. */
  tried(context) { return [...(this.sent.get(context) ?? [])]; }

  /** How many of them went to a server the app also reads from: its own data, not a report to somebody's statistics. */
  changes(context) { return this.tried(context).filter((x) => this.asked.has(x.split(' ')[1].split('/')[0])).length; }

  /**
   * Whose data was only read although the app tried to change it in this run: the app itself, a server beside it, one it
   * gets its data from; or the places both versions share, when there are such. What is only reported to, statistics, is
   * not among them, and an app that never tried to save anything was checked in full: then there is nobody.
   */
  readOnly(places = []) {
    const kept = [...this.held.keys()].filter((h) => h === 'app' || this.beside.has(`http://${h}`) || this.beside.has(`https://${h}`) || this.asked.has(h));
    return kept.length && places.length ? places : kept;
  }

  /** What the user should know, or null. */
  note() {
    if (!this.held.size) return null;
    const n = [...this.held.values()].flat().length, some = [...new Set([...this.held.values()].flat())].slice(0, 4);
    const far = [...this.held.keys()].filter((h) => h !== 'app');
    return `${far.length ? `Your app talks to ${far.join(', ')}. ` : ''}${this.held.has('app') ? this.why ?? 'This app was not started by the wrkr, so nothing on it was changed. ' : ''}${n === 1 ? 'One request that does more than read was' : `${n} requests that do more than read were`} not sent (${some.join(', ')}); what the two versions tried to send was compared. What only shows after such a request goes through was not checked.${this.beside.size ? ` ${allowing([...this.beside])}` : ''}`;
  }
}
