// What a CommonJS file gives out is an object, and whoever has that object can put more into it. That a name is not in it is
// only certain when it is written in one piece and nobody has it in another way: no second name for it, not handed to a
// function, no key that is worked out while the program runs, neither in the file itself nor in one that takes it in.
// Whatever is not known here to be harmless counts as another way.
import { field, kids } from './parse.mjs';

/** Where a name stands for a value in a file. By its text first: to look through the whole tree for it takes longer than to read the file. */
function places(root, text, name) {
  const out = [], first = root.startIndex;   // (the text of a tree begins with its first sign; what is blank before that is not in it)
  for (const m of text.matchAll(new RegExp(`(?<![\\w$])${name.replaceAll('$', '\\$')}(?![\\w$])`, 'g'))) { const n = root.descendantForIndex(first + m.index, first + m.index + name.length); if (/^(identifier|shorthand_property_identifier)$/.test(n?.type) && n.text === name) out.push(n); }
  return out;
}
/** What stands around an expression and changes nothing about which object it is. */
const AROUND = new Set(['parenthesized_expression', 'await_expression', 'as_expression', 'satisfies_expression', 'non_null_expression']);
const same = (a, b) => !!a && !!b && a.id === b.id;

/** The names in `module.exports = { pay, total }` when that is all this file gives, as far as the file itself can say; else null. */
export function sealed(root) {
  const { text } = root, ids = ['module', 'exports', 'eval'].flatMap((n) => places(root, text, n)), at = ids[0]?.parent, put = at?.parent;
  // (a file that also has `export` gives more than the object)
  if (kids(root).some((n) => n.type === 'export_statement')) return null;
  // `module` once and `exports` never: there is no other place in the file that has the object
  if (ids.length !== 1 || ids[0].text !== 'module' || at.type !== 'member_expression' || field(at, 'property')?.text !== 'exports') return null;
  // (`const api = module.exports = { ... }` is a second name for it)
  if (put.type !== 'assignment_expression' || !same(field(put, 'left'), at) || put.parent?.type !== 'expression_statement') return null;
  const all = field(put, 'right');
  if (all?.type !== 'object') return null;
  // a function that is called on the object has it as its `this`; within a class that is an object of the class
  if (root.descendantsOfType('this').some((n) => !within(n, 'class_body'))) return null;
  const names = kids(all).map((x) => {
    const key = x.type === 'shorthand_property_identifier' ? x : x.type === 'pair' ? field(x, 'key') : x.type === 'method_definition' ? field(x, 'name') : null;
    if (!/^(shorthand_property_identifier|property_identifier|string|number)$/.test(key?.type)) return null;   // `...more`, `[name]: value`
    const name = key.type === 'string' ? key.text.slice(1, -1) : key.text;
    return name === '__proto__' || name.includes('\\') ? null : name;
  });
  return names.includes(null) ? null : names;
}
const within = (n, type) => { for (let x = n.parent; x; x = x.parent) if (x.type === type) return true; return false; };

/** The files this one takes in as a whole and lets go of: given a second name, handed on, or written into. As they are named here. */
export function letGo(root) {
  const out = new Set(), { text } = root, top = kids(root);
  /** Is all that is done with what is under this name harmless? */
  const kept = (name) => places(root, text, name.text).every((x) => same(x, name) || harmless(x));
  /** Is all that is done with this expression, which is the object, to take something out of it? */
  const harmless = (n) => {
    const p = n.parent;
    if (AROUND.has(p.type)) return harmless(p);
    if (p.type === 'expression_statement') return true;
    if (p.type === 'member_expression' && same(field(p, 'object'), n)) return field(p, 'property').text === 'default' ? harmless(p) : !written(p);   // (`default` is the object itself)
    if (p.type === 'subscript_expression' && same(field(p, 'object'), n)) return !written(p);
    if (p.type !== 'variable_declarator' || !same(field(p, 'value'), n)) return false;
    const to = field(p, 'name');
    return to.type === 'identifier' ? kept(to) : to.type === 'object_pattern' && kids(to).every((x) => (x.type === 'pair_pattern' ? field(x, 'key') : x).text !== 'default');
  };
  const from = (n) => { const s = n && kids(n).find((x) => x.type === 'string'); return s ? s.text.slice(1, -1) : null; };
  for (const n of places(root, text, 'require')) if (n.parent.type === 'call_expression') { const s = from(field(n.parent, 'arguments')); if (s && !harmless(n.parent)) out.add(s); }
  // (`import('./pay').then((pay) => ...)`: what becomes of it there is not followed)
  if (/\bimport\s*\(/.test(text)) for (const n of root.descendantsOfType('import')) if (n.parent.type === 'call_expression') { const s = from(field(n.parent, 'arguments')); if (s && !(n.parent.parent.type === 'await_expression' && harmless(n.parent))) out.add(s); }
  for (const n of top.filter((x) => x.type === 'import_statement')) {
    const s = field(n, 'source')?.text.slice(1, -1) ?? from(kids(n)[0]);
    const whole = n.descendantsOfType('identifier').filter((x) => /^(import_clause|namespace_import|import_require_clause)$/.test(x.parent.type) || (x.parent.type === 'import_specifier' && field(x.parent, 'name').text === 'default' && same(field(x.parent, 'alias'), x)));
    if (s && !whole.every(kept)) out.add(s);
  }
  for (const n of top.filter((x) => x.type === 'export_statement')) { const s = field(n, 'source')?.text.slice(1, -1); if (s && (n.descendantsOfType('namespace_export').length || n.descendantsOfType('export_specifier').some((x) => field(x, 'name').text === 'default'))) out.add(s); }
  return [...out];
}
/** Is something put there: `x.pay = ...`, `[x.pay] = ...`, `for (x.pay of ...)`? */
function written(n) {
  const p = n.parent;
  return (/^(assignment_expression|augmented_assignment_expression|for_in_statement)$/.test(p.type) && same(field(p, 'left'), n)) || /^(update_expression|array_pattern|pair_pattern|assignment_pattern|object_assignment_pattern|rest_pattern)$/.test(p.type);
}
