// What a condition says of a value where it holds: `if (!options) return options` gives back nothing, not the options.
import { field, kids } from './parse.mjs';

/** Tree nodes by what they mean, for the languages where a value that is not there can be asked for as a condition. */
const SAYS = {
  ecma: { not: 'unary_expression', compare: 'binary_expression', either: '||', same: ['===', '=='], none: ['null', 'undefined'], plain: /^typeof\b/ },
  python: { not: 'not_operator', compare: 'comparison_operator', either: 'or', same: ['is', '=='], none: ['none'], plain: /^$/ },
};
const PLAIN = new Set(['string', 'number', 'boolean', 'undefined', 'bigint', 'symbol']);

/** Is what this return gives back certainly nothing or a plain value, by the condition it stands right behind? */
export function returnsNothing(n, lang) {
  const given = kids(n)[0], block = n.parent;
  if (!given || !block) return false;
  // only the first thing done: after that the value can be another one
  const own = block.type === 'if_statement' ? n : kids(block)[0]?.id === n.id ? block : null, test = own?.parent;
  if (!own || !['if_statement', 'elif_clause'].includes(test?.type) || field(test, 'consequence')?.id !== own.id) return false;
  return without(field(test, 'condition'), given.text, SAYS[lang]);
}

function without(c, text, says) {
  while (c?.type === 'parenthesized_expression') c = kids(c)[0];
  if (!c) return false;
  const l = kids(c), op = c.children.find((x) => !x.isNamed)?.type;
  if (c.type === says.not) return (says.not === 'not_operator' || op === '!') && l[0]?.text === text;
  if (op === says.either) return l.length === 2 && l.every((x) => without(x, text, says));
  if (c.type !== says.compare || !says.same.includes(op) || l.length !== 2) return false;
  if (l[0].text === text) return says.none.includes(l[1].type);
  return says.plain.test(l[0].text) && kids(l[0])[0]?.text === text && PLAIN.has(kids(l[1])[0]?.text);
}

const BRANCHES = new Set(['if_statement', 'elif_clause', 'else_clause', 'try_statement', 'except_clause', 'for_statement', 'while_statement', 'conditional_expression', 'boolean_operator', 'case_clause']);
/** Python: is this read only on some ways through its function? Then what is read need not be there. */
export function onlySometimes(n) {
  for (let x = n, p = n.parent; p && !/_definition$|^lambda$|^module$/.test(p.type); x = p, p = p.parent) if (BRANCHES.has(p.type) && !always(p, x)) return true;
  return false;
}
/** The condition of an `if`, and what a loop goes over, are looked at whatever comes out. */
const always = (p, x) => (p.type === 'if_statement' && field(p, 'condition')?.id === x.id) || (p.type === 'for_statement' && field(p, 'right')?.id === x.id) || (p.type === 'boolean_operator' && field(p, 'left')?.id === x.id);
