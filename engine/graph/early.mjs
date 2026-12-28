// What a change reaches, before the project has been looked at as a whole: the changed files in both versions, what they
// use, and the files that write the names it changes. Only what is certain without the rest may be told from this: a
// subclass, another implementation or somebody who asks by another name may be anywhere.
import { BY_FOLDER, BY_PATH, languageOf, roomNow } from './load.mjs';
import { filesWith, writers } from './project.mjs';
import { rounds } from './rounds.mjs';
import { Who } from './who.mjs';

export const WAIT = 300;    // files: reading more takes longer than anybody waits without a word

export class Early {
  constructor(change) { this.change = change; this.versions = change.versions.map((v) => ({ ...v, around: new Who() })); this.paths = new Set(change.paths.filter((p) => this.covers(p))); this.later = []; }

  /** In other languages a name can only be followed when it is known who has it. */
  covers(path) { const l = languageOf(path); return BY_PATH.has(l) || BY_FOLDER.has(l); }

  async open() {
    // `declare module './shop'` can stand in any file
    if (!this.declaring) { this.declaring = filesWith(this.change.root, this.change.head, ['declare module'], '*.ts'); for (const p of this.declaring) this.paths.add(p); }
    const { graphs, room } = await rounds(this.versions, [...this.paths], [], () => {}, roomNow);
    // (a file that is there in one version only because of that is told as a change by nobody)
    if (room.full) throw new Error('there is not enough memory to tell anything early');
    this.graphs = graphs;
    for (const g of this.graphs) g.resolver.around.declared = [...g.resolver.mods.values()].flatMap((m) => (m.declares || []).map((d) => [d, m.path]));
  }
  graph(which) { return this.graphs[which === 'base' ? 0 : 1]; }

  /** What `work()` gives, asked again as long as it leads to files that have to be read first. */
  async ask(work) {
    for (;;) {
      const got = work(), more = this.graphs.flatMap((g) => g.wanted).filter((p) => !this.paths.has(p));
      if (!more.length) return got;
      for (const p of more) this.paths.add(p);
      await this.open();
    }
  }

  /** Adds the files that write these names, as long as there are not too many; the names that have to wait are in `later`. */
  async reach(names) {
    if (!names.length) return;
    const by = ['base', 'head'].map((ref) => writers(this.change.root, this.change[ref], names)), all = names.map((n) => [n, new Set(by.flatMap((m) => [...m.get(n) || []]).filter((p) => this.covers(p)))]).sort(([, a], [, b]) => a.size - b.size);
    const more = new Set();
    for (const [n, l] of all) { if (new Set([...more, ...l]).size > WAIT) this.later.push(n); else for (const p of l) more.add(p); }
    for (const p of more) this.paths.add(p);
    if (more.size) await this.open();
  }
  /** Who uses a definition, among the files that are open: in the form of Change.links. */
  links(which) { const g = this.graph(which); return { users: (def) => g.users(def), inFile: (path) => g.inFile(path), takers: () => [] }; }
}
