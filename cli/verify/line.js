// To the changed line: which step next?
//
// The graph gives every way from an event of the page to the line, with what is asked on it (engine/graph/reaches). The
// page says what those conditions came out as when they were last asked, and what stands in them. So after every step it
// is known how far one came: the first thing on the way that is not as it has to be. That is worked on: a step that
// changes one of its values, without undoing what is right already.
//
// Which step does that is known in two ways. The page has shown it: this button made that value another one before. Or
// the code says it: this value is what is typed into that field, or it is set to this constant there, and then that place
// is a line to get to like any other. What was seen counts more; it also holds where the code cannot be read. Where
// neither says anything, whoever walks the page does one thing nobody has done yet (reach.js), and it is asked again.
//
// The page is only ever used as a person uses it. Nothing here writes a value into the program.
import { alive, keyOf, listed, literal, meets, truth, values, wanted } from './wish.js';

/** How much there is of a value, where that can be said. */
const size = (v) => (typeof v === 'number' ? v : Array.isArray(v) || typeof v === 'string' ? v.length : NaN);
const show = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return typeof v; } };
const WORDS = { true: true, false: false, null: null, undefined: undefined };   // a constant as the code writes it
const FIELDS = new Set(['type', 'choose', 'toggle', 'key']), field = (s) => FIELDS.has(s.kind);
/** How many steps from the top of the page two elements have in common. */
const shared = (a, b) => { const [x, y] = [a, b].map((p) => p.split(' > ')), n = x.findIndex((p, i) => p !== y[i]); return n < 0 ? x.length : n; };
const beside = (a, b) => (a?.path && b?.path ? shared(a.path, b.path) : 0);
const placed = ({ path, line, col }) => `${path}:${line}:${col ?? ''}`;
const inside = (at, { path, line }) => at.path === path && at.from <= line && line <= at.to;

/** Every part of a test that the page can be asked for: whole conditions and the plain values in them. What runs code of the project is asked for only where the app runs it as well: not what stands behind an "and" or an "or". */
export function partsOf(node, out = [], sure = true) {
  if (!node) return out;
  if (node.plain && !node.made && !literal(node) && (sure || !node.runs)) out.push(node);
  for (const [i, x] of (node.of ?? []).entries()) if (x && typeof x === 'object') partsOf(x, out, sure && (!i || !['and', 'or'].includes(node.op)));
  if (node.means) partsOf(node.means, out);
  return out;
}
/** The values a need asks for: what stands in its condition, or what decides whether two expressions give something else. */
const asks = (need) => (need.of === 'throws' ? [] : need.apart?.on ?? [need.test]).flatMap((x) => partsOf(x));

/**
 * What more than running can be wanted of a line (`to`): { id, need, done }, `need` as the graph gives one, held against the
 * page like those on the way, and done(): is it so. parting: that it runs with values for which the old and the new version of
 * an expression are different: `on`, the values that says, and ways(know): lists of wishes, each of which would do. outcome: that a condition behind the line, in it or in what it calls, comes out so.
 */
export const parting = (place, on, ways, done) => ({ id: 'apart', done, need: { ...place, is: true, of: 'apart', apart: { on, ways }, test: { ...place, op: undefined, of: undefined, means: undefined, code: `${place.code} giving something else`, col: 0 } } });
export const outcome = (need, is, done) => ({ id: `${keyOf(need.test)} ${is}`, done, need: { ...need, is, behind: true } });

export class Pursuit {
  /**
   * reach.at(path, line, col) as the graph gives it.
   * page: { offers(): the steps there are now, [{ id, kind, text, at: [{ path, from, to }], reads: [the same], names, value?, sample?, fills? }],
   *         `at` the functions that hear it, `reads` those that read it when something else is done, `fills` what a step types
   *         itself: [[id, value]]; typed(): Map id -> what stands in that field now; asked(): Map key -> { value }, what each question
   *         came out as last, `live` when that is known without the step that reads it being done, `anew`
   *         when that step was done just now (held.js, told); stood(): the same as it was where the last step began; ask(nodes): from now on ask for these; do(step, value, why): could it be done; other(): do one
   *         thing nobody has done yet, false when there is none; near(place): ids of the steps seen to run the function around
   *         it; ran(place): how often it has run }
   */
  constructor(reach, page, { log = () => {} } = {}) {
    this.reach = reach; this.page = page; this.log = log;
    this.moves = new Map();    // value (by place) -> the steps seen to change it: Map id -> { step, from, to, typed }
    this.failed = new Set();   // a wish and what was done for it, as things stood: in vain, or not to be done again before something new was
    this.drafts = new Map();   // value -> what was typed for it: seen only when the step that reads it is done
    this.feeds = new Map();    // field -> the values seen to be what is typed there
    this.asked = new Map(); this.others = 0; this.steps_ = 0; this.begun = new Map(); this.done = () => false;
    this.reader = null;        // the step the answers of its own code are from
    this.read = new Map();     // value -> the step that read it last
    this.loads = new Set();    // as what was kept and asked stood when the page was opened: there it opens the same way again
    this.offered = new Map();  // place -> the steps that begin a way to it and were there when one of them was done
    this.came = new Set();     // the steps that were not there before the last one was done
    this.trail = [];           // the steps done, in their order
    this.gave = new Map();     // step -> value -> { was, at }: what it read there when it was done last, and which step of the trail that was
    this.did = new Map();      // a value and a step -> how much there was of it before and after, each time it was seen
    this.idle = new Set();     // a step and a value it was seen not to change
    this.news = 0;             // how often something may have become another thing
    this.since = new Map();    // value -> when it was last seen to (null: when something was done that may change any; '': when something was typed only to see where it leads, which another field has nothing of): what a step gave before that is not certain any more
    this.from = new Map();     // a wish -> how far its value was from it when it was first gone for, and when a step was last to bring it nearer
    this.whole = [];           // all that is asked on the way being gone
    this.along = new Map();    // field and wish -> how often it was filled in for that with other things
    this.dear = new Map();     // value -> what would bring it there, and how often: more than there is room for
    this.typed_ = new Map();   // value -> what was typed for it
    this.turns = new Map();    // a step and values -> { gave: what they were after it, each time, stood: as what stood when it was done }
    this.spared = new Set();   // what was not done again for that
    this.tried_ = new Map();   // a place gone for in vain -> what there was to begin with, by what hears it
  }

  /** What the graph knows of a place, asked once. */
  ways(p) { const at = placed(p); if (!this.asked.has(at)) { const got = this.reach.at(p.path, p.line, p.col ?? null), now = (l) => l.map((n) => ({ ...n, test: alive(n.test) })); this.asked.set(at, { ...got, inside: now(got.inside), ways: got.ways.map((w) => ({ ...w, needs: now(w.needs) })) }); } return this.asked.get(at); }
  // (What may not be asked of the page as a whole comes from its parts.)
  know = (n) => {
    if (!n.made && (n.plain || !n.op)) return literal(n) ?? this.page.asked().get(keyOf(n)) ?? null;
    const value = truth(n, (x) => (x === n ? null : this.know(x)));
    return value === null ? null : { value };
  };
  value = (n) => show(this.know(n)?.value);

  /** The wishes of a need that are open: ways to make it true, the shortest first; [[]] when it is true. */
  open(need) { return (need.apart ? need.apart.ways(this.know) : wanted(need, this.know)).map((l) => l.filter((w) => { const k = this.know(w.value); return !(k && meets(w, k.value)) && !this.drafts.has(keyOf(w.value)); })).sort((a, b) => a.length - b.length); }
  /** Is what a need asks so now? null: nobody knows, it was never asked. */
  holds(need) {
    const l = this.open(need);
    if (l.some((w) => !w.length)) return true;
    return this.know(need.test) || l.some((w) => w.some((x) => this.know(x.value))) ? false : null;
  }
  /** The first thing on a way that is not as it has to be; null when nothing is known to stand in it. */
  first(way) { return way.needs.find((n) => this.holds(n) === false) ?? null; }
  /** What is not as it has to be on the way that has the least of it. */
  lacks(place) { const { ways } = this.ways(place), way = ways.map((w) => [this.distance(w), w]).sort((a, b) => a[0] - b[0])[0]?.[1], need = way && this.first(way); return need ? [need] : []; }
  /** What was tried for a need that nothing made so: { typed: [what], of: how many there are that would do, where that is known, unmade: a pattern no text was found for, dear }. */
  tried(need) {
    const l = this.open(need).flat(), typed = [...new Set(l.flatMap((w) => [...this.typed_.get(keyOf(w.value)) ?? []]))], of = l.flatMap((w) => (w.op === 'in' ? [listed(w.than)?.length ?? 0] : []))[0], bare = l.find((w) => w.op === 'fits' && !values(w).length);
    return { typed, ...(of ? { of } : {}), ...(bare ? { unmade: String(bare.than) } : {}), ...(l.map((w) => this.dear.get(keyOf(w.value))).find(Boolean) ? { dear: l.map((w) => this.dear.get(keyOf(w.value))).find(Boolean) } : {}) };
  }
  distance(way) { const i = way.needs.findIndex((n) => this.holds(n) === false); return i < 0 ? 0 : way.needs.length - i; }

  /** One step, and what it changed of all that is asked. */
  async act(step, value, why, begins = false) {
    if (!field(step) && await this.fill(step)) step = this.page.offers().find((s) => s.id === step.id) ?? step;   // (what it sends is another thing now)
    const stood = this.stands(), had = new Set(this.page.offers().map((s) => s.id));
    if (!(await this.page.do(step, value, why))) return false;
    this.came = new Set(this.page.offers().map((s) => s.id).filter((id) => !had.has(id)));
    this.steps_++; this.trail.push(step);
    if (!begins) this.since.set(null, ++this.news);
    this.opened(step);
    this.log(`    ${why}: ${step.kind} ${step.text || step.id}${value === undefined ? '' : ` = ${show(value)}`}`);
    this.saw(step, value, this.typed(step, stood));
    if (!field(step)) { for (const [k, { wish, tried }] of this.drafts) { const now = this.page.asked().get(k); if (!now || !meets(wish, now.value)) this.failed.add(tried); } this.drafts.clear(); }
    return true;
  }
  /**
   * Before something is done that reads fields: what else is asked on the way, and is typed in one of them, is typed there as
   * well. What is made of a form is a thing of its own, and has nothing of what the one before it had right.
   */
  async fill(step) {
    const read = (s) => field(s) && s.kind !== 'key' && (s.reads ?? []).some((a) => step.at.some((b) => a.path === b.path && a.from === b.from));
    let some = false;
    for (const need of this.whole) for (const wish of (need.apart ? need.apart.ways(() => null) : wanted(need, () => null))[0] ?? []) {
      const k = keyOf(wish.value), from = wish.value.from ?? [], s = this.page.offers().find((x) => read(x) && (this.feeds.get(x.id)?.has(k) || from.some((o) => o.kind !== 'constant' && this.is(x, o.on)))), has = s && this.page.typed().get(s.id);
      if (!s || (has && [has, Number(has)].some((v) => meets(wish, v)))) continue;
      const id = `${s.id} ${k} ${wish.op} ${show(wish.than)}`, n = this.along.get(id) ?? 0, l = this.fits(s, values(wish, undefined, 0)), v = l[n % (l.length + 1)];   // (each in its turn, and then as it is)
      this.along.set(id, n + 1);
      if (l.length && n % (l.length + 1) < l.length) some = await this.act(s, v, 'it is asked for as well') || some;
    }
    return some;
  }
  /** What can be put into a field of what would do. */
  fits(s, would) { return s.kind === 'choose' ? [s.value] : s.kind === 'toggle' ? [undefined] : s.kind === 'key' ? [] : [...would.filter((v) => typeof v === 'string' || typeof v === 'number').map(String), ...(s.sample ?? [])]; }
  /**
   * Which values became others by a step. One that is now what stood in one field of all is what is typed there. A value that
   * is read by the step itself may be another thing's now, another row's of a list: then nothing has changed. And where it reads
   * another value than the last time it was done, that is the doing of what was done in between, or its own when nothing was.
   */
  saw(step, value, typed) {
    const stood = this.page.stood();
    for (const [k, { value: now, anew, live }] of this.page.asked()) {
      const had = stood.get(k), last = this.read.get(k), same = (a, b) => show(a) === show(b);
      if (anew) {
        const gave = this.gave.get(step.id) ?? this.gave.set(step.id, new Map()).get(step.id), then = gave.get(k), since = then ? this.trail.slice(then.at + 1, -1).filter((s) => !field(s) && !this.gave.get(s.id)?.has(k)) : [], other = !!then && !same(then.was, anew.was);
        // (The very thing read before has another value now than it had when this step began: that is the doing of this step, whatever was done in between.)
        // (What was done before in between two readings that are the same is not likely to have done it now.)
        if (then && !other && then.at === this.trail.length - 2) this.did_(k, step, then.was, anew.was);
        if (!other) for (const s of since) this.idle.add(`${s.id} ${k}`);
        const news = since.filter((s) => !this.idle.has(`${s.id} ${k}`)), own = !!had && 'old' in anew && !same(anew.old, had.value), between = !other || own ? [] : then.at === this.trail.length - 2 ? [step] : [...(news.length ? news : since)].reverse().sort((a, b) => beside(b, step) - beside(a, step));   // (what stands beside it first, and what was done last)
        gave.set(k, { was: anew.was, at: this.trail.length - 1 }); this.read.set(k, step);
        if (between.length) { for (const s of between) this.moved_(k, s, { from: then.was, to: anew.was, read: step }); continue; }
      }
      let from = had?.value, to = now;
      if (anew && 'old' in anew && same(anew.old, from) && last?.id !== step.id) from = anew.was;
      else if (anew && 'old' in anew && !same(anew.old, from)) to = anew.old;
      if (same(had?.value, now)) { if (live && !anew) this.did_(k, step, now, now); continue; }
      const own = typed?.filter(([, v]) => to !== null && typeof to !== 'object' && String(v).trim() === String(to).trim()) ?? [], by = own.length === 1 ? this.page.offers().find((s) => s.id === own[0][0]) : null;
      if (!by && (!had || same(from, to))) continue;   // it was not known before, or is another thing's: nothing says that it changed
      const [s, v] = by ? [by, own[0][1]] : [step, value];
      if (field(s)) (this.feeds.get(s.id) ?? this.feeds.set(s.id, new Set()).get(s.id)).add(k);
      this.moved_(k, s, { from, to, typed: v, read: last });
    }
  }
  /** Where a step would bring a number, where that was seen: from there already, or always to the same. Else null. */
  next(k, m, now) {
    const l = this.did.get(`${k} ${m.step.id}`) ?? new Map(), to = [...new Set(l.values())];
    return l.has(now) ? l.get(now) : l.size > 1 && to.length === 1 ? to[0] : null;
  }
  did_(k, step, from, to) { if (!field(step) && !Number.isNaN(size(from) + size(to))) (this.did.get(`${k} ${step.id}`) ?? this.did.set(`${k} ${step.id}`, new Map()).get(`${k} ${step.id}`)).set(size(from), size(to)); }
  moved_(k, step, how) { this.did_(k, step, how.from, how.to); this.since.set(k, ++this.news); (this.moves.get(k) ?? this.moves.set(k, new Map()).get(k)).set(`${step.id} ${show(how.typed)}`, { step, ...how }); }
  /** What stands in the fields now, and what a step had in them when it was done: a form that is sent is empty afterwards. */
  stands() { return [...this.page.typed()].filter(([, v]) => v !== ''); }
  typed(step, stood) { return field(step) ? this.stands().filter(([id]) => id === step.id) : [...stood, ...(step.fills ?? []).filter(([, v]) => v !== '')]; }
  /** One thing nobody has done yet; what it changes is kept in mind like that of any other step. */
  async other() {
    const stood = this.stands(), step = await this.page.other();
    if (step) { this.others++; this.steps_++; this.since.set(null, ++this.news); this.trail.push(step); this.opened(step); this.saw(step, undefined, this.typed(step, stood)); }
    return !!step;
  }

  /** A page that is opened starts from what is kept. page.kept(): how that stands, and what is asked of the page, as a text. */
  opened(step) { if (step.kind === 'open' && this.page.kept) this.loads.add(this.page.kept()); }
  /** Would this step only open the page once more as it was opened before? */
  stale(step) { return step?.kind === 'open' && !!this.page.kept && this.loads.has(this.page.kept()); }

  /** What a step may depend on, for these values: how the page stands, what is typed there, and they themselves; for a page that is opened, what is kept: where the code says under which names, that. */
  stood(step, nodes) {
    const now = nodes.map((n) => this.value(n)), keys = nodes.flatMap((n) => n.from ?? []).filter((o) => o.kind === 'stored').map((o) => o.key);
    return show(step.kind === 'open' ? [keys.length && keys.every((k) => typeof k === 'string') ? this.page.kept?.(keys) : this.page.kept?.()] : [this.page.state?.() ?? null, this.stands(), now]);
  }
  /** Is it taken as known what these values are after this step, as things stand? That is evidence and no proof, for what a step depends on is not known whole: so what is left out for it is kept (`spared`), and told where something stays open. It gave the same the last two times, whatever had been done in between, and was done already with everything as it is now. */
  known(step, nodes) {
    const t = this.turns.get(`${step.id} ${nodes.map(keyOf)}`), so = !!t && t.gave.length > 1 && t.gave.at(-1) !== null && t.gave.at(-1) === t.gave.at(-2) && (step.kind !== 'open' || !!this.page.kept) && t.stood.has(this.stood(step, nodes));
    if (so) this.spared.add(step.text || step.id);
    return so;
  }
  /** Do a step, and keep in mind what these values were after it. */
  async turn(step, nodes, act) {
    const id = `${step.id} ${nodes.map(keyOf)}`, t = this.turns.get(id) ?? this.turns.set(id, { gave: [], stood: new Set() }).get(id), stood = this.stood(step, nodes), ok = await act();
    if (ok) { t.stood.add(stood); t.gave.push(nodes.some((n) => this.know(n)) ? show(nodes.map((n) => this.value(n))) : null); }
    return ok;
  }
  /** Is there something now that begins a way to this place, and is another thing than all there was when it was gone for in vain? */
  fresh(place, key) { const had = this.tried_.get(key); return !!had && this.begins(place).some((x) => !had.has(x)); }
  /** What begins the ways to a place now: rows of a list that are alike count as one. */
  begins(place) { return this.ways(place).ways.flatMap((w) => this.starts(w, place)).map((s) => JSON.stringify([s.id.replace(/:nth-of-type\(\d+\)/g, ''), s.text, s.at])); }

  /** The steps of the page whose function holds this place of the code. */
  heardAt(place) { return this.page.offers().filter((s) => s.at.some((a) => inside(a, place))); }

  /** A step that changed a value once, as it is now: for another row of a list, that row's own. */
  now({ step, read }, key, offers) {
    const by = this.read.get(key), [p, a, b] = [step, read, by].map((s) => s?.path?.split(' > '));
    // (Known before anything read it, from what draws the rows: then it is the one like it, heard by the same code, that is nearest to what reads it now.)
    const like = (s) => JSON.stringify([s.kind, s.value, s.path.replace(/:nth-of-type\(\d+\)/g, ''), s.at]);
    if (p && b && !read) return [...offers.values()].filter((s) => like(s) === like(step)).sort((x, y) => beside(y, by) - beside(x, by) || (y.id === step.id) - (x.id === step.id))[0];
    if (!p || !a || !b || by.id === read.id) return offers.get(step.id);
    const n = shared(step.path, read.path), path = [...b.slice(0, n), ...p.slice(n)].join(' > ');
    return [...offers.values()].find((s) => s.kind === step.kind && s.path === path && s.value === step.value) ?? offers.get(step.id);
  }

  /** Steps that may make a wish come true, the surest first: { step, value, why }, or { go }: a place of the code to get to first. */
  *steps(wish, nth) {
    const now = this.know(wish.value)?.value, all = this.page.offers(), offers = new Map(all.map((s) => [s.id, s])), would = values(wish, now, nth);
    const fits = (s) => this.fits(s, would);
    // What the code says of who sets it comes before what stands close to it.
    const from = (wish.value.from ?? []).filter((o) => o.kind !== 'constant' || o.set), set = (s, o) => [o, o.set, ...(o.through ?? [])].some((p) => p && [...s.at, ...(s.reads ?? [])].some((a) => inside(a, p)));
    const plain = (o) => o.kind === 'constant' && 'value' in o && !o.through, does = (o) => (o.value in WORDS ? [WORDS[o.value]] : [o.value, Number(o.value)]).some((v) => meets(wish, v));
    const sets = (s) => from.some((o) => set(s, o) && (!plain(o) || does(o)));
    const seen = [...(this.moves.get(keyOf(wish.value))?.values() ?? [])].map((m) => ({ ...m, step: this.now(m, keyOf(wish.value), offers) })).filter((m) => m.step).sort((a, b) => sets(b.step) - sets(a.step)), presses = seen.filter((m) => !field(m.step));
    for (const m of seen) if (meets(wish, m.to) && show(m.to) !== show(now)) yield { step: m.step, value: m.typed, why: 'it did that before', sure: true };
    // Buttons seen to put their own words at the end of a text, one after another: then the next ones may be on another such
    // button: one of those the same code hears or that the code says set it, and where these have not all the letters any.
    const same = (a, b) => a.toLowerCase() === b.toLowerCase(), adds = presses.filter((m) => typeof m.from === 'string' && typeof m.to === 'string' && m.to.startsWith(m.from) && m.step.text && same(m.to.slice(m.from.length), m.step.text));
    if (typeof now === 'string' && adds.length) {
      const any = all.filter((s) => !field(s) && s.text), like = any.filter((s) => sets(s) || adds.some((m) => s.at.some((a) => m.step.at.some((b) => a.path === b.path && a.from === b.from && a.to === b.to)))); let keys = like; const next = (rest) => keys.filter((s) => same(rest.slice(0, s.text.length), s.text)).sort((a, b) => b.text.length - a.text.length)[0];
      const can = (t) => { for (let rest = t; rest; ) { const s = next(rest); if (!s) return false; rest = rest.slice(s.text.length); } return true; }, asked = (Array.isArray(wish.than) && wish.op === 'in' ? wish.than : would).filter((v) => typeof v === 'string'); let texts = asked.filter(can);
      if (!texts.length) { keys = any; texts = asked.filter(can); }
      const goal = texts.find((v) => v.startsWith(now) && v !== now);
      if (goal) yield { step: next(goal.slice(now.length)), why: 'it puts the next letters there' };
      else if (texts.length) for (const m of presses) if (typeof m.from === 'string' && typeof m.to === 'string' && m.to.length < m.from.length) yield { step: m.step, why: 'it takes away what is wrong' };
    }
    const goal = typeof wish.than === 'number' ? wish.than : NaN;
    if (typeof now === 'number') for (const m of presses) {
      const to = this.next(keyOf(wish.value), m, now); if (to === null ? Math.abs(size(m.to) - goal) >= Math.abs(size(m.from) - goal) : Math.abs(to - goal) >= Math.abs(now - goal)) continue;
      const times = to === null ? Math.ceil(Math.abs(now - goal) / Math.abs(size(m.to) - size(m.from))) : 1;
      if (times > (this.page.most ?? Infinity)) this.dear.set(keyOf(wish.value), { text: m.step.text || m.step.id, times }); else yield { step: m.step, why: 'it brings it nearer', nearer: true };
    }
    for (const m of seen) if (field(m.step)) for (const value of fits(m.step)) yield { step: m.step, value, why: 'it is what is typed there' };
    // The keyboard: the key that is asked for, or the next letter of a text that is put together from keys.
    const said = (Array.isArray(wish.than) && wish.op === 'in' ? wish.than : would).filter((v) => typeof v === 'string' && v);
    for (const s of all) if (s.kind === 'key' && (seen.some((m) => m.step.id === s.id) || from.some((o) => o.kind === 'key' || set(s, o)))) {
      const whole = typeof now === 'string' ? said.find((v) => v.startsWith(now) && v !== now) : null;
      for (const k of whole ? [whole[now.length]] : said.filter((v) => v.length === 1)) for (const value of new Set([k, k.toLowerCase()])) yield { step: s, value, why: 'the code reads that key' };
      if (now && !whole && said.length) yield { step: s, value: 'Backspace', why: 'it takes away what is wrong' };
    }
    // (Where it names the field, that one; else any that is read in that place.)
    const known = new Set(from.flatMap((o) => all.filter((s) => field(s) && this.is(s, o.on))));
    // What the code says for certain comes first: the field it names, and a place that sets just what is wished for. Then
    // whatever may be read or set there.
    const typed = function* (l, on) { for (const o of l) if (o.kind !== 'constant') for (const s of all) if (field(s) && !this.taken(s, keyOf(wish.value)) && on(s, o)) for (const value of fits(s)) yield { step: s, value, why: 'the code reads it there' }; }.bind(this);
    if (known.size) yield* typed(from, (s) => known.has(s));
    for (const o of from) if (o.set && plain(o) && does(o)) yield { go: o.set, why: 'it is set there', sure: true };
    if (!known.size) yield* typed(from, set);
    // (Of places nobody can tell apart that way first where nothing was done yet, or where that is longest ago.)
    const ago = (p) => this.trail.findLastIndex((s) => s.at.some((a) => inside(a, p)));
    for (const { set: go } of from.filter((o) => o.set && !plain(o)).map((o) => ({ set: o.set, ago: ago(o.set) })).sort((a, b) => a.ago - b.ago)) yield { go, why: 'it is set there' };
    // seen to change it, though not known to what end
    if (!this.dear.has(keyOf(wish.value))) for (const m of presses) if (!this.stale(m.step) && !this.known(m.step, [wish.value])) yield { step: m.step, why: 'it changed it before', before: true };
  }
  /** Is this field known to be another value's, or typed in for one just now? */
  taken(s, key) { const l = this.feeds.get(s.id); return (!!l && !l.has(key)) || [...this.drafts].some(([k, d]) => k !== key && d.step === s.id); }
  /** Is this field the one the code names? */
  is(s, on) { const names = [on?.looked?.text, on?.attrs?.id, on?.attrs?.name].filter((x) => typeof x === 'string').map((x) => x.replace(/^[#.]/, '')); return names.some((n) => s.names?.includes(n)); }

  /**
   * Go for a place of the code. Gives { ran }, and what stood in the way when it did not: { stuck: [need] }, needs that
   * nothing on the page changed, one for each way; { idle: [{ start, done }] }: what the ways begin with that nothing stood in, and was it done; { known: false } when nobody has seen a way there. asked: the places being gone for
   * already, so that nothing is gone for to get to itself. until(led): is what is wanted of it so, or on its way, or `led`,
   * was done what leads there with nothing in the way; whoever asks looks for the best next step then.
   * goal: what more is wanted of it (parting, outcome).
   */
  async to(place, asked = [], until = null, goal = null) {
    const at = `${placed(place)}${goal ? ` ${goal.id}` : ''}`, top = !asked.length;
    if (asked.includes(at)) return { ran: false, stuck: [], known: true };
    const got = this.ways(place), stuck = new Map(), idle = new Map(), was = this.page.ran(place), known = got.ways.length > 0;
    // Nobody is seen who runs it: then what its own function asks is known all the same, and who runs that is seen when it happens.
    const ways = (known ? got.ways : [{ start: null, steps: [], needs: got.inside }]).map((w) => (goal ? { ...w, needs: [...w.needs, { in: w.steps.at(-1) ?? null, ...goal.need }] } : w)), gone = new Set(), offered = this.offered.get(placed(place)) ?? this.offered.set(placed(place), new Set()).get(placed(place)), on = [...asked, at], as_ = `${at} ${top ? '' : this.others}`, begun = this.begun.get(as_) ?? this.begun.set(as_, new Map()).get(as_);
    let acted = false, led = false;   // led: what begins it was done with nothing in the way
    if (top && process.env.WRKR_DEBUG) this.log(`    to ${at}: ${got.ways.length} ways, begins at ${[...new Set(got.ways.map((w) => `${w.start.event} ${placed(w.steps[0] ?? w.start)}`))].join(', ')}; the page has ${this.page.offers().map((s) => `${s.kind} ${s.text}@${s.at.map((a) => `${a.path}:${a.from}-${a.to}`)}`).join(' | ')}`);
    await this.page.ask([...got.inside, ...ways.flatMap((w) => w.needs)].flatMap(asks));
    let due = true;   // to be run once more, for something in it has another value now
    if (top) this.done = goal ? goal.done : () => this.page.ran(place) > was;
    for (;;) {
      if (this.done()) return { ran: true, stuck: [], known };
      const way = ways.filter((w) => !gone.has(w)).map((w) => [this.distance(w), w]).sort((a, b) => a[0] - b[0] || a[1].needs.length - b[1].needs.length)[0]?.[1];
      if (!way) return { ran: false, stuck: [...stuck.values()], idle: [...idle.values()], known, acted, led };
      if (top) this.whole = way.needs;
      const need = this.first(way), starts = this.starts(way, place), last = this.trail.findLast((x) => starts.some((s) => s.id === x.id))?.id, own = () => !!need && this.own(need, way, starts);
      // (A thing is the same by its place, whatever stands on it. Done once it need not be done again before something is new. Of many rows one is asked then, and when it says what it
      // said before, so do the others that were there; one that was not has said nothing yet.)
      const name = (s) => s.id, ALL = '', stands = [null, ...(need ? [need] : way.needs).flatMap(asks).map(keyOf)], on_ = (need ? [need] : way.needs).flatMap(asks), undone = (s) => { if (this.stale(s) || this.known(s, on_)) return false; const from = Math.max(0, ...(field(s) ? stands : ['', ...stands]).map((k) => this.since.get(k) ?? 0)); return !(begun.get(name(s)) >= from || (offered.has(s.id) && begun.get(ALL) >= from)); }, press = async (s) => {
        const gave = new Map(this.gave.get(s.id));
        begun.set(name(s), this.news);
        for (const x of this.starts(way, place)) offered.add(x.id);
        if (!(await this.turn(s, on_, () => this.act(s, field(s) ? s.sample?.[0] ?? s.value : undefined, 'it begins there', true)))) return false;
        if (field(s)) this.since.set('', ++this.news);
        due &&= !goal;
        if (top) this.reader = s.id;
        led ||= !need;
        const now = this.gave.get(s.id);
        begun.set(name(s), this.news);
        // (What it made may stand before it now, and it is the same one all the same, at another place: it has been done.)
        const here = this.page.offers(), alike = (x) => JSON.stringify([x.kind, x.id.replace(/:nth-of-type\(\d+\)/g, ''), x.at]), moved = here.some((x) => x.id === s.id) ? [] : here.filter((x) => this.came.has(x.id) && alike(x) === alike(s));
        if (moved.length === 1) { begun.set(name(moved[0]), this.news); offered.add(moved[0].id); if (now) this.gave.set(moved[0].id, now); }
        if (gave.size && [...gave].every(([k, x]) => show(x.was) === show(now.get(k).was))) begun.set(ALL, this.news);
        return acted = true;
      };
      // What the step itself reads is known only when it is done, and another row of a list has another answer. The answers
      // are those of what was done last: when they are right, that is done again. When they are not, a row that has just been
      // made comes first, then what this one lacks (work), and the other rows where nothing else helps.
      const fresh = (s) => !field(s) && !offered.has(s.id) && undone(s), start = need ? own() && starts.find((s) => (last === undefined ? undone(s) : fresh(s))) : due && (way.needs.length ? [...starts].sort((a, b) => (b.id === last) - (a.id === last)) : starts).find(undone);
      if (start) { if (await press(start) && !top && until(led && !this.first(way))) return { ran: true, stuck: [], known, acted, led }; continue; }
      if (need) {
        const was = this.steps_, more = () => own() && this.starts(way, place).some(fresh), again = async (late = false) => {
          // (Whether doing it again changes what it asks is only seen by doing it again. After something else was done, the row
          // it was done in is asked again; where it was done in none of them, only when nothing else is left to do.)
          const twice = (x) => `${x.id} again ${keyOf(need.test)}`, l = this.starts(way, place).filter((x) => !field(x)), close = l.map((x) => beside(x, this.trail.at(-1))), inside_ = (x) => close[l.indexOf(x)] > Math.min(...close), s = own() && l.find((x) => !this.moved(need, x) && (late || !this.sets(need, x)) && ((undone(x) && (late || !begun.has(name(x)) || inside_(x))) || (x.id === last && !this.stale(x) && !this.known(x, on_) && !begun.has(twice(x)))));
          if (s && this.trail.at(-1)?.id === s.id) begun.set(twice(s), Infinity);   // (seen only when nothing was done in between)
          return !!s && press(s);
        };
        if (!(await this.work(need, on, starts, more, again))) { stuck.set(keyOf(need), need); gone.add(way); }
        if (goal && this.steps_ > was) { due = true; for (const s of starts) if (s.id === last) begun.delete(name(s)); }
        continue;
      }
      // Nothing stands in it, and what begins it is not here, or was done and did not lead there: such a way is no way.
      if (starts.length || !top || !(await this.other())) { gone.add(way); if (way.start) idle.set(`${way.start.event} ${placed(way.start)}`, { start: way.start, done: starts.length > 0 }); }
    }
  }
  /** What a way begins with, as the page has it now: what is pressed before what is typed. */
  starts(way, place) {
    const near = new Set(this.page.near(place)), all = this.page.offers(), hit = way.start ? all.filter((s) => (way.start.event === 'load' ? s.kind === 'open' : [way.start, ...way.steps].some((p) => s.at.some((a) => inside(a, p))))) : [];
    const came = (s) => this.came.has(s.id), did = (s) => beside(s, this.trail.at(-1)), by = this.reader && all.find((s) => s.id === this.reader), row = (s) => beside(s, by);   // (first what has just come, then what stands in the row something was done in just now, then in the one the answers are of)
    return [...new Set([...hit, ...all.filter((s) => near.has(s.id))])].sort((a, b) => field(a) - field(b) || came(b) - came(a) || did(b) - did(a) || row(b) - row(a));
  }
  /** Is what a need asks read by one of these steps itself, in what it runs, and known to nobody before? */
  own(need, way, starts) {
    const on = need.behind || need.in && way.steps.some((p) => p.path === need.in.path && p.line === need.in.line), run = (s) => !field(s) && (on || (!!need.in && s.at.some((a) => inside(a, need) && a.from <= need.in.line && need.in.line <= a.to)));
    return starts.some(run) && (!!need.behind || !partsOf(need.test).some((n) => this.page.asked().get(keyOf(n))?.live));
  }
  /** Was this step seen to make a value of the need another one? Then it is known what it does, and `steps` says whether that helps. */
  moved(need, step) { return asks(need).some((n) => this.moves.get(keyOf(n))?.has(`${step.id} ${show(undefined)}`)); }

  /** Does this step set a value of the need itself, by the code, and not to something made of what was there? Then it wipes out what was done before it, and is done again only when nothing else is left. */
  sets(need, step) { return asks(need).some((n) => (n.from ?? []).some((o) => o.set && !o.through && step.at.some((a) => inside(a, o.set)))); }

  /**
   * As what a value counts when something is tried for a wish: what was tried in vain is tried again where another value
   * stands. But one that is farther from it than where it began got there by what was tried, and could go on for ever:
   * there only what brings it nearer is new, as long as it does.
   */
  stand(wish, { step, nearer }) {
    const { now, far, at } = this.far(wish);
    if (Number.isNaN(far) || far <= (this.from.get(at) ?? this.from.set(at, far).get(at))) return show(now);
    return nearer && !(this.from.get(`${at} ${step.id}`) <= far) ? show(now) : 'farther';
  }
  far(wish) { const now = this.know(wish.value)?.value; return { now, far: Math.abs(size(now) - size(wish.than)), at: `${keyOf(wish.value)} ${wish.op} ${show(wish.than)}` }; }
  /** Make one need come true: false when nothing on the page did. more: is there another row to begin with now? Only that can say what it asks of it. again(): do what begins the way once more, when nothing is known that helps; late: nothing else is left to do. */
  async work(need, asked, starts, more, again) {
    const top = asked.length === 1, typed = () => [...this.page.typed()].filter(([, v]) => v !== '').length;
    let look = null;   // what was done just now and should have made it so, where that is only seen by doing again what reads it
    for (;;) {
      if (this.done() || this.holds(need) === true || more()) return true;
      if (look) {
        const { wish, key, once } = look, seen = !(look = null) && await again(), now = this.know(wish.value);
        this.failed.add(seen && now && meets(wish, now.value) ? once : key);   // (a promise that is kept is one for the next row as well)
        if (seen) continue;
      }
      const open = this.open(need);
      let next = null, key = null;
      for (const path of open) {
        for (const wish of path) {
          for (const w of this.steps(wish, typed())) {
            // (Tried in vain is tried as things stood: with another value there it is another step.)
            key = wish.any ? `${keyOf(wish.value)} any ${w.go ? placed(w.go) : `${w.step.id} ${show(w.value)}`}` : w.before ? `${keyOf(wish.value)} ${w.step.id} ${this.others}` : `${keyOf(wish.value)} ${wish.op} ${show(wish.than)} | ${this.stand(wish, w)} | ${w.go ? placed(w.go) : `${w.step.id} ${show(w.value)}`}`;
            const by = !w.sure ? '' : ` ${w.go ? this.starts(this.ways(w.go).ways[0] ?? { steps: [] }, w.go)[0]?.id : w.step.id}`, once = `${key} ${this.others}${by}`;
            // (Where nothing that was there brought it about, something that has come since may.)
            if ((!this.failed.has(key) && !this.failed.has(once)) || (w.go && this.fresh(w.go, key))) { next = { ...w, wish, once, before: w.before }; break; }
          }
          if (next) break;
        }
        if (next) break;
      }
      // (Something new is looked for where the whole is at stake, not for one of many places that may set a value.)
      if (!next) { if (await again() || (top && await this.other()) || await again(true)) continue; return this.holds(need) === true; }
      if (next.go) { const v = next.wish.value, was = this.value(v), had = this.tried_.get(key) ?? this.tried_.set(key, new Set()).get(key), mark = () => { for (const x of this.begins(next.go)) had.add(x); }; mark(); const { led } = await this.to(next.go, asked, (led) => this.value(v) !== was || (led && next.sure)), same = this.value(v) === was; mark(); if (led && same && next.sure) { look = { ...next, key }; this.since.set(null, ++this.news); } else this.failed.add(led && same ? key : next.once); continue; }   // (it ran, and the value is what it was: that is not to be had there)
      const was = this.value(next.wish.value), { far, at } = this.far(next.wish);
      if (next.nearer) this.from.set(`${at} ${next.step.id}`, far);
      if (next.value !== undefined) (this.typed_.get(keyOf(next.wish.value)) ?? this.typed_.set(keyOf(next.wish.value), new Set()).get(keyOf(next.wish.value))).add(String(next.value));
      const does = () => this.act(next.step, next.value, next.why), ok = await (next.before ? this.turn(next.step, [next.wish.value], does) : does()), now = this.know(next.wish.value);
      if (ok && next.sure && !field(next.step) && this.value(next.wish.value) === was) { look = { ...next, key }; continue; }
      this.failed.add(ok && !next.wish.any && now && meets(next.wish, now.value) ? next.once : key);
      if (!ok) continue;
      // Read only when another step is done, as a form is when it is sent. When that is what the way begins with, it is as good
      // as true until then; else that step comes now.
      if (field(next.step) && next.step.kind !== 'key' && this.value(next.wish.value) === was) {
        const same = (a, b) => a.path === b.path && a.from === b.from, reads = (s) => s.at.some((a) => (next.step.reads ?? []).some((b) => same(a, b))), k = keyOf(next.wish.value), all = this.page.offers().filter((s) => !field(s)), reader = all.find(reads) ?? all.find((s) => this.gave.get(s.id)?.has(k));   // (by the code, else as it was seen)
        if (reader ? starts.some((s) => s.id === reader.id || reads(s)) : starts.some((s) => !field(s) && s.at.some((a) => inside(a, next.wish.value)))) this.drafts.set(keyOf(next.wish.value), { wish: next.wish, tried: key, step: next.step.id });
        else if (reader) await this.act(reader, undefined, 'it reads what is typed there');
      }
    }
  }
}
