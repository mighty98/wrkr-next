// TypeScript and JavaScript files to facts, and what the language needs from the resolver.
import { posix } from 'node:path';
import { EVERYONE } from './declared.mjs';
import { letGo, sealed } from './commonjs.mjs';
import { HTML } from './html.mjs';
import { codeOf, isMarkup } from './markup.mjs';
import { returnsNothing } from './narrow.mjs';
import { compared, endOf, field, grammar, hasError, joined, kids, lineOf, named, noted, text } from './parse.mjs';
import { Npm, laidOver } from './which/npm.mjs';
import { Compiler } from './which/tsconfig.mjs';

export const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.es6',
  '.html', '.htm', '.xhtml', '.ejs', '.erb', '.hbs', '.handlebars', '.mustache', '.njk', '.twig', '.liquid', '.jinja', '.jinja2', '.j2', '.jsp', '.ftl'];

export async function read(path, source) {
  const ext = posix.extname(path), part = isMarkup(path) ? codeOf(path, source) : null, code = part ? part.text : source;
  const parse = await grammar(/^\.[mc]?ts$/.test(ext) || (part && !part.jsx) ? 'typescript' : 'tsx');
  let broken = false;
  const first = parse(code, (root) => { broken = hasError(root); return broken ? null : moduleOf(root, path); });
  if (!broken) return first;
  // the grammar stops at `&` and `<!--` in a JSX attribute (class names, links, email markup); the same text with
  // them blanked reads fine
  const calm = code.replace(/=\s*("[^"\n]*"|'[^'\n]*'|\{`[^`]*`\})/g, (m) => m.replace(/&|<!--|-->/g, (x) => '_'.repeat(x.length)));
  return parse(calm, (root) => moduleOf(root, path));
}

const SEQ = new Set(['Array', 'ReadonlyArray', 'Set', 'ReadonlySet', 'WeakSet', 'Iterable', 'IterableIterator', 'Iterator', 'AsyncIterable', 'AsyncIterableIterator', 'Generator', 'AsyncGenerator', 'ArrayLike']);
const MAP = new Set(['Map', 'WeakMap', 'ReadonlyMap', 'Record']);
const SAME = new Set(['Partial', 'Required', 'Readonly', 'NonNullable', 'Omit', 'Pick', 'Extract', 'Exclude', 'Awaited', 'NoInfer', 'WeakRef']);

/** What a written type says a value is, when that is one plain thing: 'string', 'number', 'boolean', 'list', 'object'. */
function plainly(n) {
  switch (n?.type) {
    case 'type_annotation': case 'parenthesized_type': case 'readonly_type': return plainly(kids(n)[0]);
    case 'predefined_type': return /^(string|number|boolean)$/.test(n.text) ? n.text : undefined;
    case 'literal_type': { const t = kids(n)[0]?.type; return t === 'true' || t === 'false' ? 'boolean' : t === 'string' || t === 'number' ? t : undefined; }
    case 'template_literal_type': return 'string';
    case 'array_type': case 'tuple_type': return 'list';
    case 'object_type': return 'object';
    case 'union_type': { const l = kids(n).filter((x) => !/^(null|undefined)$/.test(x.text)).map(plainly); return new Set(l).size === 1 ? l[0] : undefined; }
    case 'generic_type': return SEQ.has(field(n, 'name')?.text) ? 'list' : MAP.has(field(n, 'name')?.text) ? 'object' : undefined;
    default: return undefined;
  }
}
/** `name?: string`: what is said of a field beside its type. */
const manner = (m) => { const is = plainly(field(m, 'type')), opt = m.children.some((c) => c.type === '?'); return { ...(is ? { is } : {}), ...(opt ? { opt } : {}) }; };

function type(n) {
  if (!n) return null;
  const one = () => type(kids(n)[0]);
  switch (n.type) {
    case 'type_annotation': case 'parenthesized_type': case 'readonly_type': case 'optional_type': case 'rest_type': case 'opting_type_annotation': return one();
    case 'type_identifier': case 'identifier': return { k: 't', n: n.text, l: lineOf(n) };
    case 'nested_type_identifier': case 'nested_identifier': return { k: 't', n: n.text.replace(/\s/g, ''), l: lineOf(n) };
    case 'this_type': return { k: 'self' };
    case 'array_type': return { k: 'seq', t: one() };
    case 'tuple_type': return { k: 'tup', t: kids(n).map((x) => type(x.type === 'required_parameter' || x.type === 'optional_parameter' ? field(x, 'type') : x)) };
    case 'union_type': return { k: 'or', t: kids(n).map(type) };
    case 'intersection_type': return { k: 'or', t: kids(n).map(type), all: true };
    case 'type_query': return { k: 'of', e: path(kids(n)[0]) };
    case 'function_type': return { k: 'fn', p: params(field(n, 'parameters')), r: type(field(n, 'return_type')) };
    case 'object_type': return { k: 'obj', typed: true, p: members(n) };
    case 'lookup_type': { const [o, i] = kids(n), key = /^['"](.*)['"]$/.exec(i?.text || ''); return key ? { k: 'at', t: type(o), n: key[1] } : { k: 'at', t: type(o), n: null }; }
    case 'generic_type': {
      const h = field(n, 'name').text, a = kids(field(n, 'type_arguments')).map(type);
      // (`n`: a Set is gone through like a list and is none)
      if (SEQ.has(h)) return { k: 'seq', t: a[0], n: h };
      if (MAP.has(h)) return { k: 'map', t: a.at(-1), n: h };
      if (h === 'Promise' || h === 'PromiseLike') return { k: 'wait', t: a[0] };
      if (SAME.has(h)) {
        // the same type for what it can do; which fields it has is another matter
        const cut = /^(Partial|Required|Omit|Pick)$/.exec(h)?.[0], keys = kids(field(n, 'type_arguments'))[1];
        return cut && a[0] ? { ...a[0], cut: [...(a[0].cut || []), { how: cut, keys: keys ? (keys.descendantsOfType('string_fragment') || []).map((x) => x.text) : [] }] } : a[0];
      }
      if (h === 'ReturnType') return { k: 'back', t: a[0] };
      if (h === 'InstanceType') return a[0]?.k === 'of' ? { k: 'made', t: a[0] } : a[0];
      return { k: 't', n: h.replace(/\s/g, ''), a, l: lineOf(n) };
    }
    default: return null;
  }
}
const params = (n) => (n ? kids(n).filter((x) => x.type.endsWith('_parameter')).map((x) => type(field(x, 'type'))) : []);
/** The members of an object type or interface, as [name, type]. */
function members(n) {
  const out = [];
  for (const m of kids(n)) {
    const name = field(m, 'name')?.text;
    if (!name) continue;
    if (m.type === 'property_signature') out.push([name.replace(/^['"]|['"]$/g, ''), type(field(m, 'type')), { ...manner(m), line: lineOf(m) }]);
    else if (m.type === 'method_signature') out.push([name, { k: 'fn', p: params(field(m, 'parameters')), r: type(field(m, 'return_type')) }]);
  }
  return out;
}
/** `typeof loader` inside a type still depends on loader. */
function uses(n, at) { if (n) for (const q of n.descendantsOfType('type_query')) expr(kids(q)[0], at); }
/** `typeof a.b`, as an expression that is not itself a reference. */
function path(n) {
  if (!n) return null;
  if (n.type === 'member_expression') return { k: 'attr', o: path(field(n, 'object')), n: field(n, 'property').text };
  return n.type === 'identifier' ? { k: 'name', n: n.text } : null;
}

const blank = (name, q, n) => ({ name, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });

function moduleOf(root, path_) {
  const mod = { path: path_, lang: 'ecma', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], stars: [], exports: new Map(), typed: [], names: [] };
  // `declare module 'x' { ... }` gives names to a module written elsewhere
  for (const m of root.descendantsOfType('module')) { const name = field(m, 'name'); if (name?.type === 'string') (mod.declares ||= []).push(name.text.slice(1, -1)); }
  // `function Game() { this.size = 4 }` with `Game.prototype.move = ...` is a class in two pieces: one `this` for both
  for (const a of root.descendantsOfType('assignment_expression')) { const m = /^([\w$]+)\.prototype\.[\w$]+$/.exec(field(a, 'left').text); if (m && isFn(bare(field(a, 'right')))) methodsOf(mod, m[1], a); }
  walk(root, { mod, fn: mod, scope: mod, cls: null, q: '' });
  const whole = mod.binds.some((b) => b.to === '=') && sealed(root), lets = letGo(root);
  if (whole) mod.whole = whole;
  if (lets.length) mod.lets = lets;
  return mod;
}

/** The class a constructor function and its prototype are. */
function methodsOf(mod, name, n) {
  let c = mod.protos?.get(name);
  if (!c) { c = { ...blank(name, name, n), bases: [], tps: [], bounds: [], fields: [] }; (mod.protos ||= new Map()).set(name, c); mod.classes.push(c); }
  return c;
}

function walk(n, at) { for (const c of kids(n)) visit(c, at); }

function visit(n, at) {
  switch (n.type) {
    case 'import_statement': return imports(n, at);
    case 'export_statement': return exports(n, at);
    case 'function_declaration': case 'generator_function_declaration': case 'function_signature': func(n, at, field(n, 'name').text, at.scope.fns); return undefined;
    case 'class_declaration': case 'abstract_class_declaration': classOf(n, at, field(n, 'name').text); return undefined;
    case 'interface_declaration': return interfaceOf(n, at);
    case 'type_alias_declaration': uses(field(n, 'value'), at); if (field(n, 'value')?.type === 'object_type') return interfaceOf(n, at, field(n, 'value')); if (at.fn === at.mod) at.mod.names.push(title(field(n, 'name').text, n, 'type')); at.fn.binds.push({ to: field(n, 'name').text, v: { k: 'type', t: type(field(n, 'value')) } }); return undefined;
    case 'lexical_declaration': case 'variable_declaration': for (const d of kids(n)) if (d.type === 'variable_declarator') { if (at.fn === at.mod && field(d, 'name').type === 'identifier' && !holdsCode(field(d, 'value'))) at.mod.names.push(title(field(d, 'name').text, d, 'value')); declare(d, at); } return undefined;
    case 'return_statement': { const e = kids(n)[0] && expr(kids(n)[0], at); if (e) at.fn.returns?.push(returnsNothing(n, 'ecma') ? { k: 'lit', t: 'null' } : e); return undefined; }
    case 'for_in_statement': {
      const e = expr(field(n, 'right'), at), left = field(n, 'left');
      if (left) store(left, field(n, 'operator')?.text === 'in' ? { k: 'expr', e: null } : { k: 'elem', e: { k: 'wait', e } }, at);
      return visit(field(n, 'body'), at);
    }
    case 'internal_module': case 'module': { const b = field(n, 'body'); if (b) walk(b, at); return undefined; }
    case 'enum_declaration': return enumOf(n, at);
    case 'empty_statement': case 'break_statement': case 'continue_statement': case 'debugger_statement': case 'hash_bang_line': return undefined;
    case 'catch_clause': { const b = field(n, 'body'); return visit(b, at); }
    case 'if_statement': case 'while_statement': { const test = field(n, 'condition'); asked(test, at); for (const c of kids(n)) if (c.id !== test?.id) visit(c, at); return undefined; }
    case 'ERROR': case 'expression_statement': case 'statement_block': case 'else_clause': case 'for_statement': case 'do_statement':
    case 'try_statement': case 'finally_clause': case 'switch_statement': case 'switch_body': case 'switch_case': case 'switch_default': case 'throw_statement':
    case 'labeled_statement': case 'with_statement': case 'ambient_declaration': case 'class_static_block': return walk(n, at);
    default: expr(n, at); return undefined;
  }
}

const isFn = (n) => ['arrow_function', 'function_expression', 'function', 'generator_function'].includes(n?.type);
/** The function inside a wrapper: `memo(() => ...)`, `asyncRoute(async (req, res) => ...)`. */
const bare = (n) => { while (n && ['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression'].includes(n.type)) n = kids(n)[0]; return n; };

function declare(d, at) {
  const name = field(d, 'name'), t = field(d, 'type'), value = field(d, 'value'), v = bare(value);
  uses(t, at);
  if (name.type === 'identifier' && isFn(v)) { const f = func(v, at, name.text, at.scope.fns, d); if (t) f.is.wrapped = true; return; }   // its type is said apart from it
  if (name.type === 'identifier' && v?.type === 'class') { classOf(v, at, name.text); return; }
  const e = value && expr(value, name.type === 'identifier' ? { ...at, naming: name.text } : at);
  if (e?.k === 'call') for (const a of e.a) if (a?.k === 'fn' && !a.fn.name && name.type === 'identifier') { a.fn.name = name.text; a.fn.q = at.q + name.text; a.fn.start = lineOf(d); a.fn.named = true; a.fn.is.wrapped = true; break; }
  if (t && e?.k === 'obj') at.mod.typed.push({ t: type(t), e, fn: at.fn });
  store(name, t ? { k: 'join', of: [{ k: 'type', t: type(t) }, ...(e ? [{ k: 'fallback', e }] : [])] } : { k: 'expr', e }, at);
}

/** One function, whatever its form, into `list`. */
function func(n, at, name, list, whole = n) {
  const f = { ...blank(name || '', name ? at.q + name : at.q + '<function>', whole), params: [], ret: type(field(n, 'return_type')), returns: [], yields: [], is: {} };
  f.end = Math.max(endOf(n), f.end);
  if (n.type === 'arrow_function') f.is.arrow = true;
  if (!name) f.is.lambda = true;
  const words = new Set();
  for (let i = 0; i < n.childCount; i++) { const c = n.child(i); if (!named(c)) words.add(c.type); else if (c.type === 'accessibility_modifier') words.add(c.text); }
  if (words.has('async')) f.is.async = true;
  if (words.has('*') || n.type.startsWith('generator')) f.is.gen = true;
  if (words.has('get')) f.is.prop = true;
  if (words.has('set')) f.is.setter = true;
  if (words.has('static')) f.is.static = true;
  const tps = field(n, 'type_parameters');
  if (tps) { f.tps = []; f.bounds = []; for (const p of kids(tps)) { f.tps.push(field(p, 'name')?.text || p.text); f.bounds.push(type(kids(field(p, 'constraint') || p).find((x) => x.type !== 'type_identifier' || field(p, 'constraint')) || null)); } }
  if (name && at.fn === at.mod && at.mod.protos?.has(name)) f.makes = at.mod.protos.get(name);
  const own = { ...at, fn: f, scope: f, cls: f.makes ?? at.cls, q: f.q + '.', naming: null };
  const ps = field(n, 'parameters') || field(n, 'parameter');
  for (const p of ps ? (ps.type === 'formal_parameters' ? kids(ps) : [ps]) : []) param(p, f, own, at);
  const body = field(n, 'body');
  if (!body) f.is.overload = true;
  list.push(f);
  if (body) { if (body.type === 'statement_block') walk(body, own); else { const e = expr(body, own); if (e) f.returns.push(e); } }
  if (f.ret) for (const e of f.returns) if (e.k === 'obj') at.mod.typed.push({ t: f.ret, e, fn: f });
  return f;
}

function param(p, f, own, at) {
  if (p.type === 'decorator') return;
  let id = p, t = null, d = null, rest = null, opt = false;
  if (p.type === 'required_parameter' || p.type === 'optional_parameter') { id = field(p, 'pattern') || kids(p)[0]; t = type(field(p, 'type')); d = field(p, 'value'); opt = p.type === 'optional_parameter'; }
  else if (p.type === 'assignment_pattern') { id = field(p, 'left'); d = field(p, 'right'); }
  if (id?.type === 'rest_pattern') { rest = 'seq'; id = kids(id)[0]; if (t?.k === 'seq') t = t.t; }
  if (!id || id.type === 'this') return;
  uses(field(p, 'type'), own);
  for (const c of kids(p)) if (c.type === 'decorator') expr(kids(c)[0], own);
  const is = plainly(field(p, 'type'));
  f.params.push({ n: pattern(id, own), t, d: d ? expr(d, own) : null, rest, opt: opt || !!d, ...(is ? { is } : {}), ...noted(kids(p).filter((c) => c.type === 'decorator')) });
  // constructor(private readonly orders: Orders)
  if (f.is.ctor && at.cls && kids(p).some((c) => c.type === 'accessibility_modifier') || (f.is.ctor && at.cls && /^\s*readonly\b/.test(p.text))) at.cls.fields.push({ n: id.text, t, e: null });
}

/** A binding pattern: a name, [a, b], or { key: name }. */
function pattern(n, at) {
  switch (n?.type) {
    case 'identifier': case 'shorthand_property_identifier_pattern': return n.text;
    case 'object_pattern': return kids(n).map((c) => {
      if (c.type === 'shorthand_property_identifier_pattern') return { key: c.text, to: c.text };
      if (c.type === 'pair_pattern') return { key: field(c, 'key').text.replace(/^['"]|['"]$/g, ''), to: pattern(field(c, 'value'), at) };
      if (c.type === 'object_assignment_pattern') { expr(field(c, 'right'), at); return { key: field(c, 'left').text, to: field(c, 'left').text, or: true }; }   // `{ pay = none }`: it may be missing
      if (c.type === 'rest_pattern') return { rest: kids(c)[0]?.text };
      return null;
    });
    case 'array_pattern': { const out = []; let i = 0; for (let k = 0; k < n.childCount; k++) { const c = n.child(k); if (c.type === ',') i++; else if (named(c)) out[i] = c.type === 'rest_pattern' ? { rest: kids(c)[0]?.text } : pattern(c, at); } return Array.from(out, (x) => x ?? null); }
    case 'assignment_pattern': expr(field(n, 'right'), at); return pattern(field(n, 'left'), at);
    default: return null;
  }
}

function classOf(n, at, name) {
  const c = { ...blank(name, at.q + name, n), bases: [], tps: [], bounds: [], fields: [] };
  typeParams(n, c);
  if ([...kids(n), ...(n.parent?.type === 'export_statement' ? kids(n.parent) : [])].some((h) => h.type === 'decorator')) c.marked = true;
  for (const h of kids(n)) {
    if (h.type === 'decorator') expr(kids(h)[0], at);
    if (h.type !== 'class_heritage') continue;
    for (const x of kids(h)) {
      if (x.type === 'implements_clause') { c.bases.push(...kids(x).map(type)); continue; }
      const base = x.type === 'extends_clause' ? field(x, 'value') : x, args = x.type === 'extends_clause' ? field(x, 'type_arguments') : null;
      const e = expr(base, at);
      c.bases.push(/^[\w$.]+$/.test(base.text) ? { k: 't', n: base.text, a: args ? kids(args).map(type) : undefined } : { k: 'made', t: { k: 'of', e } });
    }
  }
  at.scope.classes.push(c);
  const own = { ...at, fn: c, scope: c, cls: c, q: c.q + '.', naming: null };
  for (const m of kids(field(n, 'body'))) {
    const nm = field(m, 'name'), key = nm?.text.replace(/^['"]|['"]$/g, '');
    if (m.type === 'method_definition' || m.type === 'abstract_method_signature' || m.type === 'method_signature') {
      if (key === 'constructor') { const list = { push: (f) => { f.is.ctor = true; c.fns.push(f); } }; const f0 = method(m, own, key, list, true); f0.is.ctor = true; }
      else { const f = method(m, own, key, c.fns); if (m.type === 'abstract_method_signature') { f.is.overload = false; f.is.abstract = true; } }
    } else if (m.type === 'public_field_definition' || m.type === 'field_definition' || m.type === 'property_signature') {
      const value = field(m, 'value'), v = bare(value), t = type(field(m, 'type'));
      if (!key) continue;
      if (isFn(v)) { func(v, own, key, c.fns, m); continue; }
      c.fields.push({ n: key, t, e: value ? { k: 'expr', e: expr(value, own) } : null, line: lineOf(m), ...manner(m) });
    } else if (m.type === 'index_signature') c.open = true;   // `[name: string]: any`
    else if (m.type === 'decorator') expr(kids(m)[0], own);
    else if (m.type === 'class_static_block') walk(m, own);
  }
  return c;
}
function method(m, own, key, list, ctor) {
  if (!ctor) return func(m, own, key, list);
  // parameter properties need to know they are in a constructor before the parameters are read
  const hold = [];
  own.ctorNext = true;
  const f = funcCtor(m, own, key, hold);
  list.push(f);
  return f;
}
function funcCtor(m, own, key, list) {
  const f = func({ __proto__: m, type: m.type, childForFieldName: (x) => (x === 'body' ? null : m.childForFieldName(x)), childCount: m.childCount, child: (i) => m.child(i), startPosition: m.startPosition, endPosition: m.endPosition }, own, key, { push() {} }, m);
  f.is.ctor = true; f.is.overload = !field(m, 'body');
  const at = { ...own, fn: f, scope: f, q: f.q + '.' };
  for (const p of kids(field(m, 'parameters'))) if (kids(p).some((c) => c.type === 'accessibility_modifier') || /^(@[\w.]+(\([^)]*\))?\s*)*(readonly|override)\b/.test(p.text)) { const id = field(p, 'pattern') || kids(p)[0]; own.cls.fields.push({ n: id.text, t: type(field(p, 'type')), e: null }); }
  list.push(f);
  if (field(m, 'body')) walk(field(m, 'body'), at);
  return f;
}

function typeParams(n, c) {
  const tps = field(n, 'type_parameters');
  for (const p of tps ? kids(tps) : []) { c.tps.push(field(p, 'name')?.text || p.text); const b = field(p, 'constraint'); c.bounds.push(b ? type(kids(b)[0]) : null); }
}

/** A constant or a type alias: something with a name that others use, though it is neither function nor class. */
const title = (name, n, kind) => ({ name, q: name, start: lineOf(n), end: endOf(n), kind });
const holdsCode = (v) => !!v && /^(arrow_function|function_expression|function|class|generator_function)$/.test(v.type);
function enumOf(n, at) {
  const c = { ...blank(field(n, 'name').text, at.q + field(n, 'name').text, n), bases: [], tps: [], bounds: [], fields: [], is: {}, kind: 'enum' };
  at.scope.classes.push(c);
  for (const m of kids(field(n, 'body'))) { const k = m.type === 'enum_assignment' ? field(m, 'name') : m; c.fields.push({ n: k.text.replace(/^['"]|['"]$/g, ''), t: null, e: null, static: true }); if (m.type === 'enum_assignment') expr(field(m, 'value'), at); }
}

function interfaceOf(n, at, body = field(n, 'body')) {
  const name = field(n, 'name').text, c = { ...blank(name, at.q + name, n), bases: [], tps: [], bounds: [], fields: [], is: { interface: true } };
  typeParams(n, c);
  for (const h of kids(n)) if (h.type === 'extends_type_clause' || h.type === 'extends_clause') c.bases.push(...kids(h).map(type));
  at.scope.classes.push(c);
  if (name === 'Object' || name === 'Function') (at.mod.declares ||= []).push(EVERYONE);   // `declare global { interface Object { far(): void } }`
  const own = { ...at, fn: c, scope: c, cls: c, q: c.q + '.' };
  for (const m of kids(body)) {
    const key = field(m, 'name')?.text.replace(/^['"]|['"]$/g, '');
    if (m.type === 'method_signature' && key) { const f = func(m, own, key, c.fns); f.is.overload = false; f.is.abstract = true; }
    else if (m.type === 'index_signature') c.open = true;   // `[name: string]: any`
    else if (m.type === 'property_signature' && key) c.fields.push({ n: key, t: type(field(m, 'type')), e: null, line: lineOf(m), ...manner(m) });
  }
}

/** `x = value`, `this.x = value`, `exports.x = value`, `[a, b] = value`. */
function store(n, v, at) {
  switch (n.type) {
    case 'identifier': case 'object_pattern': case 'array_pattern': at.fn.binds.push({ to: pattern(n, at), v: at.sets ? { ...v, set: true } : v }); return;
    case 'member_expression': {
      const o = field(n, 'object'), name = field(n, 'property').text;
      if (o.type === 'this' && at.cls) at.cls.fields.push({ n: name, t: null, e: v, fn: at.fn });
      const to = { k: 'attr', o: expr(o, at), n: name, line: lineOf(field(n, 'property')), store: true };
      at.fn.refs.push(to);
      if (o.type !== 'this' && v.e) (at.fn.stores ||= []).push({ to, e: v.e });
      return;
    }
    // `all[order.id] = order`
    case 'subscript_expression': { const to = expr(n, at); if (to?.k === 'sub' && v.e) (at.fn.puts ||= []).push({ o: to.o, e: v.e, line: lineOf(n) }); return; }
    default: expr(n, at);
  }
}

function assign(n, at) {
  const left = field(n, 'left'), right = field(n, 'right'), v = bare(right), text = left.text;
  const out = /^(module\.)?exports(?:\.([\w$]+))?$/.exec(text);
  if (out && (out[1] || out[2])) {
    const name = out[2];
    if (name) {
      if (isFn(v)) { const f = func(v, at, field(v, 'name')?.text || name, at.mod.fns, n); if (f.name !== name) at.mod.exports.set(name, f.name); return { k: 'fn', fn: f }; }
      const e = expr(right, at);
      if (e?.k === 'name' && e.n === name) return e;
      const local = `exports.${name}`; at.mod.binds.push({ to: local, v: { k: 'expr', e } }); at.mod.exports.set(name, local);
      return e;
    }
    if (isFn(v)) { const f = func(v, at, field(v, 'name')?.text || 'exports', at.mod.fns, n); const e = { k: 'name', n: f.name }; at.mod.binds.push({ to: '=', v: { k: 'expr', e } }); return e; }
    const e = expr(right, at);
    at.mod.binds.push({ to: '=', v: { k: 'expr', e } });
    return e;
  }
  // Thing.prototype.run = function () {}: a method of Thing
  const proto = /^([\w$]+)\.prototype\.([\w$]+)$/.exec(text);
  if (proto && isFn(v)) {
    const c = methodsOf(at.mod, proto[1], n);
    const f = func(v, { ...at, cls: c, q: `${proto[1]}.` }, proto[2], c.fns, n);
    return { k: 'fn', fn: f };
  }
  if (left.type === 'member_expression' && isFn(v)) {
    // app.use = function use() {}: a function kept on an object
    const f = func(v, at, field(left, 'property').text, at.fn.lambdas, n); f.named = true; f.is.lambda = false;
    const e = { k: 'fn', fn: f }, o = field(left, 'object');
    if (o.type === 'this' && at.cls) at.cls.fields.push({ n: f.name, t: null, e: { k: 'expr', e }, fn: at.fn });
    else if (o.type === 'identifier') (at.mod.kept ||= []).push({ o: o.text, n: f.name, e, fn: at.fn });
    expr(o, at);
    return e;
  }
  const e = expr(right, at);
  store(left, { k: 'expr', e }, { ...at, sets: true });
  return e;
}

/** An expression that is only looked at where it stands, a condition or something shown: its value goes nowhere from there. */
function asked(n, at) { const e = expr(n, at); if (e?.k === 'name' || e?.k === 'attr') e.idle = true; else if (e?.k === 'fn') e.fn.idle = true; return e; }

/**
 * One expression by itself, for whoever reads a piece of a file again (reaches/syntax.mjs): `fnOf(node)` says which function
 * of the facts one written in it is, `nameOf(text)` what a name goes by there.
 */
export function exprOf(n, { fnOf, nameOf } = {}) {
  const fn = { ...blank('', '', n), returns: [], params: [] };
  return expr(n, { mod: { ...fn, typed: [], names: [], exports: new Map() }, fn, scope: fn, cls: null, q: '', fnOf, nameOf });
}

function expr(n, at) {
  if (!n) return null;
  if (at.fnOf && isFn(n)) { const f = at.fnOf(n); return f && { k: 'fn', fn: f }; }
  const many = (l) => l.map((x) => expr(x, at)).filter(Boolean);
  switch (n.type) {
    case 'identifier': case 'shorthand_property_identifier': { if (n.text === 'undefined') return null; const e = { k: 'name', n: at.nameOf ? at.nameOf(n.text) : n.text, line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'this': return { k: 'this' };
    case 'super': return { k: 'super' };
    case 'member_expression': { const p = field(n, 'property'), e = { k: 'attr', o: expr(field(n, 'object'), at), n: p.text, line: lineOf(p) }; at.fn.refs.push(e); return e; }
    case 'subscript_expression': {
      const o = expr(field(n, 'object'), at), i = field(n, 'index'), key = /^['"]([\w$]+)['"]$/.exec(i?.text || '');
      if (key) { const e = { k: 'attr', o, n: key[1], line: lineOf(i) }; at.fn.refs.push(e); return e; }
      const by = expr(i, at);
      return /^\d+$/.test(i?.text || '') ? { k: 'sub', o, i: Number(i.text) } : { k: 'sub', o, i: null, by };
    }
    case 'call_expression': case 'new_expression': return callOf(n, at);
    case 'arrow_function': case 'function_expression': case 'function': case 'generator_function': {
      const f = func(n, at, field(n, 'name')?.text, at.fn.lambdas);
      if (f.name) f.named = true;
      return { k: 'fn', fn: f };
    }
    case 'class': { const c = classOf(n, at, field(n, 'name')?.text || at.naming || 'class'); return { k: 'name', n: c.name }; }
    case 'object': return objectOf(n, at);
    case 'array': return { k: 'seq', e: many(kids(n).map((x) => x)), l: null, tup: kids(n).length };
    case 'spread_element': { const e = expr(kids(n)[0], at); return { k: 'sub', o: e, i: null, spread: true }; }
    case 'await_expression': return { k: 'wait', e: expr(kids(n)[0], at) };
    case 'yield_expression': { const e = kids(n)[0] && expr(kids(n)[0], at); if (e && at.fn.yields) at.fn.yields.push(e); return null; }
    case 'parenthesized_expression': case 'non_null_expression': case 'instantiation_expression': return expr(kids(n)[0], at);
    case 'as_expression': case 'satisfies_expression': { const [e, t] = kids(n); const v = expr(e, at); uses(t, at); if (t && v?.k === 'obj' && t.text !== 'const') at.mod.typed.push({ t: type(t), e: v, fn: at.fn }); if (!t || n.type === 'satisfies_expression' || t.text === 'const') return v; return { k: 'cast', t: type(t), e: v }; }
    case 'type_assertion': { const [t, e] = kids(n); return { k: 'cast', t: type(kids(t)[0]), e: expr(e, at) }; }
    case 'ternary_expression': { const test = asked(field(n, 'condition'), at), e = many([field(n, 'consequence'), field(n, 'alternative')]); return { k: 'any', e, ...(e.length === 2 && (test?.k === 'name' || test?.k === 'attr') ? { test } : {}) }; }
    case 'binary_expression': {
      const op = field(n, 'operator')?.text, only = op !== '||' && op !== '??' && op !== '+', l = (only ? asked : expr)(field(n, 'left'), at), r = (only && op !== '&&' ? asked : expr)(field(n, 'right'), at);
      compared(at, op, l, r, n);
      if (op === 'in' && l?.k === 'lit' && l.t === 'string' && r) at.fn.refs.push({ k: 'attr', o: r, n: l.v, line: lineOf(n) });   // `'total' in order` asks for the field
      return op === '||' || op === '??' ? { k: 'any', e: [l, r].filter(Boolean), else: true } : op === '&&' ? { k: 'any', e: [l, r].filter(Boolean), and: true } : op !== '+' ? { k: 'lit', t: 'number' } : joined(l, r) || { k: 'lit', t: 'number', p: [l, r] };
    }
    case 'assignment_expression': return assign(n, at);
    case 'augmented_assignment_expression': { const l = expr(field(n, 'left'), at), r = expr(field(n, 'right'), at); const added = field(n, 'operator')?.text === '+=' && (joined(l, r) || { k: 'lit', t: 'number', p: [l, r] }); if (field(n, 'left').type === 'identifier') at.fn.binds.push({ to: field(n, 'left').text, v: { k: 'expr', e: added || r, set: true } }); else if (r && /^(\?\?|\|\||&&)=$/.test(field(n, 'operator')?.text)) { if (l?.k === 'attr' && l.o?.k !== 'this') (at.fn.stores ||= []).push({ to: l, e: r }); else if (l?.k === 'sub') (at.fn.puts ||= []).push({ o: l.o, e: r, line: lineOf(n) }); } return { k: 'any', e: [l, r].filter(Boolean) }; }
    case 'sequence_expression': return many(kids(n)).at(-1) || null;
    case 'string': return { k: 'lit', t: 'string', v: n.text.slice(1, -1) };
    case 'template_string': return template(n, at);
    case 'number': case 'true': case 'false': case 'null': return { k: 'lit', t: n.type };
    case 'regex': return { k: 'lit', t: 'regex', re: field(n, 'pattern')?.text, flags: field(n, 'flags')?.text || '' };
    case 'unary_expression': case 'update_expression': kids(n).forEach((x) => asked(x, at)); return { k: 'lit', t: 'number' };
    case 'jsx_opening_element': case 'jsx_self_closing_element': {
      const name = field(n, 'name') || kids(n)[0];
      const e = name && /^[A-Z]|\./.test(name.text) ? expr(name, at) : null, props = { k: 'obj', p: [], spread: [], line: lineOf(n), end: endOf(n) };
      for (const c of kids(n)) {
        const [as, v] = c.type === 'jsx_attribute' ? kids(c) : [null, c.type === 'jsx_expression' ? kids(c)[0] : null];
        const was = at.fn.lambdas?.length;
        if (as) { const x = e ? expr(v?.type === 'jsx_expression' ? kids(v).find((y) => y.type !== 'comment') : v, at) : asked(v, at); if (x) props.p.push([as.text, x, { line: lineOf(c) }]);
          // `<input onChange={(event) => ...}>`: an element of the browser tells it, by that name
          if (!e && v?.type === 'jsx_expression' && /^(arrow_function|function_expression|function)$/.test(kids(v)[0]?.type) && at.fn.lambdas.length > was) at.fn.lambdas[was].hears = as.text; }
        else if (v?.type === 'spread_element') { const x = expr(kids(v)[0], at); if (x) { props.spread.push(x); (props.over ||= []).push(props.p.length); } } else many(kids(c));
      }
      if (e) { e.call = true; e.args = null; if (props.p.length || props.spread.length) e.props = props; }
      return null;
    }
    case 'nested_identifier': { const [o, p] = kids(n), e = { k: 'attr', o: expr(o, at), n: p.text, line: lineOf(p) }; at.fn.refs.push(e); return e; }
    case 'jsx_expression': kids(n).forEach((x) => asked(x, at)); return null;   // what is shown
    case 'jsx_text': case 'jsx_closing_element': case 'property_identifier': case 'type_arguments': case 'type_annotation': case 'comment': return null;
    case 'statement_block': case 'lexical_declaration': case 'variable_declaration': case 'function_declaration': visit(n, at); return null;
    default: many(kids(n)); return null;
  }
}

/** `/orders/${id}`: the text between the holes is what no child node covers. */
function template(n, at) {
  const parts = [], all = n.text, from = n.startIndex;
  let done = 1;
  for (const c of kids(n)) if (c.type === 'template_substitution') { parts.push(all.slice(done, c.startIndex - from), expr(kids(c)[0], at)); done = c.endIndex - from; }
  return text('string', [...parts, all.slice(done, -1)]);
}

function objectOf(n, at) {
  const e = { k: 'obj', p: [], spread: [], line: lineOf(n), end: endOf(n) };   // `over`: how many of p stand before each spread, and give way to it
  for (const c of kids(n)) {
    if (c.type === 'spread_element') { const x = expr(kids(c)[0], at); if (x) { e.spread.push(x); (e.over ||= []).push(e.p.length); } continue; }
    if (c.type === 'shorthand_property_identifier') { e.p.push([c.text, expr(c, at), { line: lineOf(c) }]); continue; }
    const key = (field(c, 'key') || field(c, 'name'))?.text.replace(/^['"]|['"]$/g, '');
    if (!key) continue;
    const value = c.type === 'pair' ? field(c, 'value') : null, v = c.type === 'method_definition' ? c : bare(value);
    if (c.type === 'method_definition' || isFn(v)) {
      const f = func(v, { ...at, q: at.naming ? `${at.q}${at.naming}.` : at.q }, key, at.fn.lambdas, c);
      f.named = true; f.obj = e;
      e.p.push([key, { k: 'fn', fn: f, prop: f.is.prop }, { line: lineOf(c) }]);
    } else e.p.push([key, expr(value, { ...at, naming: at.naming ? `${at.naming}.${key}` : key }), { line: lineOf(c) }]);
  }
  return e;
}

function callOf(n, at, fn = field(n, 'function') || field(n, 'constructor')) {
  // the grammar reads `await get<T>(x)` as `(await get)<T>(x)`; the language awaits the call
  if (fn.type === 'await_expression') return { k: 'wait', e: callOf(n, at, kids(fn)[0]) };
  const args = field(n, 'arguments'), made = n.type === 'new_expression';
  if (fn.text === 'require' || fn.type === 'import') { const s = args && kids(args)[0]; if (s?.type === 'string') { const from = s.text.slice(1, -1); (at.mod.loads ||= []).push(from); return { k: 'call', f: null, a: [], from, line: lineOf(n), dynamic: fn.type === 'import' }; } }
  const f = fn.type === 'super' ? { k: 'super' } : expr(fn, at), e = { k: 'call', f, a: [], kw: {}, line: lineOf(n), made };
  const targs = field(n, 'type_arguments');
  if (targs) { e.targs = kids(targs).map(type); uses(targs, at); }
  if (f && f.k !== 'super') { f.call = true; f.args = e.a; f.made = made; if (e.targs) f.targs = e.targs; }
  if (f?.k === 'call' || f?.k === 'sub') (at.fn.again ||= []).push(f);   // `make()(x)`, `all[name](x)`: what is called has no name
  if (f?.k === 'super') { const r = { k: 'attr', o: { k: 'super' }, n: 'constructor', line: lineOf(n), call: true, args: e.a }; at.fn.refs.push(r); }
  if (args?.type === 'template_string') { e.a.rest = true; expr(args, at); return e; }   // code`...`
  for (const a of args ? kids(args) : []) {
    if (a.type === 'spread_element') { e.a.rest = true; e.a.sure ??= e.a.length; }
    const x = expr(a, at);
    if (x?.k === 'fn') x.fn.arg = { call: e, i: e.a.length };
    e.a.push(x);
  }
  return e;
}

function imports(n, at) {
  const src = field(n, 'source');
  if (!src) return;
  const from = src.text.slice(1, -1), list = at.mod.imports;
  for (const c of kids(n)) {
    if (c.type !== 'import_clause') continue;
    for (const x of kids(c)) {
      if (x.type === 'identifier') list.push({ as: x.text, from, name: 'default' });
      else if (x.type === 'namespace_import') list.push({ as: kids(x)[0].text, from, name: '*' });
      else if (x.type === 'named_imports') for (const s of kids(x)) list.push({ as: (field(s, 'alias') || field(s, 'name')).text, from, name: field(s, 'name').text, line: lineOf(s) });
    }
  }
}

function exports(n, at) {
  const src = field(n, 'source'), from = src?.text.slice(1, -1), mod = at.mod, isDefault = n.children.some((c) => c.type === 'default');
  for (const c of kids(n)) if (c.type === 'decorator') expr(kids(c)[0], at);
  const d = field(n, 'declaration');
  if (d) {
    visit(d, at);
    const name = field(d, 'name')?.text;
    if (isDefault && name) mod.exports.set('default', name);
    return;
  }
  const value = field(n, 'value');
  if (value) {
    const v = bare(value);
    if (isFn(v)) { const f = func(v, at, field(v, 'name')?.text || 'default', mod.fns, n); mod.exports.set('default', f.name); return; }
    if (v.type === 'class') { const c = classOf(v, at, field(v, 'name')?.text || 'default'); mod.exports.set('default', c.name); return; }
    // `export default Page` hands it on; it does not use it
    if (v.type === 'identifier') { mod.exports.set('default', v.text); return; }
    mod.binds.push({ to: 'default', v: { k: 'expr', e: expr(value, { ...at, naming: 'default' }) } });
    return;
  }
  const clause = kids(n).find((c) => c.type === 'export_clause'), space = kids(n).find((c) => c.type === 'namespace_export');
  if (space) { mod.imports.push({ as: kids(space)[0].text, from, name: '*' }); return; }
  if (!clause) { if (from) mod.stars.push({ from }); else for (const c of kids(n)) expr(c, at); return; }
  for (const s of kids(clause)) {
    const name = field(s, 'name').text, as = (field(s, 'alias') || field(s, 'name')).text;
    if (from) { const local = `from ${from} ${name} ${mod.imports.length}`; mod.imports.push({ as: local, from, name, line: lineOf(s) }); mod.exports.set(as, local); } else if (as !== name) mod.exports.set(as, name);
  }
}

// ---- what TypeScript and JavaScript mean by these facts

const none = () => new Set();
/** Is this file one a page loads as it is, no module, or a page with scripts in it? */
export const isScript = (m) => !!m.path && (HTML.test(m.path) || !m.imports.length && !m.exports.size && !m.stars.length);
/** JSON with comments and trailing commas, as plain JSON; text inside strings ("@/*") is left alone. */
const plain = (t) => t.replace(/^\uFEFF/, '').replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, s) => s || '').replace(/("(?:\\.|[^"\\])*")|,(\s*[}\]])/g, (m, s, end) => s || end);
const TRY = ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.mts', '/index.js', '/index.jsx', '/index.mjs', '/index.cjs', '/index.d.ts', '.es6', '.js.es6'];
const ONE = new Set(['find', 'findLast', 'pop', 'shift', 'at', 'get', 'deref']);
const KEEP = new Set(['filter', 'slice', 'sort', 'toSorted', 'reverse', 'toReversed', 'concat', 'splice', 'fill', 'add', 'set', 'catch', 'finally']);
const EACH = new Set(['map', 'filter', 'forEach', 'find', 'findLast', 'findIndex', 'findLastIndex', 'some', 'every', 'flatMap', 'then']);

/** `"shop": "workspace:@acme/shop@*"`, `"shop": "link:../shop"`: the names a manifest gives to packages of the project. */
function otherNames(needs, dir) {
  return Object.entries(needs).flatMap(([as, v]) => {
    const m = typeof v === 'string' ? /^(?:workspace|npm|link|file|portal):(.+)$/.exec(v) : null;
    if (!m) return [];
    if (m[1][0] === '.') return [{ as, at: posix.join(dir, m[1]), dir }];
    const name = /^(@?[^@]+)@/.exec(m[1])?.[1];
    return name && name !== as ? [{ as, name, dir }] : [];
  });
}

/** The file of the project that an address in a manifest means, as JavaScript finds it; true for a folder with code in it, else null. */
function codeAt(paths) {
  const all = new Set(paths.filter((p) => extensions.some((e) => p.endsWith(e)))), folders = new Set([...all].flatMap((p) => p.split('/').slice(0, -1).map((_, i, l) => l.slice(0, i + 1).join('/'))));
  return (at) => { const x = at.replace(/^\.\/|\/$/g, ''); return [x, ...TRY.map((e) => x + e)].find((p) => all.has(p)) || (folders.has(x) || null); };
}

export const policy = {
  ctor: 'constructor', promises: true, overloads: false,
  iterate: [],

  open(r, mods, config) {
    r.paths = []; r.packages = [];
    r.homes = [];   // every folder with a manifest, also one without a name
    const renamed = [];
    const known = new Map();   // the settings a file has, and those it takes over from another (`extends`)
    for (const { path: p, text } of config) {
      const dir = posix.dirname(p), base = posix.basename(p);
      let json;
      try { json = JSON.parse(plain(text)); } catch { continue; }
      if (base === 'package.json') { r.homes.push({ dir, needs: new Set(Object.keys({ ...json.dependencies, ...json.devDependencies })) }); renamed.push(...otherNames({ ...json.dependencies, ...json.devDependencies }, dir)); if (json.name) r.packages.push({ name: json.name, dir, needs: new Set(Object.keys({ ...json.dependencies, ...json.devDependencies })), main: [json.source, json.types, json.main, typeof json.exports === 'string' ? json.exports : json.exports?.['.']?.import ?? json.exports?.['.']?.default ?? json.exports?.['.']].filter((x) => typeof x === 'string'), exports: json.exports }); continue; }
      known.set(p, { from: [json.extends || []].flat().filter((x) => typeof x === 'string' && x[0] === '.').map((x) => posix.join(dir, x)), o: json.compilerOptions || {}, dir });
    }
    // each setting as the nearest file says it, read from where that file is
    const said = (p, key, seen = new Set()) => { const c = known.get(p) || known.get(`${p}.json`); if (!c || seen.has(c)) return null; seen.add(c); if (c.o[key]) return { v: c.o[key], dir: c.dir }; for (const x of c.from.toReversed()) { const s = said(x, key, seen); if (s) return s; } return null; };
    for (const [p, { dir }] of known) {
      const base = said(p, 'baseUrl'), root = base && posix.join(base.dir, base.v), paths = said(p, 'paths');
      if (paths) for (const [k, v] of Object.entries(paths.v)) r.paths.push({ dir, k, to: v.map((x) => posix.join(root ?? paths.dir, x)) });
      if (root) r.paths.push({ dir, k: '*', to: [`${root}/*`], loose: true });
    }
    r.laid = [...known].flatMap(([p, { dir }]) => { const x = said(p, 'rootDirs'); return x ? [{ dir, roots: x.v.map((d) => posix.join(x.dir, d).replace(/(?<=.)\/$/, '')) }] : []; }).sort((a, b) => b.dir.length - a.dir.length);
    r.paths.sort((a, b) => b.dir.length - a.dir.length || Number(!!a.loose) - Number(!!b.loose) || b.k.length - a.k.length);
    for (const { as, name, at, dir } of renamed) { const p = r.packages.find((x) => (name ? x.name === name : x.dir === at)); if (p) r.packages.push({ ...p, name: as, within: dir }); }
    r.packages.sort((a, b) => b.name.length - a.name.length);
    this.admit(r, mods);
  },

  /** `Shop.open = function () {}` is a field of the class it is put on. */
  admit(r, mods) {
    for (const m of mods) for (const x of m.kept || []) { const c = m.classes.find((y) => y.name === x.o); if (c) c.fields.push({ n: x.n, t: null, e: { k: 'expr', e: x.e }, fn: null }); else m.binds.push({ to: `${x.o}.${x.n}`, v: { k: 'expr', e: x.e } }); }
  },

  /** A script without an import or an export shares what stands at its top with the other scripts of its page. */
  global(r, n, env) {
    if (!isScript(env.mod)) return none();
    for (const p of r.rooted.beside(env.mod.path)) { const m = r.file(p), got = m && isScript(m) && r.exported(m, n, true); if (got?.size) return got; }
    return none();
  },

  file(r, p) {
    const at = posix.normalize(p).replace(/^\.\//, '');
    const bareName = at.replace(/\.(js|jsx|mjs|cjs)$/, '');
    for (const x of [at, ...(bareName !== at ? ['.ts', '.tsx', '.mts', '.cts'].map((e) => bareName + e) : []), ...TRY.map((e) => at + e)]) {
      const m = r.file(x);
      if (m) return m;
      if (r.known?.has(x)) { r.lack = x; return null; }   // a file of the project that is not here
    }
    return null;
  },

  /** The addresses that `./pay` can mean in a file, each without an ending: with `rootDirs` there is more than its own folder. */
  addresses(r, path, s) { const at = posix.join(posix.dirname(path), s), laid = r.laid.find((x) => x.dir === '.' || path.startsWith(`${x.dir}/`)); return laid ? laidOver(at, laid.roots) : [at]; },
  /**
   * Why an address may lead elsewhere than `module` says, or null: a setting that decides it and is not understood, or another copy
   * of a package. `to`: what module gave; `files`: { paths, text, keep }, every file of the project (understood/files.mjs).
   */
  doubt(r, to, i, path, files) {
    const near = /^\.\.?(\/|$)/.test(i.from), at = to.lack || to[0]?.path, of = { paths: files.paths, text: files.text, fetch: (l) => files.fetch(l), plain }, npm = files.keep('npm', () => new Npm({ ...of, code: codeAt(files.paths) }));
    const why = files.keep('tsconfig', () => new Compiler({ ...of, home: (name) => npm.home(name) })).doubt(path, { name: i.from, near, there: !!at, ours: !!to.by, alone: () => !this.versions(r, to, i, near && posix.join(posix.dirname(path), i.from), files) });
    if (why || !to.by) return why;
    const { name, dir, e, sub, guess } = to.by;
    return npm.link(name, dir, path) || guess || npm.several(dir, e, sub) || npm.strange(dir, at);
  },
  /** Is there a file whose name begins like that of the one that was found, or like the address, and that may give the name too? It can be the version for a platform (`pay.ios.ts`). */
  versions(r, to, i, address, files) {
    const own = to.lack || to[0].path, bare = (p) => p.replace(/(\.d)?\.[cm]?[jt]sx?$/, ''), begins = [bare(own), ...(address ? [bare(address)] : [])], named = !/^(\*|default)$/.test(i.name ?? '*');
    const all = files.keep('code', () => files.paths.filter((p) => extensions.some((e) => p.endsWith(e))).sort()), from = (b) => { let lo = 0, hi = all.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (all[mid] < b) lo = mid + 1; else hi = mid; } return lo; };
    const alike = (p) => {
      if (bare(p) === bare(own)) return false;
      const m = r.file(p);
      return !m || !named || m.stars.length > 0 || m.exports.has(i.name) || r.table(m).has(i.name) || (m.names || []).some((x) => x.name === i.name);
    };
    for (const b of begins) for (let k = from(b); k < all.length && all[k].startsWith(b); k++) if (!all[k].includes('/', b.length) && alike(all[k])) return true;   // (a suffix is a part of the name of a file)
    return false;
  },

  module(r, i, from) {
    const s = i.from, key = `${posix.dirname(from.path)} ${s}`, near = /^\.\.?(\/|$)/.test(s);
    r.found ||= new Map();
    // (while the folders given out are looked for, such an address is not an answer to keep)
    if (r.rooted.busy && s[0] === '/') { r.cuts++; return []; }
    if (r.found.has(key)) { const had = r.found.get(key); if (had.lack) { const m = r.file(had.lack); if (m) { had.push(m); delete had.lack; } } return had; }
    r.lack = null;
    let hit = null, by = null;
    if (near) for (const at of this.addresses(r, from.path, s)) { hit = this.file(r, at); if (hit || r.lack) break; }
    if (/^\/(?!\/)/.test(s)) hit = r.rooted.of(from.path, s, (p) => this.file(r, p));
    else if (!near) for (const { dir, k, to } of r.paths) {
      if (dir !== '.' && !from.path.startsWith(`${dir}/`)) continue;
      const star = k.indexOf('*'), head = star < 0 ? k : k.slice(0, star), tail = star < 0 ? '' : k.slice(star + 1);
      if (star < 0 ? s !== k : !(s.startsWith(head) && s.endsWith(tail))) continue;
      const mid = star < 0 ? '' : s.slice(head.length, s.length - tail.length);
      for (const t of to) { hit = this.file(r, t.replace('*', mid)); if (hit || r.lack) break; }
      if (hit || r.lack) break;
    }
    if (!hit && !near && !r.lack) for (const p of r.packages) {
      if (s !== p.name && !s.startsWith(`${p.name}/`)) continue;
      if (p.within && p.within !== '.' && !from.path.startsWith(`${p.within}/`)) continue;
      const sub = s.slice(p.name.length + 1);
      const e = p.exports?.[sub ? `./${sub}` : '.'], x = typeof e === 'string' ? e : e?.import ?? e?.default ?? e?.types, guess = [];
      if (sub) { hit = typeof x === 'string' && this.file(r, posix.join(p.dir, x)); if (!hit && !r.lack) { if (p.exports) guess.push(`"exports" of ${p.dir}/package.json does not lead to a file of the project`); hit = this.file(r, posix.join(p.dir, sub)); } }
      else for (const y of p.main) { hit = this.file(r, posix.join(p.dir, y)); if (hit || r.lack) break; }
      if (!sub && !hit && !r.lack && !p.main.length) hit = this.file(r, posix.join(p.dir, 'index'));
      if (!hit && !r.lack) { guess.push(`what ${p.dir}/package.json leads to is made by the build, and what from is not said`); hit = (sub ? null : this.file(r, posix.join(p.dir, 'src/index')) || this.file(r, posix.join(p.dir, 'index'))) || (sub ? this.file(r, posix.join(p.dir, 'src', sub)) : null); }
      if (hit || r.lack) { by = { name: p.name, dir: p.dir, e, sub, guess: guess[0] }; break; }
    }
    if (!hit && !near && !r.lack && s[0] !== '/') hit = r.named.of(from.path, s, (p) => this.file(r, p));
    const out = hit ? [hit] : [];
    if (r.lack) out.lack = r.lack;
    if (by) out.by = by;   // (the package that has it: `doubt`)
    if (r.named.busy && !hit && !near) return out;   // asked while the names are read
    r.found.set(key, out);
    return out;
  },

  /** `import x from './common.js'`: what module.exports was given, or the module itself. */
  importFallback(r, i, from) {
    const out = [];
    for (const m of this.module(r, i, from)) {
      const v = r.exported(m, '=', true);
      if (i.name === 'default') out.push(...(v || [r.mod(m)]));
      else for (const x of v || []) out.push(...r.member(x, i.name));
    }
    return out;
  },
  submodule(r, m, n) { const v = r.exported(m, '=', true), out = none(); for (const x of v || []) for (const y of r.member(x, n)) out.add(y); return out; },

  /** The value a callback is handed by an array, a map or a promise. */
  callback(r, v, name, i) {
    if (v.k === 'tup') v = r.of('seq', new Set(v.l.flatMap((s) => [...s])));
    if (v.k !== 'of') return null;
    if (EACH.has(name)) return i === 0 ? v.s : name === 'then' ? null : i === 2 ? new Set([v]) : null;
    if (name === 'sort' || name === 'toSorted') return v.s;
    if (name === 'reduce' || name === 'reduceRight') return i === 1 ? v.s : null;
    return null;
  },

  call(r, e, env) {
    const known = this.does(r, e, env);
    // somebody else's wrapper around one of ours, given by name: `memo(Button)`, `debounce(save)`. Calling what it
    // gives calls ours, as for a function written right inside it.
    const first = e.a?.[0], f = e.f;
    if (known?.size || e.from || e.made || !/^(name|attr)$/.test(first?.k) || !/^(name|attr)$/.test(f?.k) || r.expr(f, env).size || (f.k === 'attr' && r.expr(f.o, env).size)) return known;
    const ours = new Set([...r.expr(first, env)].filter((v) => v.k === 'fn' || v.k === 'class'));
    return ours.size ? ours : known;
  },
  does(r, e, env) {
    if (e.from) {
      const out = none();
      for (const m of this.module(r, e, env.mod)) { const v = !e.dynamic && r.exported(m, '=', true); if (v?.size) for (const x of v) out.add(x); else out.add(r.mod(m)); }
      return e.dynamic ? new Set([r.of('wait', out)]) : out;
    }
    const f = e.f, a = e.a, of = (x) => (x ? r.expr(x, env) : none());
    if (f?.k !== 'attr') {
      // Redux Toolkit's createSlice({ reducers }) gives the reducers back as its actions, by their names
      if (f?.k === 'name' && f.n === 'createSlice' && a[0]?.k === 'obj' && !r.lookup(f.n, env).size) { const given = a[0].p?.find((x) => x[0] === 'reducers')?.[1]; if (given) return new Set([r.shape(e.slice ||= { k: 'obj', p: [['actions', given], ['caseReducers', given]] }, env)]); }
      if (e.made && f?.k === 'name' && (SEQ.has(f.n) || MAP.has(f.n)) && !r.lookup(f.n, env).size) return new Set([r.of(MAP.has(f.n) ? 'map' : 'seq', e.targs?.length ? r.type(e.targs.at(-1), env) : MAP.has(f.n) ? new Set([...r.elem(of(a[0]))].flatMap((v) => (v.k === 'tup' ? [...(v.l[1] || [])] : []))) : r.elem(of(a[0])))]);
      return null;
    }
    const name = f.n, back = () => { const s = none(); for (const v of of(a[0])) for (const x of r.call(v)) s.add(x); return s; };
    const flat = (s) => new Set([...s].flatMap((v) => (v.k === 'of' && v.kind === 'wait' ? [...v.s] : [v])));
    if (f.o?.k === 'name') {
      const seq = (s) => new Set([r.of('seq', s)]);
      if (f.o.n === 'Object' && (name === 'values' || name === 'entries') && a.length) { const s = none(); for (const v of of(a[0])) { if (v.k === 'of') for (const x of v.s) s.add(x); else if (v.k === 'shape') for (const [n] of v.node.p) for (const x of r.member(v, n)) s.add(x); } return seq(name === 'values' ? s : new Set([r.tup([none(), s])])); }
      if (f.o.n === 'Object' && (name === 'freeze' || name === 'assign' || name === 'create' || name === 'seal')) return new Set(a.flatMap((x) => [...of(x)]));
      if (f.o.n === 'Array' && name === 'from') return seq(a[1] ? new Set([...of(a[1])].flatMap((v) => [...r.call(v)])) : r.elem(of(a[0])));
      if (f.o.n === 'Promise' && (name === 'all' || name === 'allSettled') && a[0]) { if (a[0].k === 'seq') return new Set([r.of('wait', new Set([r.tup(a[0].e.map((x) => flat(of(x))))]))]); return new Set([r.of('wait', seq(flat(r.elem(of(a[0])))))]); }
      if (f.o.n === 'Promise' && (name === 'resolve' || name === 'race' || name === 'any')) return new Set([r.of('wait', name === 'resolve' ? flat(of(a[0])) : flat(r.elem(of(a[0]))))]);
    }
    const out = none();
    let hit = false;
    for (let v of of(f.o)) {
      if (v.k === 'tup') v = r.of('seq', new Set(v.l.flatMap((s) => [...s])));
      if (v.k === 'fn' && name === 'bind') { hit = true; out.add(v); continue; }
      if (v.k === 'fn' && (name === 'call' || name === 'apply')) { hit = true; for (const x of r.call(v)) out.add(x); continue; }
      if (v.k !== 'of') continue;
      hit = true;
      if (v.kind === 'wait') { if (name === 'then') out.add(r.of('wait', flat(back()))); else out.add(v); continue; }
      if (ONE.has(name)) for (const x of v.s) out.add(x);
      else if (KEEP.has(name)) out.add(v);
      else if (name === 'map') out.add(r.of('seq', back()));
      else if (name === 'flatMap') out.add(r.of('seq', r.elem(back())));
      else if (name === 'flat') out.add(r.of('seq', r.elem(v.s)));
      else if (name === 'values') out.add(r.of('seq', v.s));
      else if (name === 'entries') out.add(r.of('seq', new Set([r.tup([none(), v.s])])));
      else if (name === 'reduce') { for (const x of a[1] ? of(a[1]) : v.s) out.add(x); for (const x of back()) out.add(x); }
    }
    return hit ? out : null;
  },
};
