// JavaScript: can an address of the project mean another file than the language says? What bundles or loads a program can be told so
// (an alias, a hook of Node), and that is a program of its own, which is not read here. So the address is not decided where
// something of it is seen: a file writes the same address as a text that takes nothing in, or puts a way of its own into Node.
import { languageOf } from '../../load.mjs';
import { isMarkup } from '../../markup.mjs';
import { Undecided, stop } from '../files.mjs';
import { fragment, meaning, outer, role } from './names.mjs';
import { mocks } from './runs.mjs';

/** What can be taken from Node's `module` without a way to change how files are found. */
const TELLS = new Set(['builtinModules', 'isBuiltin', 'createRequire']);

/** Where the text of an address takes that file in, or says what it declares. */
const TAKES = /^(import_statement|export_statement|import_require_clause)\.source$|^module\.name$/;

/** Stops where the address that `node` of a file takes in can be sent elsewhere. */
export function turned(names, file, from, node) {
  if (/\.[mc]?tsx?$/.test(file.path)) return;
  const open = names.turning ||= [];
  if (open.at(-1) === from) return;   // (asked on the way to its own answer: that one stops, when it does)
  if (open.includes(from)) stop(file, node, `where '${from}' leads depends on itself`);
  open.push(from);
  try { looked(names, file, from, node); } finally { open.pop(); }
}
function looked(names, file, from, node) {
  const { files, runs } = names, found = (key, word, is, does) => files.keep(key, () => [...files.texts(files.having(word).filter((p) => languageOf(p) === 'ecma' && !isMarkup(p)))].filter(([, text]) => is.test(text || '')).flatMap(([p]) => {
    // (one that cannot be read is taken for one that does it)
    try { return [...names.file(p, file, node).root.all()].filter((n) => n.type === 'string' && does(n)).map((n) => ({ path: p, n, own: mocks(n) || files.r.isTest(p) })); } catch (why) { if (!(why instanceof Undecided)) throw why; return [{ path: p, why, own: true }]; }
  }));
  // (what a file does to its own run is one thing, and so is all that a test does; a text that a tool reads is another, and that can build all of them)
  const halt = (l, what) => { for (const x of l) if (!x.own || runs.meets(x.path)) { if (x.why) throw x.why; stop({ path: x.path }, x.n, what); } else runs.apart.add(x.path); };
  halt(found('hooks', 'module', /['"](node:)?module['"]/, (n) => /^(node:)?module$/.test(fragment(n) || '') && (n.up.type === 'import_statement' || loads(n)) && !taken(n)?.every((x) => TELLS.has(x))).map((x) => ({ ...x, own: true })), 'it can change how Node finds files');
  sent(files, from);
  halt(found(`written ${from}`, from, /./, (n) => fragment(n) === from && !TAKES.test(`${n.up.type}.${n.field}`) && !loads(n) && !listed(n) && !same(names, n, from) && !told(names, n)), `'${from}' is written here as a text, and a tool can be told to take another file for it`);
}
/** Stops where settings that are no program say it: the address as a key, and another one as its value (`"alias": { "./pay": "./lib/pay" }`). What package.json and the settings of the compiler say is read (which/). */
function sent(files, from) {
  for (const [path, text] of files.texts(files.having(from).filter((p) => !languageOf(p) && !/(^|\/)(package\.json|(ts|js)config[^/]*\.json)$/.test(p)))) {
    const m = new RegExp(`(["'])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1\\s*:\\s*\\[?\\s*["'](?:[./~@]|<rootDir>)[^"']*["']`).exec(text || '');
    if (m) stop({ path }, { line: text.slice(0, m.index).split('\n').length }, `'${from}' is sent elsewhere here`);
  }
}
/** What the settings of a tool do with a list of names, as its manual has it: `transpilePackages` compiles these packages too, `externals` leaves their names as they are. Neither takes another file for one. */
const LISTS = [[/(^|\/)next\.config\.[cm]?[jt]s$/, 'transpilePackages'], [/(^|\/)webpack\.config\.[cm]?[jt]s$/, 'externals']];
/** One of such a list, or of what a module is made with (AMD: `define(['@x/pay'], (pay) => ...)`), which takes it in? */
function listed(n) {
  const l = n.up, u = l.up;
  if (l.type !== 'array') return false;
  if (u.type === 'arguments') return /^(define|require|requirejs)$/.test(u.up.at('function')?.text) && !meaning(l.root.file, u, u.up.at('function').text, 'value').length;
  return u.type === 'pair' && LISTS.some(([file, key]) => file.test(l.root.file.path) && u.at('key').text === key);
}
/** `{ '@x/pay': pay }`, where `pay` is all that this very address gives: the same file is taken. */
function same(names, n, from) {
  const v = n.up.type === 'pair' && n.field === 'key' ? n.up.at('value') : null, file = n.root.file, l = v?.type === 'identifier' ? meaning(file, v, v.text, 'value') : [];
  return l.length === 1 && l[0].node.type === 'namespace_import' && fragment([...l[0].node.around()].find((u) => u.type === 'import_statement').at('source')) === from;
}
/** Is it handed to a function of the project that only puts it into a longer text, or asks whether it is there: `outdated('kbn.pay()', '@x/pay')`? What is made of it there is no longer this address. */
function told(names, n) {
  const call = n.up.type === 'arguments' ? n.up.up : null, f = call?.type === 'call_expression' ? call.at('function') : null;
  if (f?.type !== 'identifier') return false;
  let l;
  try { l = names.behind(n.root.file, f, f.text, 'value'); } catch (e) { if (e instanceof Undecided) return false; throw e; }
  const d = l.length === 1 && !l[0].module && !l[0].part ? l[0] : null, code = d?.node.type === 'variable_declarator' && d.node.up.has('const') ? d.node.at('value') : d?.node, p = code?.at('body') && code.at('parameters')?.parts[n.up.parts.indexOf(n)], name = p?.at('pattern');
  return name?.type === 'identifier' && !p.at('value') && !d.file.written('arguments', new Set(['identifier'])).length && d.file.written(name.text, new Set(['identifier', 'shorthand_property_identifier'])).every((x) => {
    if (x === name || !meaning(d.file, x, name.text, 'value').some((y) => y.node === p)) return true;
    return (x.up.type === 'template_substitution' && x.up.up.parts.some((y) => y.type === 'string_fragment')) || (x.up.type === 'parenthesized_expression' && x.up.field === 'condition') || (role(d.file, x) === 'use' && x.up.type === 'unary_expression');
  });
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
