// JavaScript: can an address of the project mean another file than the language says? What bundles or loads a program can be told so
// (an alias, a hook of Node), and that is a program of its own, which is not read here. So the address is not decided where
// something of it is seen: a file writes the same address as a text that takes nothing in, or puts a way of its own into Node.
import { languageOf } from '../../load.mjs';
import { isMarkup } from '../../markup.mjs';
import { Undecided, stop } from '../files.mjs';
import { fragment, outer } from './names.mjs';
import { mocks } from './runs.mjs';

/** What can be taken from Node's `module` without a way to change how files are found. */
const TELLS = new Set(['builtinModules', 'isBuiltin', 'createRequire']);

/** Where the text of an address takes that file in, or says what it declares. */
const TAKES = /^(import_statement|export_statement|import_require_clause)\.source$|^module\.name$/;

/** Stops where the address that `node` of a file takes in can be sent elsewhere. */
export function turned(names, file, from, node) {
  if (names.compiler) return;   // (it reads no settings but its own, and those are looked at in which/)
  const { files, runs } = names, found = (key, word, is, does) => files.keep(key, () => [...files.texts(files.having(word).filter((p) => languageOf(p) === 'ecma' && !isMarkup(p)))].filter(([, text]) => is.test(text || '')).flatMap(([p]) => {
    // (one that cannot be read is taken for one that does it)
    try { return [...names.file(p, file, node).root.all()].filter((n) => n.type === 'string' && does(n)).map((n) => ({ path: p, n, own: mocks(n) || files.r.isTest(p) })); } catch (why) { if (!(why instanceof Undecided)) throw why; return [{ path: p, why, own: true }]; }
  }));
  // (what a file does to its own run is one thing, and so is all that a test does; a text that a tool reads is another, and that can build all of them)
  const halt = (l, what) => { for (const x of l) if (!x.own || runs.meets(x.path)) { if (x.why) throw x.why; stop({ path: x.path }, x.n, what); } };
  halt(found('hooks', 'module', /['"](node:)?module['"]/, (n) => /^(node:)?module$/.test(fragment(n) || '') && (n.up.type === 'import_statement' || loads(n)) && !taken(n)?.every((x) => TELLS.has(x))).map((x) => ({ ...x, own: true })), 'it can change how Node finds files');
  sent(files, from);
  halt(found(`written ${from}`, from, /./, (n) => fragment(n) === from && !TAKES.test(`${n.up.type}.${n.field}`) && !loads(n)), `'${from}' is written here as a text, and a tool can be told to take another file for it`);
}
/** Stops where settings that are no program say it: the address as a key, and another one as its value (`"alias": { "./pay": "./lib/pay" }`). What package.json and the settings of the compiler say is read (which/). */
function sent(files, from) {
  for (const [path, text] of files.texts(files.having(from).filter((p) => !languageOf(p) && !/(^|\/)(package\.json|(ts|js)config[^/]*\.json)$/.test(p)))) {
    const m = new RegExp(`(["'])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1\\s*:\\s*\\[?\\s*["'](?:[./~@]|<rootDir>)[^"']*["']`).exec(text || '');
    if (m) stop({ path }, { line: text.slice(0, m.index).split('\n').length }, `'${from}' is sent elsewhere here`);
  }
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
