// What a request sends, and what is taken out of its answer.
import { around } from './callers.mjs';
import { argument } from './checks.mjs';
import { Follow } from './follow.mjs';
import { either, listOf } from './types.mjs';

export class Uses {
  constructor(trace, shapes, callers) { this.trace = trace; this.r = trace.r; this.shapes = shapes; this.follow = new Follow(trace, callers); }

  /** The shape of what is sent, or null: nothing, or nothing known. */
  sends(port) {
    const { request } = port.got.thing, { e } = port.chain.at(-1);
    for (const at of [request.body].flat().filter(Boolean)) {
      const x = argument(e, at);
      if (!x) continue;
      const ends = this.shapes.behind(x, port.frame).filter((y) => y.k !== 'nothing');
      if (ends.length) return this.shapes.of(ends);
    }
    return null;
  }

  /**
   * What the answer is expected to have: { fields, open, list, read, on }. `read` is what is taken out of it in the code,
   * [{ names, line, path, sure }] (follow.mjs), and `on` where it goes on unseen, null when nothing is known of where it
   * goes; the others are of the type it is given, by whoever asks.
   */
  expects(port) {
    const said = this.declared(port), got = this.follow.of(port);
    return said || got ? { fields: said?.fields || new Map(), open: said?.open || [], list: said?.list, declared: !!said, read: got?.read || [], on: got?.open || null } : null;
  }

  /** The type the answer has for who asks: a type argument of the call, or the type of what it is kept in. */
  declared(port) {
    const { e, site } = port.chain[0], env = site.env(), { types } = this.shapes;
    if (e.targs?.length) {
      const f = port.chain[1] ? port.chain[0].into || around(port.chain[1].site) : null, at = f ? answerOf(f) : { i: 0, list: false };
      const s = at && e.targs[at.i] ? types.shape(e.targs[at.i], env) : null;
      if (s) return at.list ? listOf(s) : s;
    }
    const mine = (x) => { for (let y = x; y; y = y.e && !Array.isArray(y.e) ? y.e : null) if (y.k === 'call') return y.f === e; return false; };
    const l = [];
    for (const { x } of this.r.sitesOf(site.mod.path)) {
      for (const b of x.binds || []) { const t = b.v?.k === 'join' ? b.v.of.find((s) => s.k === 'type')?.t : null; if (t && b.v.of.some((s) => mine(s.e))) l.push(types.shape(t, this.r.env(x))); }
      if (x.ret && (x.returns || []).some(mine)) l.push(types.shape(x.ret, this.r.env(x)));
    }
    const known = l.filter(Boolean);
    return known.length ? known.reduce(either) : null;
  }
}

/** Which type argument of a function stands for what it answers, and whether for one of many: the one its result is made of. */
function answerOf(f) {
  const find = (t, list) => {
    if (!t) return null;
    if (t.k === 't' && f.tps?.includes(t.n)) return { i: f.tps.indexOf(t.n), list };
    for (const x of [t.t, t.a].flat()) if (x && typeof x === 'object') { const got = find(x, list || t.k === 'seq'); if (got) return got; }
    return null;
  };
  return find(f.ret, false);
}
