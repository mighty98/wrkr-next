// An answer held against what the program knows. What it can check it checks: is the thing that was chosen on the list, do the
// quoted words stand in the question, are the lines of a plan lines that were shown, does the control do what was picked
// for it. What contradicts that goes back once, with the contradiction shown (index.js asked), and is somebody's after that.
import { letter } from './names.js';

const flat = (s) => String(s).replace(/\\"/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();

/** Quoted words that stand neither in the question nor in the answer itself, or null. (Of a question with a picture nobody can say: they may stand in there.) */
export function misquoted({ user, images }, why, own = '') {
  if (images?.length) return null;
  const all = `${flat(user)}\n${flat(own)}`, no = [...String(why ?? '').matchAll(/["“`]([^"“”`]+)["”`]/g)].map((m) => m[1]).find((x) => !all.includes(flat(x).replace(/[.,;…]+$/, '')));
  return no === undefined ? null : `you quote "${no}", and that stands nowhere in what you were shown`;
}

/** The letter that was chosen is none of the first `of`, or null. */
export const offList = (said, of) => {
  const s = String(said ?? '').trim().replace(/[.\s].*$/, '').toUpperCase();
  return s === 'NONE' || Array.from({ length: of }, (_, i) => letter(i)).includes(s) ? null : `"${said}" is no letter of the list`;
};

/** A plan that names lines nobody showed, or null. */
export const unshown = (plan, windows) => {
  const s = plan.difficulty === 'needs-human' ? null : plan.sites?.find((x) => !windows.some((w) => w.rel === x.file && x.startLine <= w.to && x.endLine >= w.from));
  return !s ? null : `line ${s.startLine} to ${s.endLine} of ${s.file} was not shown to you: a change can only be made where you saw what stands there`;
};

/** What the question says after an answer that contradicts what is known. */
export const oncemore = (data, wrong) => `\n\nYour answer before was:\n${JSON.stringify(data)}\nWhat the program knows contradicts it: ${wrong}. Answer again.`;
