// What git leaves out of a version, by its .gitignore files. It is only asked about a path that something in the project names.
// That some file could stand in a folder and be left out says nothing: it is so in every project.

export class Ignored {
  /** `rules`: () => the .gitignore files, [path, text] each. `ask`: (paths) => Map of those that git would not take in, each with the line that says so { path, line, text }; null when git cannot say it. */
  constructor(rules, ask) { this.rules = rules; this.ask = ask; this.kept = new Map(); }

  /** Which of these paths git would not take in; null when that is not known. */
  of(paths) {
    const now = paths.filter((p) => !this.kept.has(p) && this.could().test(p)), got = this.ask(now);
    if (!got) return null;
    for (const p of now) this.kept.set(p, got.get(p));
    return new Map(paths.filter((p) => this.kept.get(p)).map((p) => [p, this.kept.get(p)]));
  }
  /** What a path has to look like for any of the lines to take it: only of such a path git is asked, which takes its time. As git's manual has it, a line holds for the folder of its file, and one with a slash before its end only right there, else for all below. */
  could() {
    const like = (l) => l.trim().replace(/^\/|\/+$/g, '').replace(/\\(.)|\[[^\]]*\]+|\/?\*\*\/?|[*?]|[.+^${}()|[\]\\]/g, (m, c) => (c ? `\\${c}` : m === '*' ? '[^/]*' : m.includes('**') ? '.*' : m === '?' || m.length > 1 ? '.' : `\\${m}`));
    const exact = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), lines = (t) => t.split(/\r?\n/).filter((l) => l.trim() && !/^[#!]/.test(l));
    return (this.like ||= new RegExp(`^(${this.rules().flatMap(([p, t]) => lines(t).map((l) => `${exact(p.slice(0, p.lastIndexOf('/') + 1))}${/\/./.test(l.trim()) ? '' : '(.*/)?'}(${like(l)})`)).join('|') || '(?!)'})(/|$)`));
  }
}
