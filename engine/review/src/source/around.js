const AROUND = 12;   // lines before and after

/** The lines around a place, numbered: enough to see what is meant. Whoever needs more looks it up. */
export function linesAround(text, line) {
  if (!text || !line) return '';
  const from = Math.max(1, line - AROUND);
  return text.split(/\r?\n/).slice(from - 1, line + AROUND).map((l, i) => `${from + i} ${l}`).join('\n');
}
