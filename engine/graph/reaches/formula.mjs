// An expression that only reads, as something that can be worked out anywhere: what it reads taken out of it, the rest as
// it is written. Whoever has values for what it reads runs it and sees what it gives; the language is the browser's, there
// is no copy of it here.
import { field, kids } from '../parse.mjs';
import { TESTS } from './tables.mjs';

const CHAIN = new Set(['member_expression', 'subscript_expression']);
const TYPES = new Set(['as_expression', 'satisfies_expression', 'non_null_expression']);
const WHOLE = { true: true, false: false, null: null };
const COMPARES = new Set(['===', '!==', '==', '!=', '<', '<=', '>', '>=', 'in', 'instanceof']);
const opOf = (x) => field(x, 'operator')?.text, softly = (x) => x.children.some((c) => c.type === 'optional_chain' || c.text === '?.');

/** The objects a chain of names goes through, from the whole of it inwards: `a.b[c].d`, `a.b[c]`, `a.b`, `a`. */
function through(x) {
  const out = [x];
  while (CHAIN.has(out.at(-1).type) || out.at(-1).type === 'non_null_expression') out.push(field(out.at(-1), 'object') ?? kids(out.at(-1))[0]);
  return out;
}
/**
 * Two versions of an expression as formulas, or null each. What one of them reads as a whole neither reads in parts: a list
 * and its length are one thing, and cannot have just any values each.
 */
export const formulas = (a, b) => {
  const l = [a, b].flatMap((n) => read(n, new Set()).reads), known = new Set(l.map((x) => x.text));
  // (What one entry of it is and what else is read of it, how many there are: both are said by the thing itself.)
  const taken = (type) => new Set(l.flatMap(through).filter((x) => x.type === type).map((x) => field(x, 'object').text)), named = taken('member_expression');
  for (const on of taken('subscript_expression')) if (named.has(on)) known.add(on);
  return [a, b].map((n) => { const f = read(n, known); return f.whole ? f : null; });
};

/**
 * { text, code, reads, on, calls, constants, asks, whole }: it as it is written, and the code in pieces, texts and between them the numbers of what it reads there, those places of
 * the tree in that order (one for each text), which of them only have a method called, the names called as functions, and the numbers and words written in it.
 * asks: what it asks on its way, [{ text, of, read }], each written in the code as `$t(n, it)`, so that whoever runs it sees how it came
 * out. of: 'true', does it hold, 'there', is there anything, or 'read', did it ever give anything (of what it reads of something it has: `$t(n, on, [key])` where the key is worked out, whatever is asked, and `$t(n, on, () => [key])` after `?.`); read: the number of what is read, when it is that and nothing else.
 * whole: nothing is in it that cannot stand alone. known: what is read as a whole somewhere.
 */
function read(n, known) {
  const reads = [], on = new Set(), used = new Set(), calls = new Set(), constants = [], edits = [], asks = [], marks = [];
  const ask = (x, of) => {
    const had = marks.find((m) => m.x.startIndex === x.startIndex && m.x.endIndex === x.endIndex);
    // (Whether it ever gave anything is the least that is asked: whatever else is asked of it asks that too.)
    if (had) { if (asks[had.n].of === 'read') asks[had.n].of = of; return; }
    marks.push({ x, n: asks.push({ text: x.text, of }) - 1 });
  };
  const put = (x, before = '') => {
    let i = reads.findIndex((y) => y.text === x.text);
    if (i < 0) i = reads.push(x) - 1;
    edits.push([x.startIndex, x.endIndex, before, i]);
    return i;
  };
  const names = (x) => (x.type === 'identifier' || x.type === 'shorthand_property_identifier_pattern' ? [x.text] : kids(x).flatMap(names));
  let whole = true;
  const walk = (x, bound, called = false) => {
    const next = (y) => y && walk(y, bound);
    if (/type|annotation/.test(x.type) && !TYPES.has(x.type)) { edits.push([x.startIndex, x.endIndex, '']); return; }
    if (x.type in WHOLE) { constants.push(WHOLE[x.type]); return; }
    if (x.type === 'number') { const v = Number(x.text.replaceAll('_', '')); if (!Number.isNaN(v)) constants.push(v); return; }
    if (x.type === 'string') { if (!x.text.includes('\\')) constants.push(x.text.slice(1, -1)); return; }
    if (x.type === 'identifier' || x.type === 'this' || x.type === 'shorthand_property_identifier') {
      if (bound.has(x.text)) { if (x.type === 'shorthand_property_identifier') edits.push([x.startIndex, x.startIndex, `${x.text}: `, undefined, 0]); ask(x, 'read'); return; }
      const i = put(x, x.type === 'shorthand_property_identifier' ? `${x.text}: ` : '');
      (called ? on : used).add(i);
      return;
    }
    if (TYPES.has(x.type)) { const inner = kids(x)[0]; edits.push([inner.endIndex, x.endIndex, '']); walk(inner, bound, called); return; }
    if (CHAIN.has(x.type)) {
      const l = through(x), root = l.at(-1), indexes = (c) => c.filter((y) => y.type === 'subscript_expression').map((y) => field(y, 'index')), own = (c) => indexes(c).some((i) => names(i).some((k) => bound.has(k)));
      const free = root.type === 'this' || (root.type === 'identifier' && !bound.has(root.text)), at = l.findLastIndex((y) => known.has(y.text)), from = at >= 0 ? at : l.findIndex((_, i) => !own(l.slice(i)));
      if (free && !own(l.slice(from))) used.add(put(l[from])); else walk(root, bound);
      for (const y of free ? l.slice(0, from) : l) if (CHAIN.has(y.type) && softly(y)) ask(field(y, 'object'), 'there');
      for (const i of indexes(free ? l.slice(0, from) : l)) walk(i, bound);
      // (A part of something it has. After `?.` nothing may stand around only a piece of the way.)
      const parts = (free ? l.slice(0, from) : l).filter((y) => CHAIN.has(y.type)), soft = parts.some(softly);
      if (soft && called) whole = false;
      for (const y of soft ? parts.slice(0, 1) : parts) ask(y, 'read');
      return;
    }
    if (x.type === 'call_expression' || x.type === 'new_expression') {
      const f = field(x, 'function') ?? field(x, 'constructor');
      if (f.type === 'member_expression') {
        if (softly(f)) ask(field(f, 'object'), 'there');
        // (What it is given is asked of each: whether that holds is all that counts of it.)
        if (TESTS.has(field(f, 'property').text)) for (const g of kids(field(x, 'arguments') ?? x)) { const b = g.type === 'arrow_function' && field(g, 'body'); if (b && b.type !== 'statement_block') ask(b, 'true'); }
        walk(field(f, 'object'), bound, true);
      }
      else if (f.type !== 'identifier' || bound.has(f.text)) whole = false; else calls.add(f.text);
      next(field(x, 'arguments'));
      return;
    }
    if (x.type === 'ternary_expression') ask(field(x, 'condition'), 'true');
    if (x.type === 'unary_expression' && opOf(x) === '!') ask(field(x, 'argument'), 'true');
    if (x.type === 'binary_expression') { const op = opOf(x); if (COMPARES.has(op)) ask(x, 'true'); else if (op === '&&' || op === '||') ask(field(x, 'left'), 'true'); else if (op === '??') ask(field(x, 'left'), 'there'); }
    if (x.type === 'arrow_function') {
      const p = field(x, 'parameters') ?? field(x, 'parameter');
      if (kids(p).some((y) => field(y, 'value')) || p.descendantsOfType(['assignment_pattern', 'object_assignment_pattern', 'computed_property_name']).length) whole = false;   // (what a parameter is when nobody gives it is worked out elsewhere)
      walk(field(x, 'body'), new Set([...bound, ...names(p)]));
      return;
    }
    if (x.type === 'pair') { next(field(x, 'value')); return; }
    kids(x).forEach(next);
  };
  walk(n, new Set());
  // Around what is asked, the outer before the inner, and closed the other way about.
  for (const { x, n } of marks) {
    // (Which key it was read by is told as well, unless all of it is one value here. Where the way to it may end before it, it cannot be told without going on.)
    if (x.type === 'subscript_expression' && !edits.some(([from, to, , i]) => i !== undefined && from <= x.startIndex && x.endIndex <= to)) {
      const at = x.children.find((c) => c.type === '['), soft = x.children.find((c) => c.type === 'optional_chain'), l = through(field(x, 'object'));
      if (!l.some((y) => CHAIN.has(y.type) && softly(y))) edits.push(soft ? [soft.startIndex, at.endIndex, ', () => ['] : [at.startIndex, at.endIndex, ', [']);
      else if (!['number', 'string'].includes(field(x, 'index').type)) whole = false;
    }
    edits.push([x.startIndex, x.startIndex, `$t(${n}, `, undefined, 1, -x.endIndex], [x.endIndex, x.endIndex, ')', undefined, 0, -x.startIndex]); asks[n].read = reads.findIndex((y) => y.text === x.text);
  }
  const code = [], add = (t) => { if (typeof code.at(-1) === 'string') code[code.length - 1] += t; else code.push(t); };
  let at = n.startIndex;
  for (const [from, to, said, i] of edits.sort((a, b) => a[0] - b[0] || (a[4] ?? 2) - (b[4] ?? 2) || (a[5] ?? 0) - (b[5] ?? 0))) {
    add(n.text.slice(at - n.startIndex, from - n.startIndex) + said);
    if (i !== undefined) code.push(i);
    at = to;
  }
  add(n.text.slice(at - n.startIndex));
  return { text: n.text, code, reads, on: [...on].filter((i) => !used.has(i)), calls: [...calls], constants, asks, whole };
}
