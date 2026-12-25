// Which lines of a file hold something that can run. A comment, a type, an empty line and a line of nothing but brackets
// cannot: nobody can say of them that they were tried, and nobody has to.
import { posix } from 'node:path';
import { languageOf } from './load.mjs';
import { codeOf, isMarkup } from './markup.mjs';
import { grammar, hasError, kids, named } from './parse.mjs';

const GRAMMAR = { csharp: 'c_sharp' };
/** What TypeScript takes out before anything runs. (Every other kind of type is called something_type.) */
const ERASED = new Set(['interface_declaration', 'type_alias_declaration', 'ambient_declaration', 'type_annotation', 'asserts_annotation', 'type_predicate_annotation', 'type_arguments', 'type_parameters', 'type_identifier', 'nested_type_identifier', 'implements_clause', 'function_signature', 'abstract_method_signature', 'method_signature', 'index_signature']);
const TYPES_ONLY = new Set(['import_statement', 'export_statement']);
const WORD = /[^\s(){}[\]<>,;:/]/;   // more than a bracket or what stands between two things

/** The numbers of these lines, from 1, as a Set; null for a file that is no code this reads. */
export async function linesThatRun(path, source) {
  const lang = languageOf(path);
  if (!lang) return null;
  const text = source.replace(/\r\n/g, '\n'), out = new Set(), ecma = lang === 'ecma', part = ecma && isMarkup(path) ? codeOf(path, text, []) : null;
  const parse = await grammar(!ecma ? GRAMMAR[lang] ?? lang : /^\.[mc]?ts$/.test(posix.extname(path)) || (part && !part.jsx) ? 'typescript' : 'tsx');
  const erased = (n) => /comment/.test(n.type) || (ecma && (ERASED.has(n.type) || (named(n) && n.type.endsWith('_type'))
    || (TYPES_ONLY.has(n.type) && (n.children.some((c) => c.type === 'type') || (n.type === 'export_statement' && kids(n).length > 0 && kids(n).every((c) => ERASED.has(c.type)))))));
  const walk = (n) => {
    if (erased(n)) return;
    if (n.children.length) { for (const c of n.children) walk(c); return; }
    n.text.split('\n').forEach((t, i) => { if (WORD.test(t)) out.add(n.startPosition.row + 1 + i); });
  };
  // (What the grammar cannot read is not called idle.)
  const known = parse(part ? part.text : text, (root) => { if (hasError(root)) return false; walk(root); return true; });
  if (!known) text.split('\n').forEach((t, i) => { if (WORD.test(t)) out.add(i + 1); });
  return out;
}
