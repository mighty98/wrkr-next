// What the review found and could not decide, because something that can explain it is not seen: no finding, and never nothing.
// A report carries it as details.undecided: [{ title, why, file, line }]. `title` is what was found, `why` what is not seen, and where.
export const UNDECIDED = 'Found, but not decided (please look)';

/** Those of several reports. */
export const undecidedOf = (reports) => reports.flatMap((r) => r?.details?.undecided ?? []);

export const undecidedLine = (x) => `${x.title} (${x.file}${x.line ? `:${x.line}` : ''}). Not decided: ${x.why}.`;

export const undecidedCount = (n) => `${n} possible problem${n === 1 ? '' : 's'} could not be decided`;
