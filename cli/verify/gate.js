// The one way out for an app the wrkr runs on a copy. A copy has files of its own (data.js) but no database of its own: the
// one its settings name is the project's, and may be somebody's real one. Two copies would write into it both, one after
// the other's back. So a copy starts with every way out closed, and what it reaches for is named:
//
//   what it opens itself, in any of its processes      open
//   a request over HTTP that only reads                open: it changes nothing there
//   a server on this machine the settings allow        open (`verify.may_write`)
//   anything else: a database, a queue, a POST          closed, as a port nobody listens on is closed
//
// Three layers, since no single one reaches everything. The addresses in the copy's settings lead nowhere, whatever
// language or library reads them. In Node and Python each connection asks here first (guard/). And who runs neither is
// watched: before anything more is asked of such an app the system is asked where it is connected (`ask`), and with a
// connection it should not have all copies are stopped, and that is said.
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { network, settingsIn } from './data.js';
import { treeOf } from '../../engine/processes.js';
import { allowing, near } from './outside.js';

const GUARD = fileURLToPath(new URL('./guard/', import.meta.url)).replace(/\\/g, '/');
const NOWHERE = '.closed-by-the-wrkr.invalid';   // names that never lead anywhere (RFC 2606)
const local = (host) => near(host) || /^(host\.docker\.internal|::ffff:127\..*)$/i.test(host) || /^127\./.test(host);

/** An address of something other than a page: { scheme, host, port }, or null. A web address says itself, request by request, whether it reads. */
export function kept(value) {
  const m = /^(?:[a-z][\w+.-]*:)*?([a-z][\w+.-]*):\/\/(?:[^\s/]*@)?([^\s/?#]+)/i.exec(String(value ?? '').trim());
  if (!m || /^(https?|wss?|file|data|blob|about|chrome|javascript)$/i.test(m[1])) return null;
  const [, host, port] = /^(\[[^\]]*\]|[^:,]*)(?::(\d+))?/.exec(m[2]);
  return host ? { scheme: m[1], host: host.replace(/^\[|\]$/g, ''), port: port ? Number(port) : null } : null;
}

const START = 'while it started: it was there before any page was opened';

export class Gate {
  /** allow: ports on this machine that may be written to (outside.js knows them from the settings of the project). look: who is connected to what (data.js). */
  static async open({ allow = new Set(), look = network } = {}) {
    const g = new Gate(allow, look);
    g.server = createServer((s) => {
      let text = '';
      s.on('error', () => {});
      s.setEncoding('utf8').on('data', async (b) => { text += b; if (!text.endsWith('\n')) return; let a; try { a = await g.answer(JSON.parse(text)); } catch { a = { no: 'it asked something nobody understands' }; } s.end(JSON.stringify(a)); });
    });
    await new Promise((ok, no) => { g.server.once('error', no); g.server.listen(0, '127.0.0.1', ok); });
    g.server.unref();
    return g;
  }
  constructor(allow, look) { this.allow = allow; this.look = look; this.copies = new Map(); this.closed = new Map(); this.led = new Map(); this.stopped = null; this.watched = true; this.next = null; this.looking = Promise.resolve();
    this.under = new Map([['start', START]]); this.unseen = false;   // what was done and has not been looked at since: who -> what
  }
  copy(name) { return this.copies.get(name) ?? this.copies.set(name, { pids: new Set(), listens: new Set(), guarded: new Set(), stop: null }).get(name); }

  /** What the copies reached for and did not get: [{ to, by }], `by` the setting that names it, 'connection', or the method of a request. */
  get tried() { return [...this.closed.values()]; }
  note(to, by) { const k = `${to} ${by}`; if (!this.closed.has(k)) this.closed.set(k, { to, by }); }

  /** The settings one copy is started with. */
  env(name, env) {
    const out = { ...env };
    for (const [k, v] of Object.entries(out)) out[k] = this.lead(v, k);
    const quoted = `--require "${GUARD}node.cjs"`;
    return { ...out, NODE_OPTIONS: out.NODE_OPTIONS ? `${quoted} ${out.NODE_OPTIONS}` : quoted, PYTHONPATH: [`${GUARD}python`, out.PYTHONPATH].filter(Boolean).join(delimiter), WRKR_GATE: String(this.server.address().port), WRKR_COPY: name };
  }
  /** The same for the settings files that lie in it. homes: its folders that have some. */
  settle(dir, homes) {
    for (const f of new Set(homes.flatMap((h) => settingsIn(join(dir, h))))) {
      const was = readFileSync(f, 'utf8'); let text = was;
      for (const [k, v] of Object.entries(parseEnv(was))) { const to = this.lead(v, k); if (to !== v) text = text.replaceAll(v, to); }
      if (text !== was) writeFileSync(f, text);
    }
  }
  /** An address of a server that keeps something leads nowhere, unless it may be written to; `led` knows what stood there: name -> { to, by }. */
  lead(value, name) {
    const at = kept(value);
    if (!at || at.host.endsWith(NOWHERE) || (local(at.host) && this.allow.has(at.port))) return value;
    const to = `${local(at.host) ? 'localhost' : at.host}${at.port ? `:${at.port}` : ''}`, had = [...this.led].find(([, x]) => x.to === to && x.by === name)?.[0], host = had ?? `${this.led.size + 1}${NOWHERE}`;
    this.led.set(host, { to, by: name });
    return String(value).replace(/^(\s*(?:[a-z][\w+.-]*:)+\/\/(?:[^\s/]*@)?)[^\s/?#]+/i, `$1${host}${at.port ? `:${at.port}` : ''}`);
  }

  /** May this process go there? { keep: the same question has the same answer from now on } and `no`: why not. */
  async answer({ copy: name, pid, to, port, path, method, listens }) {
    const c = this.copy(name);
    c.guarded.add(pid);
    if (listens !== undefined) { c.listens.add(listens); return { keep: true }; }
    const was = this.led.get(to);
    if (was) { this.note(was.to, was.by); return { no: `${was.by} leads to what both versions would share` }; }
    const reads = /^(GET|HEAD|OPTIONS)$/.test(method ?? '');
    if (path !== undefined) { if (c.listens.has(path)) return { keep: true }; this.note(path, 'connection'); return { no: 'it did not open this itself' }; }
    if (reads || (local(to) && (c.listens.has(port) || this.allow.has(port)))) return { keep: true };
    // (One of its processes that is no Node or Python may listen there: the system knows. It may only be about to.)
    const own = local(to) ? await this.own(name).catch(() => null) : new Set();
    if (own?.has(port)) return { keep: true };
    const at = `${local(to) ? 'localhost' : to}:${port}`;
    this.note(at, method ?? 'connection');
    if (!own) return { no: 'it is not known who listens there' };
    return { no: local(to) ? 'both versions would share what is kept there' : 'what is kept there may be somebody\'s' };
  }

  /** The ports the processes of a copy listen on, as the system knows them. */
  async own(name) {
    const c = this.copy(name), { procs, open } = await this.look(), trees = [...c.pids].map((p) => treeOf(procs, p)), mine = new Set(open.filter((x) => x.to === null && trees.some((t) => t.has(x.pid))).map((x) => x.port));
    for (const p of mine) c.listens.add(p);
    return mine;
  }

  /**
   * Which servers a copy has a connection to that it did not open itself and that may not be written to, whatever language
   * it is written in: ['localhost:5432']. Processes the guard is in are not asked about: it has asked for each of theirs.
   */
  async talks(name) { return this.#talks(name, await this.look()).to; }
  #talks(name, { procs, open }) {
    const c = this.copy(name), tree = new Set([...c.pids].flatMap((p) => [...treeOf(procs, p)])), its = open.filter((x) => tree.has(x.pid)), strange = its.filter((x) => !c.guarded.has(x.pid)), gate = this.server.address().port;
    const mine = new Set([...its.filter((x) => x.to === null).map((x) => x.port), ...c.listens]);
    // (A tool that starts the app may get its parts from the web. The app is who serves, and what that has started.)
    const app = new Set(its.filter((x) => x.to === null).flatMap((x) => [...treeOf(procs, x.pid)]));
    return { strange: strange.length > 0, to: [...new Set(strange.filter((x) => x.to !== null && !mine.has(x.port) && !(local(x.to) && (mine.has(x.at) || this.allow.has(x.at) || x.at === gate)) && (local(x.to) || ![80, 443].includes(x.at) || app.has(x.pid))).map((x) => `${local(x.to) ? 'localhost' : x.to}:${x.at}`))] };
  }

  /**
   * May the copies be asked for anything more? Throws when they were stopped. Where a process without the guard has a
   * connection of any kind, the system is asked each time, after what was done before; else only when `sure`.
   * who, next: which window is about to do what, in words that go on after "The connection was made ".
   */
  async ask({ sure = false, who = 'start', next = null } = {}) {
    if (!this.stopped && !sure && !this.watched) this.unseen = true;
    else if (!this.stopped) await (this.next ??= this.looking.then(() => { this.next = null; return this.looking = this.#look(); }));
    if (this.stopped) throw Object.assign(new Error(this.why()), { stopped: true });
    this.under.delete('start'); this.under.delete(who);
    if (next) this.under.set(who, next);
  }
  async #look() {
    const net = await this.look().catch((e) => { this.unknown = e.message; }), seen = net ? [...this.copies.keys()].map((name) => this.#talks(name, net)) : [], to = [...new Set(seen.flatMap((x) => x.to))];
    this.watched = seen.some((x) => x.strange);
    if (net && !to.length) return;
    this.stopped = to; this.after = [...new Set(this.under.values())];
    for (const c of this.copies.values()) c.stop?.();
  }
  /** What to say about it. */
  why() {
    if (this.unknown) return `it is not known which servers the app has a connection to (${this.unknown}). Both versions could share one and write into it, so they were stopped, and nothing after that was checked`;
    const near = this.stopped.filter((x) => x.startsWith('localhost:'));
    return `the app has a connection to ${this.stopped.join(', ')}, which both versions would share, and in its language the wrkr sees that only once it is there. ${this.unseen ? 'It was made at some moment of the check that is not known, because programs without the guard were first looked for at its end' : `It was made ${this.after.join(', or ')}`}. That step has happened, and what the app did there in it was not held back; both copies were then stopped, and nothing more was done. Give the app an address of its own for that in its settings${near.length ? `. ${allowing(near.map((x) => `tcp://${x}`))}` : ''}`;
  }

  close() { this.server.close(); }
}
