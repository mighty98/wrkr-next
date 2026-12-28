// The one expression that is another in the new version of a file: the smallest that has all of what differs on a line.
// Whoever has a page before it can ask both of it there and see whether they are the same.
import { field, hasError, kids } from '../parse.mjs';
import { PURE } from './tables.mjs';

const EXPRESSIONS = new Set(['identifier', 'member_expression', 'subscript_expression', 'string', 'template_string', 'number', 'true', 'false', 'null', 'undefined', 'regex', 'binary_expression', 'unary_expression', 'ternary_expression', 'parenthesized_expression', 'array', 'object', 'call_expression', 'new_expression', 'await_expression', 'as_expression', 'non_null_expression', 'satisfies_expression']);
const LISTS = new Set(['program', 'statement_block', 'class_body', 'switch_body', 'switch_case', 'switch_default', 'jsx_element', 'object']);
/** Where a name stands that is given, not read. */
const GIVEN = ['name', 'left', 'pattern', 'parameter', 'parameters', 'key'];

const covers = (n, row) => n.startPosition.row <= row && row <= n.endPosition.row;
const same = (a, b) => a.type === b.type && a.text === b.text;

/** Two on one line are not one. */
const only = (l) => (l.length === 1 ? l[0] : -1);

const ASKS = new Set(['&&', '||', '!', '===', '!==', '==', '!=', '<', '<=', '>', '>=', 'in', 'instanceof']);
/** Is it asked whether this is true: `a > 1`, `!a`, the condition of an `if`? */
const isTest = (n, over) => ASKS.has(n.type === 'unary_expression' ? n.child(0).text : field(n, 'operator')?.text) || (!!over && field(over, 'condition')?.id === n.id);

/**
 * Two trees and a row of the first: the expressions around the one that differs, the widest first, each [node, node, is it a
 * test?], or null when there is not exactly one.
 */
export function differs(a, b, row) {
  let best = null, over = [null, null];
  for (;;) {
    if (/_(statement|declaration)$/.test(a.type) || a.type === 'statement_block') best = null;
    if (EXPRESSIONS.has(a.type) && EXPRESSIONS.has(b.type)) (best ||= []).push([a, b, isTest(a, over[0]) && isTest(b, over[1])]);
    if (a.type !== 'parenthesized_expression') over = [a, b];
    const l = [...a.children], m = [...b.children];
    if (!l.length || !m.length || a.type !== b.type) return best;
    while (l.length && m.length && same(l[0], m[0])) { l.shift(); m.shift(); }
    while (l.length && m.length && same(l.at(-1), m.at(-1))) { l.pop(); m.pop(); }
    if (l.length !== m.length || !l.length) return LISTS.has(a.type) && a.type !== 'object' ? null : best;
    // in a list of statements another change is another change; within one expression it is part of this one
    const at = l.length === 1 ? 0 : LISTS.has(a.type) ? only(l.flatMap((x, i) => (covers(x, row) && !same(x, m[i]) ? [i] : []))) : -1;
    if (at < 0) return LISTS.has(a.type) && a.type !== 'object' ? null : best;
    if (field(a, 'function')?.id === l[at].id || field(a, 'constructor')?.id === l[at].id) return best;   // another function is called
    if (GIVEN.some((f) => field(a, f)?.id === l[at].id) && a.type !== 'arrow_function' && !/expression$/.test(a.type)) return null;
    [a, b] = [l[at], m[at]];
  }
}

export const isCall = (n) => n.type === 'call_expression' || n.type === 'new_expression';
/** Is a call one that only reads, by the name the language gives it? */
export function onlyReads(call) {
  const f = field(call, 'function') || field(call, 'constructor'), own = f?.type === 'member_expression' ? field(f, 'property').text : f?.type === 'identifier' && f.text in globalThis ? f.text : null;
  // (A date made of something is that date; one made of nothing is the time it is.)
  return PURE.has(own) || (own === 'Date' && f.type === 'identifier' && call.type === 'new_expression' && !!field(call, 'arguments') && kids(field(call, 'arguments')).length > 0);
}
/** Is every call in it such a one? */
export const readsOnly = (n) => (!isCall(n) || onlyReads(n)) && kids(n).every(readsOnly);

const COMMENT = /comment$/;
/**
 * Do two trees say the same program, but for `places` ([[from, to] in a, [from, to] in b])? Left out are comments, and
 * brackets around what stands alone anyway. Everything else has to be the same to the letter, names too: a name can be a key
 * (`{ a }`), a function tells its own. A comment that is meant for a tool (`// @ts-check`, `//# sourceURL`, one within the
 * brackets of an `import()`) says something, and has to be the same.
 */
export function sameProgram(a, b, places) {
  if (hasError(a) || hasError(b)) return false;
  const words = (root, side) => {
    const out = [], inside = (n) => { for (let p = n.parent; p; p = p.parent) if (p.type === 'arguments') return p.parent?.children[0]?.type === 'import'; return false; };
    const walk = (n) => {
      if (COMMENT.test(n.type)) { if (/^\/[/*][*\s]*[@#]/.test(n.text) || inside(n)) out.push(n.text); return; }
      const at = places.findIndex((p) => p[side][0] === n.startIndex && p[side][1] === n.endIndex);
      if (at >= 0) { out.push(`place ${at}`); return; }
      if (n.type === 'parenthesized_expression' && n.parent?.type !== 'expression_statement' && kids(n).length === 1 && !/\?\./.test(n.text) && kids(n)[0].type !== 'sequence_expression') { const inner = kids(n)[0]; for (const c of n.children) if (COMMENT.test(c.type) || c.id === inner.id) walk(c); return; }
      if (!n.childCount) { out.push(`${n.type} ${n.text}`); return; }
      out.push(`${n.type} (`); n.children.forEach(walk); out.push(')');
      // (Not every letter has a part of its own: what a text says between its parts belongs to it as well.)
      let from = n.startIndex;
      for (const c of n.children) { const t = n.text.slice(from - n.startIndex, c.startIndex - n.startIndex); if (/string/.test(n.type) ? t : t.trim()) out.push(t); from = c.endIndex; }
    };
    walk(root);
    return out;
  };
  const [x, y] = [words(a, 0), words(b, 1)];
  return x.length === y.length && x.every((w, i) => w === y[i]);
}
