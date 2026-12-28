// Every difference that was seen, and how it ended. There is no other way from a look at two versions into the result: what
// is seen goes in here (take), and it comes out as one of three:
//
//   told      a finding stands for it
//   meant     the AI was asked about it, and holds it for what the change was made for
//   open      neither, and why
//
// It goes in as open. So what nobody decided about is said to be open, and nothing can be dropped on the way.

/** Why a difference is open. `apart`: the two versions were seen to part there; what has none is no difference anybody saw between two pages. */
export const WHY = {
  waiting: { text: 'seen to differ, and not tried again before the check came to its end', apart: true },
  again: { text: 'seen to differ, and not again after the same steps', apart: true },
  once: { text: 'seen to differ once: the server keeps what it was sent and cannot be started anew here, so the same steps are not the same twice', apart: true },
  time: { text: 'seen to differ, and not tried often enough before the time was over', apart: true },
  between: { text: 'one version showed it some times and other times not', apart: true },
  steps: { text: 'seen to differ where the same steps did not bring the old version again', apart: true },
  moment: { text: 'gone wrong in the new version while the old one stood at an earlier moment, and may still have come to the same', apart: true },
  request: { text: 'gone wrong after a request only the new version makes, which this check did not let through', apart: true },
  stopped: { text: 'seen to differ before the app was stopped by this check', apart: true },
  order: { text: 'the requests go out in another order, and no screen showed it' },
  varies: { text: 'both versions show something else there each time, also by themselves, so it was not compared' },
  moves: { text: 'it differs, and there one version was seen to show something else by itself after the same steps, so it cannot be held against the change', apart: true },
  held: { text: 'the versions hold another value there, and no screen showed it' },
};
const SOME = 3, few = (l, n = SOME) => `${l.slice(0, n).map((x) => `"${x}"`).join(', ')}${l.length > n ? ` and ${l.length - n} more` : ''}`;

export class Seen {
  #all = new Map();
  /**
   * A difference that was seen: what it is known by; after which steps it came (`after`) and what it was, in words; the
   * changed lines that ran in the last of them, the page and the steps. `was` and `now`: what each version showed there,
   * each time. ran: may a changed line have run by then, in either version? Gives its entry.
   */
  take(key, { after = '', what = '', lines = [], route = null, acts = [], was = [], now = [], why = 'waiting', ran = true }) {
    let x = this.#all.get(key);
    if (!x) this.#all.set(key, (x = { after, what, route, acts, lines: new Set(), was: new Set(), now: new Set(), times: 0, how: 'open', why, ran: false }));
    x.times++; x.ran ||= ran;
    for (const [k, l] of Object.entries({ lines, was, now })) for (const v of l) x[k].add(v);
    return x;
  }
  /** How it ended; the last word counts, as what was seen early is looked at again at the end. */
  end(x, how, why = null) { x.how = how; x.why = why; x.in = null; }
  /** It is one or more others: they say it, each as it ends itself. */
  same(x, others) { if (!others.length) return this.end(x, 'open', 'again'); x.in = others; for (const o of others) for (const l of x.lines) o.lines.add(l); }
  /** What is another each time in both versions, at a place of a page: one entry a place, with all that was seen there. */
  varies(list, more) { return list.map(({ one, ...v }) => this.take(`${one ? 'moves' : 'varies'} ${more.at} ${v.at ?? v.was[0] ?? v.now[0]}`, { ...more, ...v, why: one ? 'moves' : 'varies' })); }
  /** What one version showed some times and other times not, beside a difference that is told by itself. */
  between(list, more) { for (const x of list) this.end(this.take(`open ${more.at} ${x.at ?? x.now[0]}`, { ...more, ...x }), 'open', x.why ?? 'between'); }
  /** The check of the app was given up: nothing that was seen is told, and all of it is said. */
  stopped() { for (const x of this.all()) if (x.how !== 'open' || WHY[x.why].apart) this.end(x, 'open', 'stopped'); }
  all() { return [...this.#all.values()].filter((x) => !x.in); }
  /** With a reason in words and, where the versions were seen to part, `apart`: as it goes into the list of what is open (open.js). */
  list(how = null) {
    return this.all().filter((x) => !how || x.how === how).map(({ in: _, ...x }) => ({ ...x, ...(WHY[x.why] ? { why: WHY[x.why].text } : {}), ...(WHY[x.why]?.apart ? { apart: true } : x.ran ? {} : { idle: true }), lines: [...x.lines], was: [...x.was], now: [...x.now], what: x.now.size ? `before ${few([...x.was])}, now ${few([...x.now])}` : x.what }));
  }
}
