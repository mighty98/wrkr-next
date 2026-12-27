// What git leaves out of a version, by its .gitignore files: whether some path is, and whether a file of some kind could stand
// in a folder and nobody would see it.

/** A name that a pattern takes and that ends with `end`, or null. `*.pb.*` and `.go` give `x.pb.go`. Read from the end: what is left of the ending has to fit what is left of the pattern. */
export function named(pattern, end) {
  const parts = pattern.match(/\\[^]|\[!?\]?[^\]]*\]|\*+|[^]/g) || [];
  const back = (i, left) => {
    if (i < 0) return left ? null : '';
    const p = parts[i], last = left.at(-1);
    if (p[0] === '*') { for (let k = left.length; k >= 0; k--) { const got = back(i - 1, left.slice(0, left.length - k)); if (got !== null) return `${got}x${left.slice(left.length - k)}`; } return null; }
    const is = p === '?' ? null : p.length > 2 && p[0] === '[' ? new RegExp(p.replace(/^\[!/, '[^')) : p.at(-1), fits = (c) => is === null || (typeof is === 'string' ? c === is : is.test(c));
    const c = left ? (fits(last) ? last : null) : typeof is === 'string' ? is : [...'xaA0_-.'].find(fits);
    const got = c === null || c === undefined ? null : back(i - 1, left.slice(0, -1));
    return got === null ? null : got + c;
  };
  return back(parts.length - 1, end);
}

export class Ignored {
  /** `rules`: () => the texts of the .gitignore files. `ask`: (paths) => Map of those that git would not take in, each with the line that says so { path, line, text }; null when git cannot say it. */
  constructor(rules, ask) { this.rules = rules; this.ask = ask; this.kept = new Map(); }

  /** Which of these paths git would not take in; null when that is not known. */
  of(paths) { return this.ask(paths); }
  /**
   * Of these folders, those in which a file with one of these endings could stand that git leaves out: Map folder -> the line that says so.
   * Null when that is not known. Git is asked itself, with a name made for each line that can take such a file. `not`: names
   * that the language passes over; `has`: is this file there? Then it is seen.
   */
  kinds(folders, { ends, not }, has) {
    this.last ||= [...new Set(this.rules().flatMap((t) => t.split(/\r?\n/)).filter((l) => l && !/^[#!]/.test(l)).map((l) => l.replace(/(?<!\\)\s+$/, '').replace(/\/+$/, '').split('/').at(-1)))];
    if (!this.last.length) return new Map();
    // (the plain name stands for a folder that is left out as a whole)
    const names = [...new Set(ends.flatMap((e) => ['*', ...this.last].map((l) => named(l, e))).filter((n) => n && !not.test(n)))];
    const out = this.ask(folders.flatMap((f) => names.map((n) => f + n).filter((p) => !has(p))));
    return out && new Map([...out].map(([p, by]) => [p.slice(0, p.lastIndexOf('/') + 1), by]));
  }
}
