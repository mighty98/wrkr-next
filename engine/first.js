// The first part of a check: what a person at a terminal is told while the rest goes on. The review (its first look at a
// project) and verify (what the walk is sure of already) say it in the same words. Nothing told here is taken back: it
// is in the whole result as well, and a last line says that this was all. Whoever is not at a terminal gets the whole.

const count = (n) => (n === 1 ? 'was' : 'were');

/** One finding of the first part, on two lines. */
export function tellFinding(say, { file, line, title, detail }) {
  say(`${file ? `${file}${line ? `:${line}` : ''} ` : ''}${title}`);
  if (detail) say(`  ${detail}`);
}

/** That there is more to come. when: what the rest waits for; none: the first part holds nothing. */
export const onlyFirst = (when, { none = false } = {}) => `This is only the first part${none ? ', and nothing in it is certainly wrong' : ''}. The rest comes when ${when}.`;

/** That this is all. what: what has been done now; shown: how many findings came first. */
export const complete = (what, shown = 0) => `Complete: ${what}.${shown ? ` ${shown} of these ${count(shown)} in the first part.` : ''}`;
