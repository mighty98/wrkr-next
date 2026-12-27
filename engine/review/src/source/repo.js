// Repo view for one review: reads files at base and head, and opens the code graph of either side when it is asked for.
import { git, showFile, grepMany, revParse } from './git.js';
import { Change } from '../../../graph/change.mjs';
import { readMany, treeOf } from '../../../graph/project.mjs';
import { Links } from '../graph/links.js';
import { learn, learnEnv } from '../../../secrets/index.js';
import { oursOf, testsOf } from '../../../graph/project.mjs';
import { filesForAI } from '../../../project.js';

const LONGEST = 2_000_000;   // letters

export class Repo {
  /** @param say see Change; `about`, set by the review, are the files it is about */
  constructor({ root, base, head, say }) {
    this.say = say;
    this.root = root;
    this.base = base; // commit sha
    this.head = head; // commit sha or 'WORKTREE'
    const headCommit = revParse(root, 'HEAD');
    // Read the new side from disk when it is the checked-out commit (fast, no object reads).
    const dirty = head === 'WORKTREE' ? true : false;
    this.headOnDisk = head === 'WORKTREE' || (headCommit === head && !dirty && isClean(root));
    learnEnv(root);
    this.forAI = filesForAI(root); // what is read here goes to the AI, and the AI may name the file
    this.graphs = {};
    this.files = new Map();
    this.long = new Set();   // files longer than LONGEST: they count as not there, and the review says so
  }

  /** Why nobody of this project wrote a file, or null when it is theirs: see engine/graph/ours.mjs. */
  theirs(file, side = 'head') { return oursOf(this.root, side === 'head' ? this.head : this.base).not(file); }
  /** Is this file one of the project's tests? By the tool that runs them, before the change or after it. */
  isTest(file) { return testsOf(this.root, this.head).is(file) || testsOf(this.root, this.base).is(file); }
  /** Why a file that is theirs is not read all the same, or null: what it says of itself, or that it is too long. */
  says(file, side = 'head') {
    const text = this.read(file, side);
    return this.long.has(`${side}:${file}`) ? `longer than ${LONGEST / 1e6} MB` : text === null ? 'could not be read' : oursOf(this.root, side === 'head' ? this.head : this.base).not(file, text)?.why ?? null;
  }

  read(file, side = 'head') {
    const k = `${side}:${file}`;
    if (this.files.has(k)) return this.files.get(k);
    let src = null;
    if (side === 'head' && this.headOnDisk) {
      try { src = this.forAI.read(file); } catch { src = null; }
    } else {
      src = showFile(this.root, side === 'head' ? this.head : this.base, file);
    }
    return this.keep(k, src);
  }

  /** Read many files in one git call: starting git once for each is most of the wait on a small change. */
  warm(paths, side = 'head') {
    if (side === 'head' && this.headOnDisk) return;
    const want = [...new Set(paths)].filter((p) => p && !this.files.has(`${side}:${p}`));
    if (want.length < 2) return;
    const got = readMany(this.root, side === 'head' ? this.head : this.base, want);
    for (const p of want) this.keep(`${side}:${p}`, got.get(p) ?? null);
  }

  keep(k, src) {
    if (src && src.length > LONGEST) { this.long.add(k); src = null; }
    if (src && src.includes('\r\n')) src = src.replace(/\r\n/g, '\n'); // CRLF checkouts (Windows autocrlf)
    this.files.set(k, src);
    // a reader may be shown only a piece of it
    learn(src);
    return src;
  }

  /** What to say of a file the AI named that git does not have yet, or ''. */
  isNew(file) { return this.headOnDisk ? this.forAI.isNew(file) : ''; }

  /** What the code graph knows of this change, for every question of a review: one opening of the files it touches. */
  get change() { return (this.changed ||= new Change(this.root, this.base, this.head, { say: this.say, about: this.about })); }
  /** Who uses what, on one side of the change. */
  links(side = 'head') { return (this.graphs[side] ||= Links.of(this.change, side)); }

  /** Every file on one side of the change. */
  paths(side = 'head') { return ((this.trees ||= {})[side] ||= new Set(treeOf(this.root, side === 'head' ? this.head : this.base).map((f) => f.path))); }

  /** The lines that contain this text, anywhere or below one folder, on one side of the change: { hits, broke }, every one of them unless `broke` says why the search ended early. */
  async find(text, folder = '', side = 'head') {
    const ref = side === 'head' ? (this.headOnDisk ? 'WORKTREE' : this.head) : this.base;
    const { hits, broke } = await grepMany(this.root, ref, [text], folder ? [`:(literal)${folder}`] : [], { word: false });
    return { hits: hits.filter((h) => !this.theirs(h.file, side)), broke };
  }

  slice(file, start, end, side = 'head') {
    const src = this.read(file, side);
    if (src == null) return '';
    return src.split('\n').slice(Math.max(0, start - 1), end).join('\n');
  }
}

function isClean(root) {
  const out = git(root, ['status', '--porcelain', '--untracked-files=no'], { allowFail: true });
  return out !== null && out.trim() === '';
}
