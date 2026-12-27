// Source text to a syntax tree, with the grammars the product already ships (no native build).
import './wasm.mjs';
import { createRequire } from 'node:module';
import Parser from 'web-tree-sitter';

const require = createRequire(import.meta.url);
const loaded = new Map();
let last; // the grammar loaded before this one

/** Notes on the facts of a file (`broken`) that part of it could not be read: nothing in it is certain enough to call wrong. */
const marked = (out, root) => { const mod = out?.mod || out; if (mod?.fns && mod.path !== undefined && hasError(root)) mod.broken = true; return out; };

/** The first place where the grammar lost its way, or null. */
function lost(n) { if (n.type === 'ERROR' || (typeof n.isMissing === 'function' ? n.isMissing() : n.isMissing)) return n; for (const c of n.children) if (hasError(c)) { const x = lost(c); if (x) return x; } return null; }
/**
 * What the grammars shipped here do not know, and the language does: at such a place, the same text with something in its stead
 * that takes as much room. Every place is asked for what it is before that is used, and what is read out of the tree is always the
 * text of the file.
 * - JSX: a bare `&` in a text or in the text of an attribute (JSX, "JSXText", "JSXDoubleStringCharacters"). The sign put there can
 *   stand in no code: were it an operator, the place would stay lost.
 * - A template text that says `<!--`: the grammar takes that for a comment, as in the scripts of old pages.
 * - Python 3.13: `class A[T = int]`, what a type parameter is when nobody says (PEP 696). It names no thing of the program that runs.
 */
const KNOWS = {
  typescript: (text, from, to) => instead(text, /<(?=!--)/g, from, to),
  tsx: (text, from, to) => instead(text, /<(?=!--)/g, from, to) || instead(text, /(?<!&)&(?!&)/g, from, to),
  python: (text, place, to) => {
    const from = text.indexOf('=', place);
    if (from < 0 || from > to || !/\b(class|def|type)\s+\w+\s*\[[^=]*$/.test(text.slice(0, from))) return null;
    let at = from, deep = 0;
    for (; at < text.length && (deep || !/[,\]]/.test(text[at])); at++) { if (/[([{]/.test(text[at])) deep++; else if (/[)\]}]/.test(text[at])) deep--; if (deep < 0) return null; }
    return text.slice(0, from) + text.slice(from, at).replace(/[^\n]/g, ' ') + text.slice(at);
  },
};
function instead(text, sign, from, to) { const part = text.slice(from, to + 1), next = part.replace(sign, '\u00a7'); return next === part ? null : text.slice(0, from) + next + text.slice(to + 1); }
/** The tree of a text, also where it says something that this grammar does not know yet. (Each time there is less left to put something in for, so it comes to an end.) */
function whole(parser, name, text) {
  const first = parser.parse(text), knows = KNOWS[name];
  if (!knows || !hasError(first.rootNode)) return first;
  let tree = first, said = text, at = lost(first.rootNode);
  while (at) {
    const next = knows(said, at.startIndex, at.endIndex);
    if (next === null) break;
    if (tree !== first) tree.delete();
    tree = parser.parse(said = next);
    at = lost(tree.rootNode);
  }
  if (tree !== first) { if (at) tree.delete(); else { first.delete(); tree.textCallback = (i) => text.slice(i); return tree; } }
  return first;
}

/** A parse function for one grammar; it hands the tree to `read` and frees it. (They are loaded one after another: two at once can take each other's names.) */
export async function grammar(name) {
  last ||= Parser.init();
  if (!loaded.has(name)) {
    const language = last = last.catch(() => {}).then(() => Parser.Language.load(require.resolve(`tree-sitter-wasms/out/tree-sitter-${name}.wasm`)));
    loaded.set(name, language.then((language) => {
      const parser = new Parser();
      parser.setLanguage(language);
      return (text, read) => { const tree = whole(parser, name, text); try { return marked(read(tree.rootNode), tree.rootNode); } finally { tree.delete(); } };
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
