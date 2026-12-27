// JavaScript: can an address of the project mean another file than the language says? What bundles or loads a program can be told so
// (an alias, a hook of Node), and that is a program of its own, which is not read here. So the address is not decided where
// something of it is seen: a file writes the same address as a text that takes nothing in, or puts a way of its own into Node.
import { languageOf } from '../../load.mjs';
import { isMarkup } from '../../markup.mjs';
import { stop } from '../files.mjs';
import { fragment, outer } from './names.mjs';

/** What can be taken from Node's `module` without a way to change how files are found. */
const TELLS = new Set(['builtinModules', 'isBuiltin', 'createRequire']);

/** Where the text of an address takes that file in, or says what it declares. */
const TAKES = /^(import_statement|export_statement|import_require_clause)\.source$|^module\.name$/;

/** Stops where the address that `node` of a file takes in can be sent elsewhere. */
export function turned(names, file, from, node) {
  const { files } = names, each = (word, is) => [...files.texts(files.having(word).filter((p) => languageOf(p) === 'ecma' && !isMarkup(p)))].filter(([, text]) => is.test(text || '')).map(([p]) => names.file(p, file, node));
  const hook = files.keep('hooks', () => each('module', /['"](node:)?module['"]/).flatMap((f) => [...f.root.all()].filter((n) => n.type === 'string' && /^(node:)?module$/.test(fragment(n) || '') && /^(import_statement|arguments)$/.test(n.up.type) && !taken(n)?.every((x) => TELLS.has(x))).map((n) => [f, n]))[0]);
  if (hook) stop(hook[0], hook[1], 'it can change how Node finds files');
  const at = files.keep(`written ${from}`, () => each(from, /./).flatMap((f) => [...f.root.all()].filter((n) => n.type === 'string' && fragment(n) === from && !TAKES.test(`${n.up.type}.${n.field}`) && !loads(n)).map((n) => [f, n]))[0]);
  if (at) stop(at[0], at[1], `'${from}' is written here as a text, and a tool can be told to take another file for it`);
}
/** `import('./pay')`, `require('./pay')`. Not where it is handed straight to a call: that can be a tool, which is told which file is meant (`vi.mock(import('./pay'))`). */
function loads(n) { const f = n.up.type === 'arguments' && n.up.parts.length === 1 && n.up.up.type === 'call_expression' ? n.up.up.at('function') : null; return n.up.type === 'literal_type' || (f?.type === 'import' && f.up.up.type !== 'arguments') || f?.text === 'require'; }
/** The names that are taken from a module where its address stands: `import { a } from`, `const { a } = require()`, `require().a`. Null: all of it. */
function taken(n) {
  if (n.up.type === 'import_statement') {
    const l = [...n.up.all()].filter((x) => x.type === 'import_specifier');
    return l.length && !n.up.parts.some((c) => c.type === 'import_clause' && c.parts.some((x) => x.type !== 'named_imports')) ? l.map((x) => x.at('name').text) : null;
  }
  const call = outer(n.up.up), u = call.up;
  if (u.type === 'member_expression' && call.field === 'object') return [u.at('property').text];
  if (u.type !== 'variable_declarator' || u.at('name').type !== 'object_pattern') return null;
  const l = u.at('name').parts.map((p) => (p.type === 'pair_pattern' ? p.at('key') : p));
  return l.every((p) => p.type === 'property_identifier' || p.type === 'shorthand_property_identifier_pattern') ? l.map((p) => p.text) : null;
}
