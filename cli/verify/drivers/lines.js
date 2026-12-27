// Which of the changed lines ran in a call whose answers were compared? "The same answers" is only said of a function when
// the change in it ran, and what of a change did not run is told, line by line. (marks.js puts the marks that say it.)
import { languageOf } from '../../../engine/graph/index.mjs';
import { WHY } from './ends.js';
import { markLines, notRun } from './marks.js';

const WORD = /[\p{L}_$][\p{L}\p{N}_$]*/gu;
const SIDES = ['base', 'head'];
// How a call can end (calls.js compareRuns) so that what ran in it was compared.
const COMPARED = new Set(['same', 'unread', 'beside', 'chance', 'goesOn', 'differs']);
const meet = ([a, b], [c, d]) => a <= d && c <= b;

/** Line numbers in words: `5, 7 to 9`. */
export const spans = (list) => {
  const out = [];
  for (const l of list) if (out.length && out.at(-1)[1] === l - 1) out.at(-1)[1] = l; else out.push([l, l]);
  return out.map(([a, b]) => (a === b ? `${a}` : `${a} to ${b}`)).join(', ');
};
const several = (list, one, more) => `${list.length === 1 ? one : more} ${spans(list)}`;

/** These names of a file, and those whose values are worked out from them. (declared: [{ name, range, field? }]) */
function workedOut(declared, text, names) {
  const out = new Set(names), rows = text.split('\n'), uses = declared.map((d) => [d.name, new Set(rows.slice(d.range[0] - 1, d.range[1]).join('\n').match(WORD))]);
  for (const x of out) for (const [name, words] of uses) if (words.has(x)) out.add(name);
  return out;
}

export class Lines {
  #files = new Map();   // path -> { lang, sides: [what markLines gives, for base and head] or null, ranges, declared, texts, links }
  #ran = new Set();
  #loaded = new Set();   // what ran while a file was loaded, before any call
  #throws = new Set();
  #next = 1;

  /**
   * A changed file. Of both sides: `texts`, `declared` (what stands outside its functions and has a name), `other` (names of
   * other files that are not the same any more), `links` (lines that only say which name stands for what). ranges: calls.js
   * changedRanges. Resolves to { brought: the names its changed lines bring from other files, head: the ranges there of what is code on either side }.
   */
  async add(path, { texts: [base, head], ranges, declared, other = [[], []], links = [new Set(), new Set()] }) {
    // (Both as they are on the disk: the lines of a checkout end alike.)
    const texts = [head.includes('\r\n') ? base.replace(/\r?\n/g, '\r\n') : base, head], sides = [];
    for (const [i, side] of SIDES.entries()) {
      const own = ranges.lines[side], changed = declared[i].filter((d) => own.some((r) => meet(d.range, r))).map((d) => d.name);
      const names = new Map([...workedOut(declared[i], texts[i], [...changed, ...other[i]])].map((n) => [n, declared[i].some((d) => d.name === n && d.field)]));
      const marks = await markLines(path, texts[i], own, { names, from: this.#next });
      sides.push(marks && { ...marks, any: marks.next > this.#next });
      this.#next = marks?.next ?? this.#next;
      for (const n of marks?.throws ?? []) this.#throws.add(n);
    }
    this.#files.set(path, { lang: languageOf(path), sides: sides.includes(null) ? null : sides, ranges, declared, texts, links });
    const says = (i, range) => ranges.lines[SIDES[i]].includes(range) && [...sides[i].lines.keys()].some((l) => meet(range, [l, l]));
    return { brought: sides[1]?.brought ?? [], head: ranges.head.filter((r, k) => sides.includes(null) || says(1, r) || says(0, ranges.base[k])) };
  }

  /** What the guests of one language load with marks in it: [of base, of head], each { path: ... } (guests.js) or undefined. */
  marked(lang) {
    return SIDES.map((_, i) => { const all = [...this.#files].filter(([, f]) => f.lang === lang && f.sides?.[i].any); return all.length ? Object.fromEntries(all.map(([p, f]) => [p, lang === 'python' ? f.sides[i].at : f.sides[i].text])) : undefined; });
  }

  /** What ran while a file was loaded: what it made is seen by whoever reads that. */
  loaded(ran) { for (const n of ran) this.#loaded.add(n); }

  /** Has a file no changed line, on either side, that is code? */
  idle(path) { const { sides } = this.#files.get(path); return !!sides && sides.every((m) => !m.lines.size); }

  /**
   * What ran in a call of both versions that ended so: was something of the change in it? (Of one that fails on both, what
   * came before the failure is known to have run only when the code itself says that it fails.)
   */
  pass(ran, end) {
    if (!COMPARED.has(end) && !(['failed', 'later'].includes(end) && ran.some((n) => this.#throws.has(n)))) return false;
    for (const n of ran) this.#ran.add(n);
    return ran.length > 0;
  }

  /** The changed lines of a file nothing was seen of: [{ side, line, why: 'line' | 'part' (some of it) | 'said' | 'blind', head: where that is now, gap }]. */
  #left({ sides, ranges, declared, texts, links }) {
    const out = [];
    for (const [i, m] of sides.entries()) {
      const did = (n) => this.#ran.has(n) || this.#loaded.has(n), missed = new Set(notRun(m.lines, { has: did }));
      const read = (line) => [...workedOut(declared[i], texts[i], declared[i].filter((d) => meet(d.range, [line, line])).map((d) => d.name))].some((n) => m.reads.get(n)?.some((k) => this.#ran.has(k)));
      for (const [line, x] of [...m.lines].sort(([a], [b]) => a - b)) {
        const outside = x.marks.length ? !x.marks.some((n) => this.#ran.has(n)) : x.loads && !x.brings && !links[i].has(line);
        const why = missed.has(line) ? (x.marks.some(did) ? 'part' : 'line') : x.blind ? 'blind' : outside && !read(line) ? 'said' : null;
        if (!why) continue;
        const at = ranges[SIDES[i]].findIndex((r) => meet(r, [line, line]) && ranges.lines[SIDES[i]].includes(r));
        out.push({ side: SIDES[i], line, why, at, head: i ? [line, line] : ranges.head[at], gap: !i && !ranges.lines.head.includes(ranges.head[at]) });
      }
    }
    // (A place that is told as it is now is not told once more as it was.)
    return out.filter((x) => x.side === 'head' || !out.some((y) => y.side === 'head' && y.at === x.at));
  }

  /**
   * Give what did not run its end. met: [{ path, entry, it, ran, unmarked }], every export the change reaches; hidden: Map(path ->
   * [{ range }]), the functions that are told already as not reached; told: files that are told as a whole.
   */
  tell(ends, { met, hidden, told }) {
    for (const x of met) {
      x.known = !x.unmarked && [...this.#files.values()].every((f) => f.lang !== languageOf(x.path) || f.sides);
      if (!x.known) { x.it.but.push('which of the changed lines ran is not known'); continue; }
      const f = this.#files.get(x.path), { value, turned, covers = [] } = x.entry;
      // (What is worked out where it stands ran when the file was loaded, and what cannot be told is told as that.)
      const itself = covers.some((c) => (f?.sides[1].lines ? [...f.sides[1].lines] : []).some(([l, m]) => meet(c.range, [l, l]) && (m.blind || (c.made && !m.marks.length))));
      if (!x.ran && !value && !turned && !itself) ends.unrun(x.it);
    }
    for (const [path, f] of this.#files) {
      if (!f.sides || told.has(path)) continue;
      const mine = met.filter((x) => x.path === path), but = new Map();
      if (mine.some((x) => x.unmarked)) continue;
      for (const x of this.#left(f)) {
        const within = (range, side) => (side === x.side ? meet(range, [x.line, x.line]) : x.gap ? range[0] <= x.head[0] && x.head[1] <= range[1] : meet(range, x.head));
        // (An entry of a file that was read on both sides says for each where it is.)
        const over = mine.filter(({ entry }) => (entry.covers ?? []).some((c) => (entry.both ? c.side === x.side : true) && within(c.range, c.side ?? 'head')));
        if (x.why === 'said' && over.some(({ entry, it }) => (it.end?.is === 'same' || it.differences.length) && entry.covers.some((c) => c.made && within(c.range, c.side ?? 'head')))) continue;
        if (over.length) for (const { it } of over) (but.get(it) ?? but.set(it, []).get(it)).push(x);
        else if (!(hidden.get(path) ?? []).some((h) => within(h.range, 'head'))) ends.open(ends.enter('line', `${path}:${x.line}${x.side === 'base' ? ' as it was before' : ''}`, path), WHY[x.why === 'part' ? 'line' : x.why]);
      }
      for (const [it, all] of but) {
        const of = (why, side) => all.filter((x) => x.why === why && (!side || x.side === side)).map((x) => x.line);
        const [now, part, was, said, blind] = [of('line', 'head'), of('part', 'head'), of('line', 'base').concat(of('part', 'base')), of('said'), of('blind')];
        const not = 'the calls that were compared did not run';
        if (now.length) it.but.push(`${not} changed ${several(now, 'line', 'lines')}`);
        if (part.length) it.but.push(`${not} all of changed ${several(part, 'line', 'lines')}`);
        if (was.length) it.but.push(`${not} all of ${several(was, 'line', 'lines')} as ${was.length === 1 ? 'it was' : 'they were'} before the change`);
        if (said.length) it.but.push(`nothing read what changed ${several(said, 'line', 'lines')} ${said.length === 1 ? 'says' : 'say'}`);
        if (blind.length) it.but.push(`whether changed ${several(blind, 'line', 'lines')} ran cannot be told`);
      }
    }
  }
}
