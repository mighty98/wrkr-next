// Every difference that was seen, and how it ended. There is no other way from a look at two versions into the result: what
// is seen goes in here (take), and it comes out as one of three:
//
//   told      a finding stands for it
//   meant     the AI was asked about it, and holds it for what the change was made for
//   open      neither, and why
//
// It goes in as open. So what nobody decided about is said to be open, and nothing can be dropped on the way.

/** Why a difference is open. `many` says it of some of them, after their number; what has none is no difference anybody saw between two pages (besideFindings). */
export const WHY = {
  waiting: { one: 'it was not tried again before the check came to its end', many: 'not tried again before the check came to its end' },
  again: { one: 'the same steps did not show it again', many: 'not there again after the same steps' },
  time: { one: 'the time was over before it had shown itself often enough', many: 'not tried often enough before the time was over' },
  between: { one: 'one version showed it some times and other times not', many: 'there some times and other times not' },
  steps: { one: 'the old version could not be brought there again by the same steps', many: 'in a place the old version did not come to again' },
  moment: { one: 'it went wrong in the new version while the old one stood at an earlier moment, and may still have come to the same', many: 'gone wrong while the old version stood at an earlier moment' },
  request: { one: 'it went wrong after a request only the new version makes, which this check did not let through', many: 'gone wrong after a request this check did not let through' },
  stopped: { one: 'the app was stopped by this check before that was certain', many: 'seen before the app was stopped' },
  order: { one: 'the requests go out in another order, and no screen showed it' },
  varies: { one: 'both versions show something else there each time, also by themselves: whether what they show is of the same kind was not judged' },
  held: { one: 'no screen showed it' },
};
const ORDER = Object.keys(WHY), SOME = 3, few = (l, n = SOME) => `${l.slice(0, n).map((x) => `"${x}"`).join(', ')}${l.length > n ? ` and ${l.length - n} more` : ''}`;

export class Seen {
  #all = new Map();
  /**
   * A difference that was seen: what it is known by; after which steps it came (`after`) and what it was, in words; the
   * changed lines that ran in the last of them, the page and the steps. `was` and `now`: what each version showed there,
   * each time. Gives its entry.
   */
  take(key, { after = '', what = '', lines = [], route = null, acts = [], was = [], now = [], why = 'waiting' }) {
    let x = this.#all.get(key);
    if (!x) this.#all.set(key, (x = { after, what, route, acts, lines: new Set(), was: new Set(), now: new Set(), times: 0, how: 'open', why }));
    x.times++;
    for (const [k, l] of Object.entries({ lines, was, now })) for (const v of l) x[k].add(v);
    return x;
  }
  /** How it ended; the last word counts, as what was seen early is looked at again at the end. */
  end(x, how, why = null) { x.how = how; x.why = why; x.in = null; }
  /** It is one or more others: they say it, each as it ends itself. */
  same(x, others) { if (!others.length) return this.end(x, 'open', 'again'); x.in = others; for (const o of others) for (const l of x.lines) o.lines.add(l); }
  /** What is another each time in both versions, at a place of a page: one entry a place, with all that was seen there. */
  varies(list, more) { return list.map((v) => this.take(`varies ${more.at} ${v.at ?? v.was[0]}`, { ...more, ...v, why: 'varies' })); }
  /** What one version showed some times and other times not, beside a difference that is told by itself. */
  between(list, more) { for (const x of list) this.end(this.take(`open ${more.at} ${x.at ?? x.now[0]}`, { ...more, ...x }), 'open', x.why ?? 'between'); }
  /** The check of the app was given up: nothing that was seen is told, and all of it is said. */
  stopped() { for (const x of this.all()) if (x.how !== 'open' || WHY[x.why].many) this.end(x, 'open', 'stopped'); }
  all() { return [...this.#all.values()].filter((x) => !x.in); }
  list(how = null) {
    return this.all().filter((x) => !how || x.how === how).map(({ in: _, ...x }) => ({ ...x, lines: [...x.lines], was: [...x.was], now: [...x.now], what: x.now.size ? `before ${few([...x.was])}; now ${few([...x.now])}` : x.what }));
  }
}

const TIMES = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/** What became of all that was seen and is no finding, for the headline: { seen, meant, beside }, each in words and only where there is something. */
export function besideFindings(open = [], meant = []) {
  const of = (k) => open.filter((x) => x.why === k).length, seen = open.filter((x) => WHY[x.why].many).length;
  // (One pair says what a number does not: `1000` and `undefined-1`. First from where the changed lines ran just then.)
  const pair = open.filter((x) => x.why === 'varies' && x.was?.length && x.now?.length).sort((a, b) => !!b.lines?.length - !!a.lines?.length)[0], one = (l) => `"${l[0].length > 60 ? `${l[0].slice(0, 59)}…` : l[0]}"`;
  return {
    ...(seen ? { seen: `${TIMES(seen, 'difference was', 'differences were')} seen and not settled (${ORDER.filter((k) => WHY[k].many && of(k)).map((k) => `${of(k)} ${WHY[k].many}`).join(', ')})` } : {}),
    ...(meant.length ? { meant: `the AI holds ${TIMES(meant.length, 'difference', 'differences')} for what the change was made for` } : {}),
    ...(of('varies') + of('held') + of('order') ? { beside: [of('varies') && `${TIMES(of('varies'), 'place shows', 'places show')} something else each time in both versions, which was not compared${pair ? ` (${of('varies') > 1 ? 'one of them: ' : ''}before ${one(pair.was)}, now ${one(pair.now)})` : ''}`, of('held') && `the versions hold ${TIMES(of('held'), 'other value', 'other values')} that no screen showed`, of('order') && `the requests go out in another order in ${TIMES(of('order'), 'place', 'places')}`].filter(Boolean).join('; ') } : {}),
  };
}
