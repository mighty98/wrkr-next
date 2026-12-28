// Other people's servers. The wrkr presses every button of an app it started itself, twice, on two versions. When that
// app talks to a server elsewhere (a hosted API, a payment provider, perhaps production), nothing that would change
// data there may leave this machine. What each version tried to send is kept and compared instead. What it reads
// there, data or a file, is fetched once and given to both versions, the lack of an answer too, so that nothing that
// moves meanwhile is taken for a difference. What cannot be given twice, news that arrive by themselves, is closed for both.

import { blankText } from './own-address.js';
import { entries } from './open.js';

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

/** The GraphQL document of a request, or null: what it asks for, without the values it asks it with. */
export function documentOf(body) { try { const l = [JSON.parse(body)].flat().map((x) => x?.query); return l.length && l.every((x) => typeof x === 'string') ? l.join('\n') : null; } catch { return null; } }

/** Does this request only read? GET and its kin, and GraphQL queries, which are sent as POST. */
export function reads(method, body) {
  if (/^(GET|HEAD|OPTIONS)$/i.test(method)) return true;
  const doc = /^POST$/i.test(method) && body ? documentOf(body) : null;
  return doc !== null && onlyQueries(doc);
}

const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
/** A held request in words that are the same for the same request: `POST api.example.com/users {"name":"A"}`. */
export function said(method, url, body, host, own = (t) => t) {
  const u = new URL(url);
  let text = body ?? '';
  try { text = JSON.stringify(sorted(JSON.parse(text))); } catch { /* not JSON: as it is, but for the random line between the parts of a form */ text = text.replace(/-{4,}\w*(Boundary|formdata)\w*(--)?/gi, '--').replace(/\s+/g, ' '); }
  return own(`${method} ${host}${u.pathname}${u.search} ${text}`.trim());
}

/** What to write into .wrkr.yml so that these may be written to. */
export const allowing = (addresses) => `If both versions may change data there, say so in .wrkr.yml: verify: { may_write: [${addresses.map((a) => `"${a}"`).join(', ')}] }`;

const KEEP_MS = 20_000;

/** The ports of these addresses that are on this machine. */
export const portsOf = (list) => new Set(list.flatMap((a) => { try { const u = new URL(a); return near(u.hostname) && u.port ? [Number(u.port)] : []; } catch { return []; } }));

export class Outside {
  /**
   * mayWrite: servers on this machine that may be changed though both versions use them ('http://localhost:3999'), as the
   * one they belong to has allowed.
   */
  constructor({ mayWrite = [] } = {}) {
    this.may = portsOf(mayWrite); this.wrote = 0;   // wrote: how often a version has changed something where both do (drive.js)
    this.sent = new WeakMap(); this.answers = new Map(); this.held = new Map(); this.beside = new Set(); this.asked = new Set(); this.runs = new Map(); this.ready = null; this.why = null;
    this.theirs = new WeakMap(); this.others = new Set(); this.live = new Set(); this.silent = new Set(); this.trouble = new Map();
    this.names = new Map(); this.chance = new Set(); this.never = new Map(); this.loops = new Set();   // app -> requests nobody answered in the time there is; and what goes on for good on a page (drive.js)
  }
  /** May the place that `shared` (data.js) names be written to? */
  allows(place) { const port = /^localhost:(\d+)$/.exec(place)?.[1]; return !!port && this.may.has(Number(port)); }
  /** Is this an address of one of these places? */
  shares(url) { const u = new URL(url); return near(u.hostname) && this.may.has(Number(u.port)); }

  /**
   * Stand between a browser context and every server that is not the app's own. app: the app's address. own: the wrkr
   * started it itself, and nobody else's data is behind it. Another server on this machine is its own when the app runs
   * it (runs: app -> the ports it listens on); any other is one place for both versions, and somebody's.
   */
  async guard(context, app, { own = true } = {}) {
    const mine = [], port = (url) => Number(url.port || (/^(https|wss):$/.test(url.protocol) ? 443 : 80));
    const theirs = (url) => !(near(url.hostname) && this.may.has(port(url))) && !(own && (url.origin === app || (near(url.hostname) && this.runs.get(app)?.has(port(url)))));
    if (!own) this.asked.add('app');
    this.sent.set(context, mine); this.theirs.set(context, new Set());
    await context.route((url) => /^https?:$/.test(url.protocol) && theirs(url), async (route) => {
      const rq = route.request(), method = rq.method(), body = rq.postData(), to = new URL(rq.url()), home = to.origin === app;
      try {
        // (which servers here are its own may not be known yet)
        if (near(to.hostname) && !home && this.ready) { await this.ready; if (!theirs(to)) return await route.continue(); }
        if (!reads(method, body)) {
          if (!home && near(to.hostname)) this.beside.add(`${to.protocol}//localhost:${port(to)}`);
          const host = home ? 'app' : to.host, text = said(method, rq.url(), body, host, (t) => blankText(t, app));   // two versions have two addresses, and name them
          mine.push({ text, key: `${method} ${rq.url()}` });
          this.held.set(host, [...(this.held.get(host) ?? []), text.split(/[ ?]/).slice(0, 2).join(' ')]);
          return await route.abort('blockedbyclient');
        }
        if (home) return await route.continue();
        if (rq.resourceType() === 'eventsource') { this.live.add(to.host); return await route.abort('connectionrefused'); }
        if (/^(xhr|fetch)$/.test(rq.resourceType())) this.asked.add(to.host);
        const a = await this.answer(route, rq, method, body, app);
        if (!a) { this.silent.add(to.host); return await route.abort('connectionfailed'); }
        // (A file that lies elsewhere now is asked for there: what it names beside it, it names from that place.)
        if (a.at !== rq.url() && !/^(xhr|fetch)$/.test(rq.resourceType())) return await route.fulfill({ status: 302, headers: { location: a.at, 'access-control-allow-origin': '*' } });
        const headers = { ...a.headers }, from = rq.headers().origin;
        // a server that names the page it answers names the other version's
        if (from && headers['access-control-allow-origin'] === a.from) headers['access-control-allow-origin'] = from;
        await route.fulfill({ status: a.status, headers, body: a.body });
      } catch { await route.abort('failed').catch(() => {}); }
    });
    // A socket may listen; what the page says into it stays here. The page's own sockets are used, and only their `send`
    // is looked at: one put in their place hands messages on in its own time, and an app that gets them late or in
    // another order does what it does in no browser.
    await context.exposeBinding('__wrkrHeldBack', ({ page }, url, data) => {
      const u = new URL(url), host = u.host === new URL(app).host ? 'app' : u.host, say = `SEND ${host}${u.pathname}`;
      if (page) { mine.push({ text: `${say} ${blankText(data, app)}`.trim(), key: '' }); this.held.set(host, [...(this.held.get(host) ?? []), say]); }
    });
    await context.exposeBinding('__wrkrLive', (_, url) => { this.live.add(new URL(url).host); });
    await context.addInitScript(([app, own, near, may]) => {
      const isNear = new RegExp(near, 'i'), Real = window.WebSocket;
      window.WebSocket = new Proxy(Real, { construct(t, [url, ...more], self) {
        const u = new URL(url, location.href);
        if (isNear.test(u.hostname)) return Reflect.construct(t, [url, ...more], self);
        window.__wrkrLive(u.href);
        const w = Reflect.construct(t, [`${u.protocol}//${u.hostname}.closed-by-the-wrkr.invalid/`, ...more], self), p = window.__wrkrState?.pending;
        Object.defineProperty(w, 'url', { value: u.href });
        if (p) { p.work++; w.addEventListener('close', () => { p.work--; }, { once: true }); }
        return w;
      } });
      const send = WebSocket.prototype.send, home = new URL(app).host;
      WebSocket.prototype.send = function (...data) {
        const u = new URL(this.url);
        if (u.host === home || isNear.test(u.hostname) ? own || may.includes(Number(u.port)) : false) return send.apply(this, data);
        const [d] = data;   // (what is no text is told by its size: that is known at once, and what is in it is not)
        window.__wrkrHeldBack(this.url, typeof d === 'string' ? d : `(${d?.size ?? d?.byteLength ?? 0} bytes)`);
        return undefined;
      };
    }, [app, own, NEAR.source, [...this.may]]);
  }

  /** The answer to a question asked before is the one given then, also when it was none: null. */
  async answer(route, rq, method, body, app) {
    // (Two versions have two addresses, and may name them in what they ask: it is one question. And each gets its own back.)
    const h = rq.headers(), names = (o) => [o, encodeURIComponent(o)], key = names(app).reduce((t, n, i) => t.replaceAll(n, ['<app>', '%3Capp%3E'][i]), JSON.stringify([method, rq.url(), h.authorization ?? '', h.cookie ?? '', h.accept ?? '', h.range ?? '', body ?? '']));
    if (!this.answers.has(key)) {
      const got = route.fetch({ timeout: KEEP_MS }).then(async (r) => {
        const headers = r.headers();
        for (const k of ['content-encoding', 'content-length', 'transfer-encoding']) delete headers[k];   // the body is unpacked already
        if (r.status() >= 500 || r.status() === 429) this.trouble.set(new URL(rq.url()).host, r.status());
        return { status: r.status(), headers, body: await r.body(), from: h.origin, at: r.url(), app };
      });
      this.answers.set(key, got.catch(() => null));
    }
    const a = await this.answers.get(key);
    if (!a || a.app === app) return a;
    const own = (t) => names(a.app).reduce((x, n, i) => x.replaceAll(n, names(app)[i]), t), text = a.body.toString('latin1'), mine = own(text);
    return { ...a, at: own(a.at), headers: Object.fromEntries(Object.entries(a.headers).map(([k, v]) => [k, own(v)])), body: mine === text ? a.body : Buffer.from(mine, 'latin1') };
  }

  /** A context is used again: what it tried to send before is not this visit's. */
  begin(context) { const mine = this.sent.get(context); if (mine) mine.length = 0; }

  /** Who began a request, by the browser's word: the stack of it (CDP), with what it was called from earlier. Noted when no code of the app's is in it. */
  begun(context, app, { request, initiator }) {
    const files = []; for (let s = initiator?.stack; s; s = s.parent) files.push(...s.callFrames.map((f) => f.url).filter((u) => /^https?:/.test(u)));
    if (files.length && files.every((u) => new URL(u).origin !== app)) this.theirs.get(context)?.add(`${request.method} ${request.url}`);
  }

  /**
   * What a context tried to send and was not let through. Without what a script from elsewhere reports on its own to a
   * server the page never asks for data (statistics): the app has no part in it, and nobody here can say what it means.
   */
  tried(context) {
    const theirs = this.theirs.get(context);
    return (this.sent.get(context) ?? []).filter((x) => { const host = x.text.split(' ')[1].split('/')[0], own = !theirs?.has(x.key) || this.asked.has(host); if (!own) this.others.add(host); return own; }).map((x) => x.text);
  }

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

  /** What was not seen because of it, as entries for the list of what is open (open.js). */
  open(places = []) {
    const kept = this.readOnly(places);
    return [...entries(kept.length ? this.readOnly().flatMap((h) => this.held.get(h)) : [], `nothing that changes data was sent to ${kept.map((p) => (p === 'app' ? 'the app itself' : p)).slice(0, 3).join(', ')}${kept.length > 3 ? ` and ${kept.length - 3} more` : ''}, so what only shows after saving was not checked`),
      ...entries(this.others, 'what scripts from elsewhere sent there on their own was not compared', { led: false }),
      ...entries(this.live, 'it sends news by itself, which would differ from one moment to the next, and was closed for both versions'),
      ...[...this.trouble].flatMap(([host, status]) => entries([host], `it answered ${status}, and both versions were given that each time they asked, so what comes after a good answer was not checked`)),
      ...entries(this.silent, 'it did not answer, and both versions went without it')];
  }
  /** What the app tried to save or change, each once. */
  sending() { return [...new Set([...this.held.values()].flat())]; }
  /** Why that was not sent, and what to do about it, or null. */
  note() {
    if (!this.held.size) return null;
    const n = [...this.held.values()].flat().length, some = this.sending().slice(0, 4);
    const far = [...this.held.keys()].filter((h) => h !== 'app');
    return `${far.length ? `Your app talks to ${far.join(', ')}. ` : ''}${this.held.has('app') ? this.why ?? 'This app was not started by the wrkr, so nothing on it was changed. ' : ''}The app tried to save or change something ${n === 1 ? 'once' : `${n} times`} (${some.join(', ')}). None of it was sent, only compared between the two versions, so what shows after it is saved was not checked.${this.beside.size ? ` ${allowing([...this.beside])}` : ''}`;
  }
}
