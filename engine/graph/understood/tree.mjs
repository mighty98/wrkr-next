// The syntax of a file with nothing left out: each node of the grammar, named or not, with what it is, where it stands and what
// it is of its parent. The facts of the graph (ecma.mjs and the others) keep only what they know. Whoever wants to be certain
// has to see also what is not known.
import { grammar } from '../parse.mjs';

class Leaf {
  constructor(source, cursor, up) {
    this.source = source; this.up = up; this.kids = [];
    this.type = cursor.nodeType; this.named = cursor.nodeIsNamed; this.lost = cursor.nodeIsMissing || cursor.nodeType === 'ERROR';
    this.field = cursor.currentFieldName || '';
    this.start = cursor.startIndex; this.end = cursor.endIndex; this.line = cursor.startPosition.row + 1;
  }
  get text() { return this.source.slice(this.start, this.end); }
  /** The first child that is this of it. */
  at(field) { return this.kids.find((k) => k.field === field) || null; }
  /** Named children, without comments. */
  get parts() { return this.kids.filter((k) => k.named && !k.type.endsWith('comment')); }
  /** Does a word of the language stand right in it (`static`, `?`)? */
  has(word) { return this.kids.some((k) => k.type === word); }
  /** Every node inside it, itself first. */
  * all() { const todo = [this]; while (todo.length) { const n = todo.pop(); yield n; for (let i = n.kids.length - 1; i >= 0; i--) todo.push(n.kids[i]); } }
  /** The nodes around it, inside out. */
  * around() { for (let n = this.up; n; n = n.up) yield n; }
  /** The whole of the file. */
  get root() { let n = this; while (n.up) n = n.up; return n; }
  inside(node) { return node.start <= this.start && this.end <= node.end; }
}

const loaded = new Map();
/** Loads what is needed to read these grammars: afterwards `read` works at once. */
export async function ready(names) { for (const n of names) if (!loaded.has(n)) loaded.set(n, await grammar(n)); }

/** A text as a tree, or null while its grammar is not loaded. */
export function read(name, source) {
  const parse = loaded.get(name);
  return parse ? parse(source, (root) => {
    const cursor = root.walk(), top = new Leaf(source, cursor, null);
    let here = top;
    for (;;) {
      if (cursor.gotoFirstChild()) { const n = new Leaf(source, cursor, here); here.kids.push(n); here = n; continue; }
      while (!cursor.gotoNextSibling()) { if (!cursor.gotoParent()) { cursor.delete(); return top; } here = here.up; if (here === top) { cursor.delete(); return top; } }
      const n = new Leaf(source, cursor, here.up); here.up.kids.push(n); here = n;
    }
  }) : null;
}
