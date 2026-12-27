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
// There is no second place. What stands in the list makes the result neutral and stands in the headline (runs.js); what is
// only a note says nothing that was left out.

const few = (l, n) => `${l.slice(0, n).join(', ')}${l.length > n ? ` and ${l.length - n} more` : ''}`, short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s), SOME = 3;
const RAN = { 'not run': 'your change was never run by this check', unseen: 'your change was not seen running in the browser' };

/** Things of one kind that share a reason, as entries. */
export const entries = (list, why, more = {}) => [...new Set(list)].map((what) => ({ what, why, ...more }));
/** The list of a raw result: first what makes all of it worth nothing, then everything that was entered, each thing once. */
export function openOf(raw) { return listOf(raw).filter((x) => x.led !== false); }
/** What was not looked at and the change does not lead to. */
export const asideOf = (raw) => listOf(raw).filter((x) => x.led === false);
export const ASIDE = 'not looked at, and the change does not lead there';
function listOf(raw) {
  // (What was found without the browser says that the change ran, only not in there.)
  const state = raw?.exercised?.state, none = raw?.not_compared ?? RAN[state === 'not run' && raw.findings?.length ? 'unseen' : state];
  return [...new Map([...(none ? [{ what: 'the screens', why: none, whole: true }] : []), ...(raw?.open ?? [])].map((x) => [JSON.stringify([x.what, x.why, x.after]), x])).values()];
}
/** The list in words, one text for each reason, with the first `n` things it is said of. */
export const openTexts = (list, n = SOME) => [...Map.groupBy(list, (x) => x.why)].map(([why, l]) => (l[0].whole ? why : `${why}: ${few(l.map((x) => `${x.after ? `after ${short(x.after, 60)}, ` : ''}${short(x.what, 120)}`), n)}`));
/**
 * What a summary has of it: { unproven, open, meant }, each in words and only where there is something. unproven: what makes
 * all of it worth nothing, for where nothing was found; beside a finding it is one of what is open. meant: what the AI holds
 * for what the change was made for: that is decided, and said.
 */
export function summaryOf(raw, found = raw?.findings?.length) {
  const list = openOf(raw), none = found ? undefined : list.find((x) => x.whole), left = openTexts(list.filter((x) => x !== none)).join('; '), meant = raw?.meant?.length ?? 0;
  return { ...(none ? { unproven: none.why } : {}), ...(left ? { open: left } : {}), ...(meant ? { meant: `the AI holds ${meant} difference${meant === 1 ? '' : 's'} for what the change was made for` } : {}) };
}
/** For behind what was found, or ''. */
export const besideText = ({ open, meant }) => [open && `open: ${open}`, meant].filter(Boolean).map((x) => `; ${x}`).join('');
/** What stands where nothing was found; null when that is all there is to say. */
export const quietText = (s) => { const more = besideText(s); return s.unproven ? `nothing found, but ${s.unproven}${more}` : more ? `no finding${more}` : null; };
