// All that a verify did not look at, or did not decide, in one list. Whoever knows of something enters it, in words:
//
//   what     what was not looked at: a line, a step, a page, a function. Of a difference: what each version showed
//   why      why not. In the headline what has the same reason stands together
//
// and beside these whatever else is known: `after` which steps, on which page, with which of the changed `lines`. An entry
// with `whole` says it of the whole check: nothing was compared.
//
// Could the change reach it? Who enters it says so where that is known: `led: false`, it cannot have made it or does not lead
// there. That costs no pass, and is named all the same (asideOf). Whatever nobody can say it of is open. `idle`: no changed
// line had run by then, which says so only where all of the change is code that is seen running (index.js).
//
// `settled`: nobody tried it, and it cannot matter as far as anybody could work out: the old and the new code of every changed
// place gave the same for more than what was met (answers.js, settled). That costs no pass either, and stands apart.
// `seen`: what the app did, in both versions alike, and nobody would want (its page went down): that is said beside a pass, by
// name. `between`: one of the two did it and the other did not: with one of these nothing is settled.
//
// There is no second place. What stands in the list makes the result neutral and stands in the headline (runs.js); what is
// only a note says nothing that was left out.

const few = (l, n, all = '') => `${l.slice(0, n).join(', ')}${l.length > n ? ` and ${l.length - n} more${all && `; all ${l.length} are in ${all}`}` : ''}`, short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s), SOME = 3;
const RAN = { 'not run': 'your change was never run by this check', unseen: 'your change was not seen running in the browser' };

/** Things of one kind that share a reason, as entries. */
export const entries = (list, why, more = {}) => [...new Set(list)].map((what) => ({ what, why, ...more }));
/** The list of a raw result: first what makes all of it worth nothing, then everything that was entered, each thing once. */
export function openOf(raw) { return listOf(raw).filter((x) => x.led !== false && !x.settled); }
/** Does it pass by what was worked out of the old and the new code (answers.js, settled)? */
const rests = (raw, found = raw?.findings?.length) => !!raw?.settled && !found && !openOf(raw).length;
/** What such a pass rests on, in a line of its own; then what was not looked at and does not count against a pass, and why it does not. */
export const asideOf = (raw) => [...(rests(raw) ? [{ what: 'the pass', why: raw.settled.text, whole: true, rests: true }] : []), ...listOf(raw).filter((x) => x.led === false || x.settled)];
const ASIDE = [['What the pass rests on', (x) => x.rests], ['Not looked at, and the change does not lead there', (x) => !x.settled && !x.rests], ['Seen in both versions alike', (x) => x.settled && x.seen], ['Not tried, and apart from the result, for nothing differed in what was tried', (x) => x.settled && !x.seen]];
/** That in words, as a title with its lines: [[title, [text]]]. n, all: as with openTexts. */
export const asideTexts = (list, n = Infinity, all = '') => ASIDE.flatMap(([title, of]) => { const l = list.filter(of); return l.length ? [[title, openTexts(l, n, all)]] : []; });
function listOf(raw) {
  // (What was found without the browser says that the change ran, only not in there.)
  const state = raw?.exercised?.state, none = raw?.not_compared ?? RAN[state === 'not run' && raw.findings?.length ? 'unseen' : state];
  return [...new Map([...(none ? [{ what: 'the screens', why: none, whole: true }] : []), ...(raw?.open ?? [])].map((x) => [JSON.stringify([x.what, x.why, x.after]), x])).values()];
}
/** The list in words, one text for each reason, with the first `n` things it is said of. all: where every one of them stands, said where some are left out. */
export const openTexts = (list, n = SOME, all = '') => [...Map.groupBy(list, (x) => x.why)].map(([why, l]) => (l[0].whole ? why : `${why}: ${few(l.map((x) => `${x.after ? `after ${short(x.after, 60)}, ` : ''}${short(x.what, 120)}`), n, all)}`));
/**
 * What a summary has of it: { unproven, open, meant, tried }, each in words and only where there is something. unproven: what makes
 * all of it worth nothing, for where nothing was found; beside a finding it is one of what is open. meant: what the AI holds
 * for what the change was made for: that is decided, and said. tried: what a pass rests on where not everything was looked at.
 */
export function summaryOf(raw, found = raw?.findings?.length) {
  const list = openOf(raw), none = found ? undefined : list.find((x) => x.whole), left = openTexts(list.filter((x) => x !== none)).join('; '), meant = raw?.meant?.length ?? 0, off = asideOf(raw).filter((x) => x.settled), alike = openTexts(off.filter((x) => x.seen)).join('; '), apart = off.filter((x) => !x.seen).length;
  return { ...(none ? { unproven: none.why } : {}), ...(left ? { open: left } : {}), ...(meant ? { meant: `the AI holds ${meant} difference${meant === 1 ? '' : 's'} for what the change was made for` } : {}), ...(rests(raw, found) ? { tried: `${raw.settled.text}${alike ? `; and in both versions: ${alike}` : ''}${apart ? `; ${apart} thing${apart === 1 ? '' : 's'} not tried stand${apart === 1 ? 's' : ''} apart` : ''}` } : {}) };
}
/** For behind what was found, or ''. */
export const besideText = ({ open, meant }) => [open && `open: ${open}`, meant].filter(Boolean).map((x) => `; ${x}`).join('');
/** What stands where nothing was found; null when that is all there is to say. */
export const quietText = (s) => { const more = besideText(s); return s.tried ? `${s.tried}${more}` : s.unproven ? `nothing found, but ${s.unproven}${more}` : more ? `no finding${more}` : null; };
