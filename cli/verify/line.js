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
import { alive, apart, keyOf, literal, meets, truth, values, wanted } from './wish.js';

const show = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return typeof v; } };
const FIELDS = new Set(['type', 'choose', 'toggle', 'key']), field = (s) => FIELDS.has(s.kind);
const placed = ({ path, line, col }) => `${path}:${line}:${col ?? ''}`;
const inside = (at, { path, line }) => at.path === path && at.from <= line && line <= at.to;

/** Every part of a test that the page can be asked for: whole conditions and the plain values in them. */
export function partsOf(node, out = []) {
  if (!node) return out;
  if (node.plain && !node.made && !literal(node)) out.push(node);
  for (const x of node.of ?? []) if (x && typeof x === 'object') partsOf(x, out);
  if (node.means) partsOf(node.means, out);
  return out;
}

export class Pursuit {
  /**
   * reach.at(path, line, col) as the graph gives it.
   * page: { offers(): the steps there are now, [{ id, kind, text, at: [{ path, from, to }], reads: [the same], names, value?, sample?, fills? }],
   *         `at` the functions that hear it, `reads` those that read it when something else is done, `fills` what a step types
   *         itself: [[id, value]]; typed(): Map id -> what stands in that field now; asked(): Map key -> { value }, what each question
   *         came out as last, `live` when that is known without the step that reads it being done; ask(nodes): from now on ask for these; do(step, value, why): could it be done; other(): do one
   *         thing nobody has done yet, false when there is none; back(ids): go to where these steps can be
   *         done and least was done before; over(): is there no time left; near(place): ids of the steps seen to run the function around
   *         it; ran(place): how often it has run }
   */
  constructor(reach, page, { log = () => {} } = {}) {
    this.reach = reach; this.page = page; this.log = log;
    this.moves = new Map();    // value (by place) -> the steps seen to change it: Map id -> { step, from, to, typed }
    this.failed = new Set();   // a wish and what was done for it, as things stood: in vain, or not to be done again before something new was
    this.drafts = new Map();   // value -> what was typed for it: seen only when the step that reads it is done
    this.feeds = new Map();    // field -> the values seen to be what is typed there
    this.asked = new Map(); this.others = 0; this.steps_ = 0; this.begun = new Map(); this.done = () => false;
  }

  /** What the graph knows of a place, asked once. */
  ways(p) { const at = placed(p); if (!this.asked.has(at)) { const got = this.reach.at(p.path, p.line, p.col ?? null), now = (l) => l.map((n) => ({ ...n, test: alive(n.test) })); this.asked.set(at, { ...got, inside: now(got.inside), ways: got.ways.map((w) => ({ ...w, needs: now(w.needs) })) }); } return this.asked.get(at); }
  /** Everything that is asked on the way to a place, and on the way to what sets a value asked there, and so on to the end. */
  nodes(place) {
    const out = [], seen = new Set(), sets = (n) => (literal(n) ? [] : [...(n.from ?? []).map((o) => o.set), ...(n.of ?? []).flatMap((x) => (x && typeof x === 'object' ? sets(x) : [])), ...(n.means ? sets(n.means) : [])].filter(Boolean));
    for (let now = [place]; now.length;) now = now.flatMap((p) => { if (seen.has(placed(p))) return []; seen.add(placed(p)); const { inside, ways } = this.ways(p), needs = [...inside, ...ways.flatMap((w) => w.needs)]; out.push(...needs.flatMap((n) => partsOf(n.test))); return needs.flatMap((n) => sets(n.test)); });
    return out;
  }
  /** How much is wrong on the best way to a place: what has least to be done for it comes first. */
  cost(place) {
    const { ways, inside } = this.ways(place);
    return Math.min(...(ways.length ? ways.map((w) => w.needs) : [[...inside, null]]).map((l) => l.reduce((sum, n) => sum + (n && this.holds(n) !== false ? 0 : (n && this.open(n)[0]?.length) || 1), 0)));
  }
  know = (n) => {
    if (!n.made) return literal(n) ?? this.page.asked().get(keyOf(n)) ?? null;
    const value = truth(n, (x) => (x === n ? null : this.know(x)));
    return value === null ? null : { value };
  };
  value = (n) => show(this.know(n)?.value);

  /** The wishes of a need that are open: ways to make it true, the shortest first; [[]] when it is true. */
  open(need) { return (need.apart ? apart(...need.apart, this.know) : wanted(need, this.know)).map((l) => l.filter((w) => { const k = this.know(w.value); return !(k && meets(w, k.value)) && !this.drafts.has(keyOf(w.value)); })).sort((a, b) => a.length - b.length); }
  /** Is what a need asks so now? null: nobody knows, it was never asked. */
  holds(need) {
    const l = this.open(need);
    if (l.some((w) => !w.length)) return true;
    return this.know(need.test) || l.some((w) => w.some((x) => this.know(x.value))) ? false : null;
  }
  /** The first thing on a way that is not as it has to be; null when nothing is known to stand in it. */
  first(way) { return way.needs.find((n) => this.holds(n) === false) ?? null; }
  distance(way) { const i = way.needs.findIndex((n) => this.holds(n) === false); return i < 0 ? 0 : way.needs.length - i; }

  /** One step, and what it changed of all that is asked. */
  async act(step, value, why) {
    const before = new Map([...this.page.asked()].map(([k, v]) => [k, v.value])), typed = field(step) ? null : [...this.page.typed(), ...(step.fills ?? [])].filter(([, v]) => v !== '');
    if (!(await this.page.do(step, value, why))) return false;
    this.steps_++;
    this.log(`    ${why}: ${step.kind} ${step.text || step.id}${value === undefined ? '' : ` = ${show(value)}`}`);
    this.saw(before, step, value, typed);
    if (!field(step)) { for (const [k, { wish, tried }] of this.drafts) { const now = this.page.asked().get(k); if (!now || !meets(wish, now.value)) this.failed.add(tried); } this.drafts.clear(); }
    return true;
  }
  /** Which values became others by a step. One that is now what stood in one field of all is what is typed there. */
  saw(before, step, value, typed) {
    for (const [k, { value: to }] of this.page.asked()) {
      if (show(before.get(k)) === show(to)) continue;
      const own = typed?.filter(([, v]) => to !== null && typeof to !== 'object' && String(v).trim() === String(to).trim()) ?? [], by = own.length === 1 ? this.page.offers().find((s) => s.id === own[0][0]) : null;
      if (!by && !before.has(k)) continue;   // it was not known before: nothing says that it changed
      const [s, v] = by ? [by, own[0][1]] : [step, value];
      if (!this.moves.has(k)) this.moves.set(k, new Map());
      if (field(s)) (this.feeds.get(s.id) ?? this.feeds.set(s.id, new Set()).get(s.id)).add(k);
      this.moves.get(k).set(`${s.id} ${show(v)}`, { step: s, from: before.get(k), to, typed: v });
    }
  }
  /** One thing nobody has done yet; what it changes is kept in mind like that of any other step. */
  async other() {
    const before = new Map([...this.page.asked()].map(([k, v]) => [k, v.value])), step = await this.page.other();
    this.others++;
    if (step) this.saw(before, step, undefined, null);
    return !!step;
  }

  /** The steps of the page whose function holds this place of the code. */
  heardAt(place) { return this.page.offers().filter((s) => s.at.some((a) => inside(a, place))); }

  /** Steps that may make a wish come true, the surest first: { step, value, why }, or { go }: a place of the code to get to first. */
  *steps(wish, nth) {
    const now = this.know(wish.value)?.value, all = this.page.offers(), offers = new Map(all.map((s) => [s.id, s])), would = values(wish, now, nth);
    const fits = (s) => (s.kind === 'choose' ? [s.value] : s.kind === 'toggle' ? [undefined] : s.kind === 'key' ? [] : [...would.filter((v) => typeof v === 'string' || typeof v === 'number').map(String), ...(s.sample ?? [])]);
    const seen = [...(this.moves.get(keyOf(wish.value))?.values() ?? [])].filter((m) => offers.has(m.step.id)), of = (m) => offers.get(m.step.id), presses = seen.filter((m) => !field(m.step));
    const did = seen.filter((m) => meets(wish, m.to) && show(m.to) !== show(now));
    for (const m of did) yield { step: of(m), value: m.typed, why: 'it did that before' };
    // (In a list each row has a step of its own that does it: the newest row first, for it is the one that was looked at last.)
    for (const m of did) for (const s of all.toReversed()) if (s.id !== m.step.id && s.kind === m.step.kind && s.text === m.step.text && s.at[0] && JSON.stringify(s.at) === JSON.stringify(m.step.at)) yield { step: s, value: m.typed, why: 'it did that in another row' };
    // Buttons seen to put their own words at the end of a text, one after another: then the next ones are on another such button.
    const same = (a, b) => a.toLowerCase() === b.toLowerCase(), adds = presses.filter((m) => typeof m.from === 'string' && typeof m.to === 'string' && m.to.startsWith(m.from) && m.step.text && same(m.to.slice(m.from.length), m.step.text));
    if (typeof now === 'string' && adds.length) {
      const keys = all.filter((s) => !field(s) && s.text), next = (rest) => keys.filter((s) => same(rest.slice(0, s.text.length), s.text)).sort((a, b) => b.text.length - a.text.length)[0];
      const can = (t) => { for (let rest = t; rest; ) { const s = next(rest); if (!s) return false; rest = rest.slice(s.text.length); } return true; }, texts = (Array.isArray(wish.than) && wish.op === 'in' ? wish.than : would).filter((v) => typeof v === 'string' && can(v));
      const goal = texts.find((v) => v.startsWith(now) && v !== now);
      if (goal) yield { step: next(goal.slice(now.length)), why: 'it puts the next letters there' };
      else if (texts.length) for (const m of presses) if (typeof m.from === 'string' && typeof m.to === 'string' && m.to.length < m.from.length) yield { step: of(m), why: 'it takes away what is wrong' };
    }
    const size = (v) => (typeof v === 'number' ? v : Array.isArray(v) || typeof v === 'string' ? v.length : NaN), goal = typeof wish.than === 'number' ? wish.than : NaN;
    if (typeof now === 'number') for (const m of presses) if (Math.abs(size(m.to) - goal) < Math.abs(size(m.from) - goal)) yield { step: of(m), why: 'it brings it nearer' };
    for (const m of seen) if (field(m.step)) for (const value of fits(of(m))) yield { step: of(m), value, why: 'it is what is typed there' };
    // what the code says
    const from = (wish.value.from ?? []).filter((o) => o.kind !== 'constant' || o.set), set = (s, o) => [o, o.set, ...(o.through ?? [])].some((p) => p && [...s.at, ...(s.reads ?? [])].some((a) => inside(a, p)));
    // The keyboard: the key that is asked for, or the next letter of a text that is put together from keys.
    const said = (Array.isArray(wish.than) && wish.op === 'in' ? wish.than : would).filter((v) => typeof v === 'string' && v);
    for (const s of all) if (s.kind === 'key' && (seen.some((m) => m.step.id === s.id) || from.some((o) => o.kind === 'key' || set(s, o)))) {
      const whole = typeof now === 'string' ? said.find((v) => v.startsWith(now) && v !== now) : null;
      for (const k of whole ? [whole[now.length]] : said.filter((v) => v.length === 1)) for (const value of new Set([k, k.toLowerCase()])) yield { step: s, value, why: 'the code reads that key' };
      if (now && !whole && said.length) yield { step: s, value: 'Backspace', why: 'it takes away what is wrong' };
    }
    // (Where it names the field, that one; else any that is read in that place.)
    const known = new Set(from.flatMap((o) => all.filter((s) => field(s) && this.is(s, o.on))));
    for (const o of from) if (o.kind !== 'constant') for (const s of all) if (field(s) && !this.taken(s, keyOf(wish.value)) && (known.size ? known.has(s) : set(s, o))) for (const value of fits(s)) yield { step: s, value, why: 'the code reads it there' };
    const places = new Map(from.filter((o) => o.set && !(o.kind === 'constant' && 'value' in o && !o.through && ![o.value, { true: true, false: false, null: null }[o.value] ?? Number(o.value)].some((v) => meets(wish, v)))).map((o) => [placed(o.set), o.set]));
    // A word that is read only when something else is done, and put together from keys before: all its letters, one after another.
    const typists = (list) => list.filter((s) => (s.kind === 'key' || (!field(s) && [...s.text].length === 1)) && [...places.values()].some((p) => this.ways(p).ways.some((w) => [w.start, ...w.steps].some((q) => s.at.some((a) => inside(a, q))))));
    const words = said.filter((v) => !v.includes(' ')), hands = words.length ? typists(all) : [];
    for (const word of hands.length ? words : []) { const spell = [...word].map((c) => { const s = hands.find((s) => s.kind !== 'key' && same(s.text, c)) ?? hands.find((s) => s.kind === 'key'); return s && { step: s, value: s.kind === 'key' ? c : undefined }; }); if (spell.every(Boolean)) yield { spell, word, why: 'the word, letter by letter' }; }
    for (const [, go] of [...places].map(([k, p]) => [this.cost(p), p, k]).sort((a, b) => a[0] - b[0])) yield { go, why: 'it is set there' };
    // seen to change it, though not known to what end
    for (const m of presses) yield { step: of(m), why: 'it changed it before', once: true };
  }
  /** Is this field known to be another value's, or typed in for one just now? */
  taken(s, key) { const l = this.feeds.get(s.id); return (!!l && !l.has(key)) || [...this.drafts].some(([k, d]) => k !== key && d.step === s.id); }
  /** Is this field the one the code names? */
  is(s, on) { const names = [on?.looked?.text, on?.attrs?.id, on?.attrs?.name].filter((x) => typeof x === 'string').map((x) => x.replace(/^[#.]/, '')); return names.some((n) => s.names?.includes(n)); }

  /**
   * Go for a place of the code. Gives { ran }, and what stood in the way when it did not: { stuck: [need] }, needs that
   * nothing on the page changed; { known: false } when nobody has seen a way there. asked: the places being gone for
   * already, so that nothing is gone for to get to itself. until: is what is wanted of it so, or on its way;
   * whoever asks looks for the best next step then.
   * apart: [was, now], what the line says in the old version and in the new (`changed` of the graph): then it has to run with
   * values for which the two are different.
   */
  async to(place, asked = [], until = null, apart = null) {
    const at = `${placed(place)}${apart ? ' apart' : ''}`, top = !asked.length;
    if (asked.includes(at)) return { ran: false, stuck: [], known: true };
    const got = this.ways(place), stuck = new Map(), was = this.page.ran(place), known = got.ways.length > 0;
    // Nobody is seen who runs it: then what its own function asks is known all the same, and who runs that is seen when it happens.
    const more = apart ? [{ ...apart[0], is: true, of: 'apart', apart, in: got.ways[0]?.steps.at(-1) ?? null, test: { ...apart[0], op: undefined, of: undefined, means: undefined, code: `${apart[0].code} another than ${apart[1].code}`, col: 0 } }] : [];
    const ways = (known ? got.ways : [{ start: null, steps: [], needs: got.inside }]).map((w) => (apart ? { ...w, needs: [...w.needs, ...more] } : w)), gone = new Set(), on = [...asked, at], as_ = `${at} ${top ? '' : this.others}`, begun = this.begun.get(as_) ?? this.begun.set(as_, new Set()).get(as_);
    let acted = false;
    if (top && process.env.WRKR_DEBUG) this.log(`    to ${at}: ${got.ways.length} ways, begins at ${[...new Set(got.ways.map((w) => `${w.start.event} ${placed(w.steps[0] ?? w.start)}`))].join(', ')}; the page has ${this.page.offers().map((s) => `${s.kind} ${s.text}@${s.at.map((a) => `${a.path}:${a.from}-${a.to}`)}`).join(' | ')}`);
    await this.page.ask([...got.inside, ...ways.flatMap((w) => w.needs)].flatMap((n) => (n.apart ? n.apart.flatMap((x) => partsOf(x)) : partsOf(n.test))));
    // To be run once more: something in it has another value now, or nobody was asked yet what it has.
    let due = !apart || apart.some((n) => partsOf(n).some((x) => !this.know(x)));
    if (top) this.done = apart ? () => this.page.apart(...apart, place) : () => this.page.ran(place) > was;
    for (;;) {
      if (this.done()) return { ran: true, stuck: [], known };
      if (this.page.over?.()) return { ran: false, stuck: [...stuck.values()], known, acted };
      const way = ways.filter((w) => !gone.has(w)).map((w) => [this.distance(w), w]).sort((a, b) => a[0] - b[0] || a[1].needs.length - b[1].needs.length)[0]?.[1];
      if (!way) return { ran: false, stuck: [...stuck.values()], known, acted };
      const need = this.first(way), starts = this.starts(way, place), typed = () => [...this.page.typed()].map(([k, v]) => `${k}=${v}`).join(), asks = () => way.needs.map((n) => (this.value(n.test))).join();
      // (What stands in other fields counts for a step that reads them, not for one more letter in a field.)
      const as = (s) => `${s.id} ${s.text} ${asks()} ${field(s) ? '' : `${typed()} ${[...this.drafts.values()].map((d) => d.tried).join()}`}`, start = starts.find((s) => !begun.has(as(s)));
      // What the step itself reads is known only when it is done, and another row of a list has another answer.
      if (start && due && (!need || this.own(need, starts))) {
        begun.add(as(start));
        if (!(await this.act(start, field(start) ? start.sample?.[0] ?? start.value : undefined, 'it begins there'))) continue;
        due &&= !apart;
        begun.add(as(start));   // what it asks is known now, and it was done
        acted = true;
        if (!top && until()) return { ran: true, stuck: [], known, acted };
        continue;
      }
      if (need) { const was = this.steps_, had = new Set(starts.map((s) => s.id)), more = () => this.own(need, starts) && this.starts(way, place).some((s) => !had.has(s.id)); if (!(await this.work(need, on, starts, more))) { stuck.set(keyOf(need), need); gone.add(way); } if (apart && this.steps_ > was) { due = true; begun.clear(); } continue; }
      // Nothing stands in it, and what begins it is not here, or was done and did not lead there: such a way is no way.
      if (starts.length || !top || !(await this.other())) gone.add(way);
    }
  }
  /** What a way begins with, as the page has it now: what is pressed before what is typed. */
  starts(way, place) {
    const near = new Set(this.page.near(place)), all = this.page.offers(), hit = way.start ? all.filter((s) => (way.start.event === 'load' ? s.kind === 'open' : [way.start, ...way.steps].some((p) => s.at.some((a) => inside(a, p))))) : [];
    return [...new Set([...hit, ...all.filter((s) => near.has(s.id))])].sort((a, b) => field(a) - field(b));
  }
  /** Is what a need asks read by one of these steps itself, and known to nobody before? */
  own(need, starts) { return !!need.in && starts.some((s) => !field(s) && s.at.some((a) => inside(a, need) && a.from <= need.in.line && need.in.line <= a.to)) && !partsOf(need.test).some((n) => this.page.asked().get(keyOf(n))?.live); }

  /** Make one need come true: false when nothing on the page did. more: is there another row to begin with now? Only that can say what it asks of it. */
  async work(need, asked, starts, more) {
    const top = asked.length === 1, typed = () => [...this.page.typed()].filter(([, v]) => v !== '').length;
    for (;;) {
      const open = this.open(need);
      if (this.done() || this.holds(need) === true || more()) return true;
      if (this.page.over?.()) return false;
      let next = null, key = null, dead = null;
      for (const path of open) {
        for (const wish of path) {
          for (const w of this.steps(wish, typed())) {
            // (Tried in vain is tried as things stood: with another value there it is another step.)
            key = wish.any ? `${keyOf(wish.value)} any ${w.go ? placed(w.go) : w.word ?? `${w.step.id} ${show(w.value)}`}` : w.once ? `${keyOf(wish.value)} ${w.step.id} ${this.others}` : `${keyOf(wish.value)} ${wish.op} ${show(wish.than)} | ${this.value(wish.value)} | ${w.go ? placed(w.go) : w.word ?? `${w.step.id} ${show(w.value)}`}`;
            dead = w.go ? `${keyOf(wish.value)} not by ${placed(w.go)}` : null;
            if (!this.failed.has(key) && !this.failed.has(`${key} ${this.others}`) && !this.failed.has(dead)) { next = { ...w, wish }; break; }
          }
          if (next) break;
        }
        if (next) break;
      }
      // (Something new is looked for where the whole is at stake, not for one of many places that may set a value.)
      if (!next) { if (top && await this.other()) continue; return this.holds(need) === true; }
      if (next.go) { const v = next.wish.value, was = this.value(v), r = await this.to(next.go, asked, () => this.value(v) !== was); if (!r.acted || next.wish.any) this.failed.add(`${key} ${this.others}`);
        // Done with nothing in its way, and the value is what it was: it is not set there after all.
        if (r.acted && !r.stuck.length && this.value(v) === was) this.failed.add(dead);
        continue;
      }
      if (next.spell) {
        this.failed.add(key);
        // (from where nothing is typed yet)
        if (!(await this.page.back([...new Set(next.spell.map((x) => x.step.id))]))) continue;
        for (const { step, value } of next.spell) if (!(await this.act(step, value, next.why))) break;
        this.drafts.set(keyOf(next.wish.value), { wish: next.wish, tried: key, step: null });
        continue;
      }
      const was = this.value(next.wish.value);
      const ok = await this.act(next.step, next.value, next.why), now = this.know(next.wish.value);
      this.failed.add(ok && !next.wish.any && now && meets(next.wish, now.value) ? `${key} ${this.others}` : key);
      if (!ok) continue;
      // Read only when another step is done, as a form is when it is sent. When that is what the way begins with, it is as good
      // as true until then; else that step comes now.
      if (field(next.step) && next.step.kind !== 'key' && this.value(next.wish.value) === was) {
        const same = (a, b) => a.path === b.path && a.from === b.from, reads = (s) => s.at.some((a) => (next.step.reads ?? []).some((b) => same(a, b))), reader = this.page.offers().find((s) => !field(s) && reads(s));
        if (reader ? starts.some(reads) : starts.some((s) => !field(s) && s.at.some((a) => inside(a, next.wish.value)))) this.drafts.set(keyOf(next.wish.value), { wish: next.wish, tried: key, step: next.step.id });
        else if (reader) await this.act(reader, undefined, 'it reads what is typed there');
      }
    }
  }
}
