// The files a finding is checked against, read again with nothing left out (tree.mjs), and the way a reader says that it met
// something it has not worked out.
import { read, ready } from './tree.mjs';

/** Thrown when something is met that is not worked out: where it stands, and what it is. */
export class Undecided { constructor(file, node, what, outside) { Object.assign(this, { path: file?.path, line: node?.line || 0, what, outside }); } }
/** Stops here: `node` is not worked out. Without words of its own it is called what the grammar calls it. */
export const stop = (file, node, what) => { throw new Undecided(file, node, what || `${node.type.replaceAll('_', ' ')} is not worked out here`); };

/** Stops at something that is not of the project. */
export const outside = (file, node, what) => { throw new Undecided(file, node, `${what} is outside of the project`, true); };

/** Thrown when it is worked out that the finding is not so. */
export class Denied {}
/** Stops here: the name is there, the arguments fit. (Where and what are for whoever reads this code.) */
export const deny = (file, node, what) => { throw Object.assign(new Denied(), { path: file.path, line: node?.line, what }); };

/** How much source text may be open as trees at a time, in characters: more of it is read again when it is asked for. It says how fast an answer comes, never what it is. */
const OPEN = 1e6;

/** Files whose text is in memory at a time when all of them are read: it says how much memory that takes, never what comes of it. */
const LOT = 500;

/** By grammar: leaves that can be a plain word and are no name of the file: words of the language, members, labels, text. */
const WORDS = Object.fromEntries(Object.entries({
  typescript: `property_identifier private_property_identifier statement_identifier string_fragment comment html_comment jsx_text regex_pattern regex_flags predefined_type accessibility_modifier override_modifier number this super null undefined true false`,
  go: 'field_identifier label_name blank_identifier interpreted_string_literal_content raw_string_literal_content comment iota nil true false',
  java: 'type_identifier string_fragment multiline_string_fragment line_comment block_comment this super null_literal true false void_type boolean_type',
  python: 'string_content comment integer float none true false pass_statement break_statement continue_statement',
}).map(([l, s]) => [l, new Set(s.split(' '))]));
WORDS.tsx = WORDS.typescript;

/** One file: its tree, and where each name is written in it. */
class File {
  constructor(path, root, words) { this.path = path; this.root = root; this.words = words; this.kept = new Map(); }
  /** What was worked out about this file once. */
  keep(key, work) { if (!this.kept.has(key)) this.kept.set(key, work()); return this.kept.get(key); }
  /** Every leaf with this text whose kind is one of `kinds`. A stop where one is of a kind that nobody has heard of: it can be a name too. */
  written(text, kinds) {
    const all = this.keep('written', () => { const by = new Map(); for (const n of this.root.all()) if (n.named && !n.kids.length) { const l = by.get(n.text); if (l) l.push(n); else by.set(n.text, [n]); } return by; });
    return (all.get(text) || []).filter((n) => kinds.has(n.type) || this.word(n));
  }
  /** Nothing for a word that is no name; a stop where that is not known. */
  word(n) { return this.words.has(n.type) ? false : stop(this, n, `it is not known what ${n.text} is here (${n.type.replaceAll('_', ' ')})`); }
}

export class Files {
  /** `all`: the files the graph knows of, `rest` those it leaves out; `failed`: those that could not be read; `search`: which files have a word, for a project that is not here as text. */
  constructor({ r, texts, all, failed, search, rest, ignored, limit = Infinity, changed = [] }) {
    const known = new Set(all);
    Object.assign(this, { r, failed, search, ignored, limit, changed, rest: rest ? rest.paths() : [], links: rest?.links?.() || [], shut: new Set(failed.map((f) => f.path)) });
    this.paths = [...all, ...this.rest]; this.known = new Set(this.paths);
    this.texts = (l) => { const own = l.filter((p) => known.has(p)), more = rest ? l.filter((p) => !known.has(p) && this.known.has(p)) : []; return new Map([...texts(own), ...(more.length ? rest.read(more) : [])]); };
    this.whole = new Map(); this.said = new Map();
    this.text = (p) => { this.fetch([p]); return this.said.get(p) ?? null; };
    this.words = new Map(); this.hides = new Map(); this.open = new Map(); this.gone = new Map(); this.size = 0; this.age = 0; }
  /** The files of a kind that the graph has not read, with what text there is. */
  unread(kind) { const l = [...this.failed.map((f) => f.path), ...this.rest].filter((p) => kind.test(p)), had = this.texts(l); return l.map((p) => [p, had.get(p) || '']); }
  /** Every file, whatever it is, that has this word somewhere. */
  having(word) {
    // (as a word of its own, which is how git looks for it: `setattr` is not found in `__setattr__`)
    if (!this.words.has(word)) { const is = new RegExp(`(?<!\\w)${word.replace(/[^\w]/g, '\\$&')}(?!\\w)`); this.words.set(word, this.search ? this.search(word) : [...this.texts(this.paths)].filter(([, t]) => is.test(t)).map(([p]) => p)); }
    return this.words.get(word);
  }
  /** Stops where a file of the project stands under this address with whatever ending, or in a folder of that name: then that one can be meant. Also where git would not take it in: then a program writes it. `at`: without an ending; `was`: the file that was there. */
  empty(file, node, at, was) {
    const there = [...this.paths, ...this.links].find((p) => p.startsWith(`${at}.`) || p.startsWith(`${at}/`)) || this.links.find((p) => at === p || at.startsWith(`${p}/`));
    if (there) stop(file, node, `${there} can be what is meant`);
    const out = this.ignored?.of([was]);
    if (out === null) stop(file, node, `whether a program writes ${was} is not known`);
    if (out?.has(was)) this.#left(out.get(was), was);
  }
  /** Stops where a file of this kind could stand in a folder and git leaves it out: then a program can write it, and what is missing here can be in it. */
  hidden(file, node, at, kind) {
    const out = this.#hides(kind, at);
    if (!out) stop(file, node, 'what git leaves out is not known');
    if (out.has(at)) this.#left(out.get(at), `a file of code in ${at || 'this folder'}`);
  }
  /** Stops at the line of a .gitignore that leaves it out. */
  #left(by, what) { stop({ path: by.path }, by, `${by.text} can leave out ${what}, so a program can write it`); }
  /** The same for files that are named: only these can be meant. */
  unseen(file, node, paths, kind) {
    const at = paths[0].slice(0, paths[0].lastIndexOf('/') + 1), all = this.#hides(kind, at), out = all?.has(at) ? this.ignored.of(paths.filter((p) => !this.known.has(p))) : all;
    if (!out) stop(file, node, 'what git leaves out is not known');
    for (const p of paths) if (out.has(p)) this.#left(out.get(p), p);
  }
  /** The folders in which git leaves out some file of a kind, { ends, not }, as far as they were asked about: `at` was. Null when git cannot say it. */
  #hides(kind, at) {
    if (!this.ignored) return new Map();
    if (!this.hides.has(kind)) this.hides.set(kind, { asked: new Set(), out: new Map(), more: [...new Set(this.paths.filter((p) => kind.ends.some((e) => p.endsWith(e))).map((p) => p.slice(0, p.lastIndexOf('/') + 1)))] });
    const had = this.hides.get(kind);
    if (!had.out || had.asked.has(at)) return had.out;
    // (each time git is asked costs something, and so does each folder: with this one go as many others as were asked about before)
    const now = [at, ...had.more.filter((d) => d !== at && !had.asked.has(d)).slice(0, had.asked.size)], got = this.ignored.kinds(now, kind, (p) => this.known.has(p));
    if (!got) return (had.out = null);
    for (const d of now) had.asked.add(d);
    for (const [d, p] of got) had.out.set(d, p);
    return had.out;
  }
  /** The paths of the files that an import can mean, as the graph finds them, also of one that is not open there; `found`: what it gave. */
  behind(lang, i, path) { const { r } = this, to = r.langs[lang].module(r, i, { path, lang }); return Object.assign(to.lack ? [to.lack] : to.map((m) => m.path), { found: to }); }
  /** What the texts of all files of a kind say, a lot at a time: a Map that `put(path, text, map)` fills. */
  each(is, put) {
    const all = new Map(), l = this.paths.filter(is);
    for (let i = 0; i < l.length; i += LOT) for (const [path, text] of this.texts(l.slice(i, i + LOT))) if (typeof text === 'string') put(path, text, all);
    return all;
  }
  /** The files that can take this one in. Of a project that was looked at before, those that did it then, and each that is another one since. */
  takers(path) { const { around } = this.r; return around?.files?.size ? [...new Set([...around.takers([path]), ...this.changed, ...this.rest])].filter((p) => this.known.has(p)) : this.paths; }
  /** The one file of the project behind an import, or a stop. */
  one(lang, i, file, node) {
    const to = this.behind(lang, i, file.path);
    if (to.length !== 1) return to.length ? stop(file, node, `'${i.from}' can be more than one file`) : outside(file, node, `'${i.from}'`);
    this.lands(lang, to.found, i, file, node);
    return to[0];
  }
  /** Stops where a setting, or another copy of a package, may send this address elsewhere (which/): at the entry that says so, or else where the address stands. */
  lands(lang, found, i, file, node) {
    const why = this.r.langs[lang].doubt?.(this.r, found, i, file.path, this);
    if (why) this.hold(why, file, node);
  }
  hold(why, file, node) { return why.what ? stop({ path: why.path }, why, why.what) : stop(file, node, why); }
  /** Reads these files at once, for `text`: settings, which are asked for again and again. */
  fetch(paths) { const need = paths.filter((p) => this.known.has(p) && !this.said.has(p)); if (need.length) { const had = this.texts(need); for (const p of need) this.said.set(p, had.get(p) ?? null); } }
  /** What was worked out about the whole project once. */
  keep(key, work) { if (!this.whole.has(key)) this.whole.set(key, work()); return this.whole.get(key); }
  /** A file of the project, or a stop: it could not be opened, or not all of it could be read. `from` and `node`: who asks. (Its text is enough: it does not have to be open in the graph.) `turn`: what makes code of the text of a page. */
  of(path, grammar, from = null, node = null, turn = (text) => text) {
    // (one that was let go and that somebody still holds a part of is the same one again: two parts are compared by what they are)
    const had = this.open.get(path) || this.gone.get(path)?.deref();
    if (had) { if (!this.open.delete(path)) this.size += had.root.end; this.open.set(path, had); return had; }
    if (this.links.includes(path)) stop({ path }, null, 'git keeps it as a link to another place, which is not followed');
    const text = this.known.has(path) && !this.shut.has(path) ? this.texts([path]).get(path) : null, root = text === undefined || text === null || text.length > this.limit ? null : read(grammar, turn(text));
    if (!root) stop(from, node, `${path} could not be opened`);
    for (const n of root.all()) if (n.lost) stop({ path }, n, 'not all of the file can be read');
    const file = new File(path, root, WORDS[grammar]);
    root.file = file; this.gone.set(path, new WeakRef(file));   // (whoever holds a part holds all of it)
    this.open.set(path, file); this.size += root.end;
    for (const [p, f] of this.open) { if (this.size <= OPEN || f === file) break; this.open.delete(p); this.size -= f.root.end; this.age++; }
    return file;
  }
}
export { ready };
