// Source text to a syntax tree, with the grammars the product already ships (no native build).
import './wasm.mjs';
import { createRequire } from 'node:module';
import Parser from 'web-tree-sitter';

const require = createRequire(import.meta.url);
const loaded = new Map();
let last; // the grammar loaded before this one

/** Notes on the facts of a file (`broken`) that part of it could not be read: nothing in it is certain enough to call wrong. */
const marked = (out, root) => { const mod = out?.mod || out; if (mod?.fns && mod.path !== undefined && hasError(root)) mod.broken = true; return out; };

/** A parse function for one grammar; it hands the tree to `read` and frees it. (They are loaded one after another: two at once can take each other's names.) */
export async function grammar(name) {
  last ||= Parser.init();
  if (!loaded.has(name)) {
    const language = last = last.catch(() => {}).then(() => Parser.Language.load(require.resolve(`tree-sitter-wasms/out/tree-sitter-${name}.wasm`)));
    loaded.set(name, language.then((language) => {
      const parser = new Parser();
      parser.setLanguage(language);
      return (text, read) => { const tree = parser.parse(text); try { return marked(read(tree.rootNode), tree.rootNode); } finally { tree.delete(); } };
    }));
  }
  return loaded.get(name);
}

/**
 * Text in the code, as a fact. `v` is all of it; when something is put into it, `p` has the fixed parts in order and
 * between them the expressions that fill the holes (null for one the reader has no facts for).
 */
export function text(t, parts) {
  const p = [];
  for (const x of parts) if (typeof x === 'string' && typeof p.at(-1) === 'string') p[p.length - 1] += x; else p.push(x);
  if (!p.length) return { k: 'lit', t, v: '' };
  return p.length === 1 && typeof p[0] === 'string' ? { k: 'lit', t, v: p[0] } : { k: 'lit', t, p };
}
const isText = (e) => e?.k === 'lit' && (e.v !== undefined || !!e.p);
const SAME = /^(===?|!==?|in|not in|is|is not|eq|ne)$/;
/** Keeps both sides of a comparison that asks whether two things are the same, or one of several: what a value is measured against. */
export function compared(at, op, l, r, n) { if (l && r && SAME.test(op)) (at.fn.compares ||= []).push({ op, l, r, line: lineOf(n) }); }

/**
 * What is noted at a parameter, a field or a class: `@RequestParam("q")`, `[FromQuery(Name = "q")]` as { said: [{ n, v }] },
 * its name and the first text it is given; nothing where nothing is noted.
 */
export function noted(nodes) {
  const said = nodes.map((a) => { const m = /^[@[]*\s*(?:\w+:)?([\w.]+)\s*(\([^]*)?$/.exec(a.text); if (!m) return null; const t = m[2] && /(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(m[2]); return { n: m[1].split('.').pop(), ...(t ? { v: t[2] } : {}) }; }).filter(Boolean);
  return said.length ? { said } : {};
}
/** Two expressions put together: text when one of them is, else null. */
export const joined = (l, r) => (isText(l) || isText(r) ? { k: 'lit', t: (isText(l) ? l : r).t, p: [l, r].map((x) => (isText(x) && x.v !== undefined ? x.v : x)) } : null);

/** `event["id"]`, `params[:id]`: a value taken out by a name that is written there. */
export function keyed(e, key, line, at) {
  if (key?.k !== 'lit' || key.v === undefined) return e;
  e.key = key.v; e.line = line;
  (at.fn.gets ||= []).push(e);
  return e;
}

/** The named child nodes, without comments. */
export const kids = (n) => n.namedChildren.filter((c) => c.type !== 'comment' && c.type !== 'line_comment' && c.type !== 'block_comment');
export const field = (n, name) => n.childForFieldName(name);
export const lineOf = (n) => n.startPosition.row + 1;
export const endOf = (n) => n.endPosition.row + 1;
/** web-tree-sitter 0.22 has these as methods, later ones as values. */
export const hasError = (n) => (typeof n.hasError === 'function' ? n.hasError() : n.hasError);
/** The places where the grammar lost its way. */
export function errors(n, out = []) { if (n.type === 'ERROR') out.push(n); for (const c of n.children) if (c.type === 'ERROR' || hasError(c)) errors(c, out); return out; }
export const named = (n) => (typeof n.isNamed === 'function' ? n.isNamed() : n.isNamed);
