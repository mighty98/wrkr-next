// Whose fault it was: a word of the browser, or a slip in our own code.
//
// A page can go down, stop answering or not open. That belongs to the app and is told of it, and it comes as an error
// somebody threw on purpose: Playwright's, or ours (stage.js). What JavaScript itself throws here, because something is
// called that is no function or a name is not there, comes from no page: an error on a page gets to us as text in an
// Error of Playwright's. So whoever goes on after an error asks here first. A slip goes up, to where it is told as ours.
import { basename } from 'node:path';

/** Thrown by JavaScript itself, in this program. (What Node throws of the same kind, for a dead connection or an address that is none, says so by a code or a cause.) */
export const slip = (e) => [TypeError, ReferenceError, RangeError, SyntaxError].some((K) => e instanceof K) && e.code === undefined && e.cause === undefined;
/** Goes on only after an error that is not ours. */
export const raise = (e) => { if (slip(e)) throw e; };
/** For a `catch`: `value`, unless the error is ours. */
export const or = (value) => (e) => { raise(e); return value; };
/** An error in words, one line; ours with the place it came from. */
export function inWords(e) {
  const line = String(e?.message ?? e).split('\n')[0];
  if (!slip(e)) return line;
  const at = /\(?([^()\s]+):(\d+):\d+\)?$/m.exec(String(e.stack ?? '').split('\n').slice(1).join('\n'));
  return `${line}${at ? ` (${basename(at[1])}:${at[2]})` : ''}`;
}
/** The same, and for ours also that it is ours. */
export const blame = (e) => (slip(e) ? `the check itself went wrong: ${inWords(e)}. That is a fault of this check, not of your change` : inWords(e));
