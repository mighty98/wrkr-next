// Certain means: so it stands in the code, read as the language itself loads it; nothing was seen that turns it. It says something
// about the code, and not about every machine it is built or run on. Where the answer hangs on a program of its own (a build, a
// bundler, a hook, a tool that is run for marks), it is not decided.
//
// What is about to be called certain is read a second time. The graph works from facts, and a fact that was never taken down is
// missed by nobody. So before a finding is told as certain, everything it rests on is read again from the syntax itself: each
// member of the class, each part of its head, each place where a name could be declared, each condition around the call. All of
// it has to be of a kind that the reader of the language has worked out. Anything else stops it, with the place, and the finding
// is told as not decided. What a reader knows of the grammar is a list of what is understood: a gap in it costs a certain
// finding, and makes none.
import { Denied, Files, Undecided, ready } from './files.mjs';
import * as ecma from './ecma/index.mjs';
import * as go from './go/index.mjs';
import * as java from './java/index.mjs';
import * as python from './python/index.mjs';

const READERS = { ecma, go, java, python };

export class Understood {
  constructor(given) { this.given = given; this.files = new Files(given); this.readers = new Map(); this.kept = new Map(); this.compiled = new Map(); }
  /** Loads the grammars of these languages: afterwards every question is answered at once. */
  static load(langs) { return ready([...langs].flatMap((l) => READERS[l]?.grammars || [])); }

  /** Is there a reader for this language? */
  reads(lang) { return !!READERS[lang]; }
  /** Asks the reader of a language: null when all of it is worked out and it is so, false when it is worked out and it is not so, else where it is not worked out, and what: { file, line, what }, `file` null where the language has no reader. */
  ask(lang, question, ...about) {
    const key = [question, ...about].join('\n');
    if (!this.kept.has(key)) this.kept.set(key, this.#answer(lang, question, about, key));
    return this.kept.get(key);
  }
  /** The same question, when it is so because the TypeScript compiler rejects it (understood/ecma/names.mjs): { path, listed }, `listed` whether a tsconfig of the project lists the file. Null where it is so when the program runs. */
  rejects(lang, question, ...about) { return (this.ask(lang, question, ...about) === null && this.compiled.get([question, ...about].join('\n'))) || null; }
  #answer(lang, question, about, key) {
    if (!READERS[lang]) return { file: null, line: 0, what: 'this language is not read closely enough to be certain' };
    if (!this.readers.has(lang)) this.readers.set(lang, new READERS[lang].Reader(this.files));
    try {
      const so = this.readers.get(lang)[question](...about);
      if (so?.path) this.compiled.set(key, so);
      return so ? null : { file: about[0], line: 0, what: 'it is not worked out' };
    } catch (e) {
      if (e instanceof Denied) return false;
      if (!(e instanceof Undecided)) return { file: about[0], line: 0, what: `the reader of this language could not follow it (${e.message})` };   // (syntax put together as nobody foresaw: never certain, and no reason to end the whole look)
      return { file: e.path || null, line: e.line, what: e.what };
    }
  }
}

/** Such places in words, for people: what is said of more than one stands once. */
export function said(places) {
  const by = Map.groupBy(places, (p) => p.what), at = (p) => `${p.file}${p.line ? `:${p.line}` : ''}`;
  return [...by].map(([what, l]) => { const all = [...new Set(l.filter((p) => p.file).map(at))]; return all.length ? `${all.join(', ')}: ${what}` : what; }).join('; ');
}
