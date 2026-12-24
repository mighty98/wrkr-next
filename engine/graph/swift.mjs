// Swift files to facts, and what Swift needs from the resolver.
//
// The files of a module see each other without imports. An extension adds to a type from any file. The labels of the
// arguments are part of a function's name, so they tell versions apart.
import { endOf, field, grammar, joined, kids, lineOf, text } from './parse.mjs';

export const extensions = ['.swift'];

let parse = null;
export async function read(path, text) { parse = await grammar('swift'); return parse(bare(text), (root) => moduleOf(root, path)); }

// Newer Swift than the grammar knows, put the older way, letter for letter so that every place stays: a macro is
// called like a function, `any Shape` is Shape, and so on.
const gap = (x) => x.replace(/[^\n]/g, ' ');
const bare = (text) => text
  .replace(/#(?!(?:if|else|elseif|endif|available|unavailable|selector|keyPath|sourceLocation|warning|error|file|fileID|filePath|line|column|function|dsohandle|colorLiteral|imageLiteral|fileLiteral)\b)(?=[A-Za-z_]\w*\s*[({])/g, ' ')
  .replace(/\b(any|some|borrowing|consuming|sending|nonisolated\(unsafe\)|isolated)(?=\s+[A-Z(])/g, gap)
  .replace(/\bthrows\([^()\n]*\)/g, (x) => `throws${gap(x.slice(6))}`)
  .replace(/\b(async)(?=\s+let\b)/g, gap)
  .replace(/^([ \t]*)(package|nonisolated)(?=\s+\w)/gm, (m, a, x) => a + gap(x));

const SEQ = new Set(['Array', 'Set', 'ArraySlice', 'ContiguousArray', 'Sequence', 'Collection', 'AnySequence', 'AnyCollection', 'AsyncStream', 'AsyncThrowingStream', 'OrderedSet', 'Deque']), MAP = new Set(['Dictionary', 'OrderedDictionary']), THROUGH = new Set(['Optional', 'Published', 'Binding', 'State', 'ObservedObject', 'StateObject', 'EnvironmentObject']);

function type(n) {
  if (!n) return null;
  switch (n.type) {
    case 'user_type': {
      const names = kids(n).filter((x) => x.type === 'type_identifier').map((x) => x.text), last = names.at(-1), a = kids(kids(n).find((x) => x.type === 'type_arguments') || { namedChildren: [] }).map(type);
      if (names.length === 1 && last === 'Self') return { k: 'self' };
      if (THROUGH.has(last) && a[0]) return a[0];
      if (SEQ.has(last)) return { k: 'seq', t: a[0] };
      if (MAP.has(last)) return { k: 'map', t: a[1] };
      return { k: 't', n: names.join('.'), ...(a.length ? { a } : {}), l: lineOf(n) };
    }
    case 'type_identifier': return { k: 't', n: n.text, l: lineOf(n) };
    case 'optional_type': case 'implicitly_unwrapped_type': return type(field(n, 'wrapped') || kids(n)[0]);
    case 'array_type': return { k: 'seq', t: type(field(n, 'name') || kids(n)[0]) };
    case 'dictionary_type': return { k: 'map', t: type(kids(n).at(-1)) };
    case 'tuple_type': { const l = kids(n).filter((x) => x.type === 'tuple_type_item'); return l.length === 1 ? type(kids(l[0]).at(-1)) : { k: 'tup', t: l.map((x) => type(kids(x).at(-1))), names: l.map((x) => (kids(x).length > 1 ? kids(x)[0].text : null)) }; }
    case 'function_type': { const l = kids(n), p = field(n, 'params'), r = l.at(-1); return { k: 'fn', p: p ? kids(p).map((x) => type(kids(x).at(-1))) : [], r: r && r !== p ? type(r) : null }; }
    case 'protocol_composition_type': return { k: 'or', t: kids(n).map(type).filter(Boolean) };
    case 'opaque_type': case 'existential_type': case 'metatype': case 'type_annotation': return type(kids(n).at(-1));
    default: return null;
  }
}
const isType = (n) => /_type$|^type_identifier$/.test(n.type);

const blank = (name, q, n) => ({ name, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });
const inner = (at) => ({ ...at, vars: new Map(), out: at });
let count = 0;
const give = (name, at) => { const id = `${name}@${++count}`; at.vars.set(name, id); return id; };
const named = (name, at) => { for (let x = at; x; x = x.out) { const id = x.vars?.get(name); if (id) return id; } return name; };
const marks = (n) => kids(n).find((x) => x.type === 'modifiers')?.text || '';

function moduleOf(root, path) {
  const mod = { path, lang: 'swift', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], names: [], extends: [] };
  count = 0;
  for (const c of kids(root)) visit(c, { mod, fn: mod, scope: mod, cls: null, q: '', vars: new Map(), out: null });
  return mod;
}

function generics(n, x) {
  x.tps = []; x.bounds = [];
  for (const p of kids(kids(n).find((y) => y.type === 'type_parameters') || { namedChildren: [] })) if (p.type === 'type_parameter') { const l = kids(p); x.tps.push(l[0].text); x.bounds.push(l[1] ? type(l[1]) : null); }
  for (const w of kids(kids(n).find((y) => y.type === 'type_constraints') || { namedChildren: [] })) { const l = kids(kids(w)[0] || w), i = x.tps.indexOf(l[0]?.text); if (i >= 0 && l[1]) x.bounds[i] ||= type(l[1]); }
}

/** Children with the fields they stand in. */
function fields(n) { const c = n.walk(), out = []; if (c.gotoFirstChild()) do out.push([typeof c.currentFieldName === 'function' ? c.currentFieldName() : c.currentFieldName, c.currentNode]); while (c.gotoNextSibling()); return out; }

function params(n, own) {
  return kids(n).filter((x) => x.type === 'parameter').map((p, i) => {
    const ext = field(p, 'external_name')?.text, name = kids(p).filter((x) => x.type === 'simple_identifier').at(ext ? 1 : 0)?.text || `<${i}>`, t = type(kids(p).filter(isType).at(-1));
    const all = kids(n), dflt = n.children.slice(n.children.findIndex((c) => c.startIndex === p.startIndex) + 1).find((c) => c.type === '=' || c.type === ',' || c.type === ')')?.type === '=';
    void all;
    return { n: give(name, own), t, label: ext === '_' ? '' : ext || name, ...(dflt ? { d: { k: 'lit', t: 'default' } } : {}), ...(/\.\.\.$/.test(p.text) || p.nextSibling?.type === '...' ? { rest: 'seq' } : {}) };
  });
}

function func(n, at, name, extra = {}) {
  const f = { ...blank(name, at.q + name, n), params: [], ret: null, returns: [], yields: [], is: { ...extra } }, m = marks(n), own = { ...at, fn: f, scope: f, q: `${f.q}.`, vars: new Map(), out: null };
  generics(n, f);
  if (/\b(static|class)\b/.test(m)) f.is.static = true;
  if (/\b(private|fileprivate)\b/.test(m)) f.is.local = true;
  f.params = params(n, own);
  const seen = fields(n), arrow = seen.findIndex(([, x]) => x.type === '->');
  if (arrow >= 0) f.ret = type(seen.slice(arrow + 1).find(([, x]) => isType(x))?.[1]); else if (n.type === 'subscript_declaration') f.ret = type(kids(n).filter(isType).at(-1));
  const b = field(n, 'body') || kids(n).find((x) => x.type === 'computed_property');
  if (b) body(b, own); else if (at.cls?.kind === 'interface') f.is.abstract = true;
  return f;
}
/** Statements; what a single expression gives is what the function gives. */
function body(n, at) {
  const list = n.type === 'statements' ? n : kids(n).find((x) => x.type === 'statements');
  if (list) { const l = kids(list); l.forEach((c) => { const e = statement(c, at); if (e && l.length === 1) at.fn.returns?.push(e); }); return; }
  for (const c of kids(n)) if (/^computed_/.test(c.type)) { const own = inner(at); if (c.type === 'computed_setter') give(kids(c).find((x) => x.type === 'simple_identifier')?.text || 'newValue', own); body(c, own); }
}

function visit(n, at) {
  switch (n.type) {
    case 'import_declaration': return;
    case 'class_declaration': case 'protocol_declaration': klass(n, at); return;
    case 'function_declaration': case 'protocol_function_declaration': { const name = field(n, 'name')?.text; if (name) at.scope.fns.push(func(n, at, name)); return; }
    case 'init_declaration': at.scope.fns.push(func(n, at, 'init', { ctor: true })); return;
    case 'deinit_declaration': at.scope.fns.push(func(n, at, 'deinit')); return;
    case 'subscript_declaration': at.scope.fns.push(func(n, at, 'subscript')); return;
    case 'property_declaration': case 'protocol_property_declaration': property(n, at); return;
    case 'typealias_declaration': { const name = field(n, 'name'); if (name) at.mod.names.push({ name: name.text, q: at.q + name.text, start: lineOf(n), end: endOf(n), kind: 'type', owner: at.cls ? at.q.slice(0, -1) : '', t: type(kids(n).filter(isType).at(-1)), alias: true }); return; }
    case 'associatedtype_declaration': case 'operator_declaration': case 'precedence_group_declaration': case 'directive': return;
    default: statement(n, at);
  }
}

function klass(n, at) {
  const word = n.children.find((x) => /^(class|struct|enum|actor|extension|protocol)$/.test(x.type))?.type, nm = field(n, 'name'), names = nm.type === 'user_type' ? kids(nm).filter((x) => x.type === 'type_identifier').map((x) => x.text) : [nm.text];
  const c = { ...blank(names.at(-1), at.q + names.join('.'), n), bases: [], fields: [], kind: n.type === 'protocol_declaration' ? 'interface' : word || 'class', cases: {} };
  generics(n, c);
  if (/\b(private|fileprivate)\b/.test(marks(n))) c.local = true;
  for (const s of kids(n)) if (s.type === 'inheritance_specifier') { const t = type(field(s, 'inherits_from')); if (t?.k === 't') c.bases.push(t); else if (t?.k === 'or') c.bases.push(...t.t.filter((x) => x.k === 't')); }
  const own = { ...at, scope: c, fn: c, cls: c, q: `${c.q}.`, vars: new Map(), out: null }, b = field(n, 'body');
  if (word === 'extension') { c.kind = 'extension'; at.mod.extends.push({ c, names }); }
  at.scope.classes.push(c);
  for (const m of b ? kids(b) : []) {
    if (m.type !== 'enum_entry') { visit(m, own); continue; }
    let last = null;
    for (const x of kids(m)) if (x.type === 'simple_identifier') { last = x.text; c.cases[last] = []; c.fields.push({ n: last, t: { k: 't', n: c.name }, e: null, static: true }); } else if (x.type === 'enum_type_parameters' && last) { let label = null; for (const y of kids(x)) if (y.type === 'simple_identifier') label = y.text; else if (isType(y)) { c.cases[last].push([label, type(y)]); label = null; } }
  }
}

/** `let a = f()`, `var total: Int { ... }`, a stored or computed property. */
function property(n, at) {
  const m = marks(n), still = /\b(static|class)\b/.test(m), inClass = at.cls && at.fn === at.cls, top = at.fn === at.mod;
  let name = null, t = null;
  const done = (v, computed) => {
    if (!name) return;
    const ids = names(name);
    if (computed) { if (ids[0]) { const f = { ...blank(ids[0], at.q + ids[0], n), params: [], ret: t, returns: [], yields: [], is: { prop: true, ...(still ? { static: true } : {}), ...(/\b(private|fileprivate)\b/.test(m) ? { local: true } : {}) } }; at.scope.fns.push(f); body(computed, { ...at, fn: f, scope: f, q: `${f.q}.`, vars: new Map(), out: null }); } name = null; t = null; return; }
    const e = v && stands(expr(v, at), { t }), src = { k: 'join', of: [...(t ? [{ k: 'type', t }] : []), ...(e ? [{ k: 'fallback', e }] : [])] };
    if (inClass) for (const id of ids) at.cls.fields.push({ n: id, t, e: e ? { k: 'expr', e } : null, static: still });
    else if (top) for (const id of ids) at.mod.names.push({ name: id, q: id, start: lineOf(n), end: endOf(n), kind: 'value', owner: '', t, e, local: /\b(private|fileprivate)\b/.test(m) });
    else bind(name, src, at);
    name = null; t = null;
  };
  let waiting = false;
  for (const [f, c] of fields(n)) {
    if (f === 'name' && c.type === 'pattern') { if (waiting) done(null); name = c; waiting = true; }
    else if (c.type === 'type_annotation') t = type(kids(c).at(-1));
    else if (f === 'value') { done(c); waiting = false; }
    else if (f === 'computed_value' || c.type === 'computed_property') { done(null, c); waiting = false; }
    else if (c.type === 'protocol_property_requirements') { done(null); waiting = false; }
    else if (c.type === 'willset_didset_block') { for (const x of kids(c)) { const own = inner(at); give('oldValue', own); give('newValue', own); for (const s of kids(x).filter((y) => y.type === 'statements')) for (const y of kids(s)) statement(y, own); } }
  }
  if (waiting) done(null);
}
const names = (p) => (p.type === 'simple_identifier' ? [p.text] : kids(p).filter((x) => /pattern$|^simple_identifier$/.test(x.type) && x.type !== 'value_binding_pattern' && x.type !== 'wildcard_pattern').flatMap(names));

/** What a pattern names. `.one(let u)` takes what the case holds, `let (a, b)` the parts of a tuple. */
function bind(p, v, at, held = null) {
  if (!p) return;
  if (p.type === 'simple_identifier') { if (p.text !== '_') at.fn.binds.push({ to: give(p.text, at), v }); return; }
  const l = fields(p).filter(([, x]) => (typeof x.isNamed === 'function' ? x.isNamed() : x.isNamed)), hasCase = p.children.find((x, i) => x.type === '.' && p.children[i + 1]?.type === 'simple_identifier');
  const bound = l.find(([f]) => f === 'bound_identifier');
  if (hasCase) {
    const name = p.children[p.children.indexOf(hasCase) + 1]?.text || p.children.find((x, i) => p.children[i - 1]?.type === '.')?.text;
    let i = 0;
    for (const [, x] of l) if (x.type === 'pattern') { bind(x, { k: 'expr', e: { k: 'case', v, n: name, i } }, at); i++; } else if (x.type === 'wildcard_pattern') i++;
    return;
  }
  if (bound) { bind(bound[1], v, at); return; }
  const parts = l.filter(([, x]) => x.type === 'pattern' || x.type === 'wildcard_pattern');
  if (parts.length > 1) parts.forEach(([, x], i) => x.type === 'pattern' && bind(x, { k: 'item', i, of: v }, at)); else if (parts[0]?.[1].type === 'pattern') bind(parts[0][1], v, at, held); else { const id = l.find(([, x]) => x.type === 'simple_identifier'); if (id) bind(id[1], v, at); }
}

/** The conditions of an if, guard or while: `let x = f(), x.ok, case .one(let u) = e`. */
function conditions(n, at) {
  const l = fields(n).filter(([f, x]) => f === 'condition' || f === 'bound_identifier' || x.type === '=' || x.type === ',');
  for (let i = 0; i < l.length; i++) {
    const [, x] = l[i];
    if (x.type === 'value_binding_pattern' && l[i + 1]) {
      const id = l[i + 1][1]; let e = null, step = 1;
      if (l[i + 2]?.[1].type === '=') { e = expr(l[i + 3]?.[1], at); step = 3; } else if (l[i + 2] && l[i + 2][1].type !== ',' && !/^value_binding/.test(l[i + 2][1].type) && n.text.slice(id.endIndex - n.startIndex).trimStart()[0] !== ',') { e = expr(l[i + 2][1], at); step = 2; }
      if (!e) e = expr(id, at);
      if (id.type === 'simple_identifier') at.fn.binds.push({ to: give(id.text, at), v: { k: 'expr', e } }); else bind(id, { k: 'expr', e }, at);
      i += step;
    } else if (x.type === 'pattern' || (x.type === 'simple_identifier' && x.previousSibling?.type === '.')) {   // case .one(let u) = e
      const pats = [], name = x.type === 'pattern' ? null : x.text; let j = i + (name ? 1 : 0);
      while (l[j]?.[1].type === 'pattern') pats.push(l[j++][1]);
      if (l[j]?.[1].type === '=') j++;
      const e = l[j] ? expr(l[j][1], at) : null, v = { k: 'expr', e };
      pats.forEach((p, k) => bind(p, name ? { k: 'expr', e: { k: 'case', v, n: name, i: k } } : v, at));
      i = j;
    } else if (x.type !== '=' && x.type !== ',') expr(x, at);
  }
}

function statement(n, at) {
  switch (n.type) {
    case 'statements': { let e = null; for (const c of kids(n)) e = statement(c, at); return e; }
    case 'property_declaration': property(n, at); return null;
    case 'function_declaration': case 'class_declaration': case 'typealias_declaration': case 'protocol_declaration': visit(n, at); return null;
    case 'control_transfer_statement': { const r = field(n, 'result'); if (!r) { for (const c of kids(n)) expr(c, at); return null; } const e = stands(expr(r, at), { ret: at.fn }); if (e && /^return\b/.test(n.text)) at.fn.returns?.push(e); return null; }
    case 'if_statement': case 'while_statement': {
      const own = inner(at); conditions(n, own);
      const out = []; let other = false;
      for (const [f, c] of fields(n)) { if (c.type === 'else') other = true; if (f === 'condition') continue; if (c.type === 'statements') { const e = statement(c, inner(other ? at : own)); if (e && kids(c).length === 1) out.push(e); } else if (c.type === 'if_statement') { const e = statement(c, at); if (e) out.push(e); } }
      return out.length ? { k: 'any', e: out } : null;
    }
    case 'guard_statement': { const own = inner(at); for (const c of kids(n)) if (c.type === 'statements') statement(c, own); conditions(n, at); return null; }
    case 'for_statement': {
      const own = inner(at), e = expr(field(n, 'collection'), at); bind(field(n, 'item'), { k: 'elem', e }, own);
      for (const c of kids(n)) if (c.type === 'where_clause') kids(c).slice(1).forEach((x) => expr(x, own)); else if (c.type === 'statements') statement(c, own);
      return null;
    }
    case 'switch_statement': {
      const e = expr(field(n, 'expr'), at), out = [];
      for (const c of kids(n)) if (c.type === 'switch_entry') { const own = inner(at); for (const x of kids(c)) if (x.type === 'switch_pattern') kids(x).forEach((p) => bind(p, { k: 'expr', e }, own)); else if (x.type === 'where_clause') kids(x).slice(1).forEach((y) => expr(y, own)); else if (x.type === 'statements') { const r = statement(x, own); if (r && kids(x).length === 1) out.push(r); } else if (!/keyword$/.test(x.type)) expr(x, own); }
      return out.length ? { k: 'any', e: out } : null;
    }
    case 'do_statement': case 'catch_block': case 'repeat_while_statement': { const own = inner(at); if (n.type === 'catch_block') { give('error', own); const p = field(n, 'error'); if (p) bind(p, { k: 'none' }, own); } for (const c of kids(n)) if (c.type === 'statements' || c.type === 'catch_block') statement(c, own); else if (!/keyword$|^pattern$/.test(c.type)) expr(c, own); return null; }
    case 'directive': case 'ERROR': for (const c of kids(n)) statement(c, at); return null;
    default: return expr(n, at);
  }
}

/** `.name` and `.name(1)` get their type from where they stand: an argument, a declaration, a result. */
const dotted = (x) => { let y = x; while (y?.k === 'call' || (y?.k === 'attr' && y.o)) y = y.k === 'call' ? y.f : y.o; return y?.k === 'attr' && !y.o ? y : null; };
const stands = (x, ctx) => { const y = dotted(x); if (y && !y.ctx) y.ctx = ctx; return x; };

const any = (l) => { const e = l.filter(Boolean); return e.length > 1 ? { k: 'any', e } : e[0] || null; };

function expr(n, at) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at));
  switch (n.type === 'simple_identifier' && n.text === 'Self' ? 'Self' : n.type) {
    case 'simple_identifier': { const id = named(n.text, at); if (/^\$\d$/.test(n.text) && id === n.text) { for (let x = at; x; x = x.out) if (x.fn.is?.lambda && !x.fn.named2) { const f = x.fn, i = +n.text[1]; if (f.explicit) break; while (f.params.length <= i) { const k = f.params.length; f.params.push({ n: give(`$${k}`, x) }); } break; } } const e = { k: 'name', n: named(n.text, at), line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'self_expression': return { k: 'this' };
    case 'Self': return { k: 'own' };
    case 'super_expression': return { k: 'super' };
    case 'navigation_expression': { const t = field(n, 'target'), s = field(field(n, 'suffix'), 'suffix'), o = t && isType(t) ? { k: 'typed', t: type(t) } : expr(t, at); if (s?.type === 'integer_literal') return { k: 'sub', o, i: +s.text }; if (!s) return null; const e = { k: 'attr', o, n: s.text, line: lineOf(s) }; at.fn.refs.push(e); return e; }
    case 'call_expression': {
      const l = kids(n), fn = l[0], suffix = l.find((x) => x.type === 'call_suffix'), a = [], labels = [], given = suffix ? kids(suffix) : [];
      // `[User]()` makes an empty list; `list[0]` reads as a call with square brackets
      if (/^(array|dictionary)_literal$/.test(fn.type)) { const t = kids(fn).map((x) => (x.type === 'simple_identifier' ? { k: 't', n: x.text, l: lineOf(x) } : null)); return { k: 'typed2', t: fn.type === 'array_literal' ? { k: 'seq', t: t[0] } : { k: 'map', t: t.at(-1) } }; }
      const square = given[0]?.type === 'value_arguments' && given[0].text[0] === '[', f = expr(fn, at), e = { k: 'call', f, a, line: lineOf(n) };
      if (f?.n && !square) { f.call = true; f.args = a; f.labels = labels; }
      for (const s of given) {
        if (s.type === 'value_arguments') for (const v of kids(s)) { const name = field(v, 'name'); labels.push(name ? name.text.replace(/:$/, '') : ''); a.push(expr(field(v, 'value') || kids(v).at(-1), at)); }
        else if (s.type === 'lambda_literal') { labels.push(null); a.push(expr(s, at)); } else if (s.type === 'simple_identifier') labels.trail = s.text;
      }
      if (square) return { k: 'sub', o: f, i: null };
      a.forEach((x, i) => { if (x?.k === 'fn') x.fn.arg = { call: e, i }; else stands(x, { call: e, i, label: labels[i] }); });
      return e;
    }
    case 'constructor_expression': { const t = type(field(n, 'constructed_type') || kids(n)[0]), a = [], labels = []; for (const s of kids(kids(n).find((x) => x.type === 'constructor_suffix') || { namedChildren: [] })) if (s.type === 'value_arguments') for (const v of kids(s)) { labels.push(field(v, 'name')?.text.replace(/:$/, '') || ''); a.push(expr(field(v, 'value') || kids(v).at(-1), at)); } else a.push(expr(s, at)); if (t?.k === 't') { const e = { k: 'name', n: t.n, line: t.l, call: true, args: a, labels }; at.fn.refs.push(e); return { k: 'made', t }; } return { k: 'typed2', t }; }
    case 'lambda_literal': {
      const f = { ...blank('', `${at.q}<closure>`, n), params: [], ret: null, returns: [], yields: [], is: { lambda: true } }, own = { ...inner(at), fn: f, scope: f };
      at.fn.lambdas.push(f);
      const t = field(n, 'type');
      if (t) { f.explicit = true; for (const p of t.descendantsOfType('lambda_parameter')) { const l = kids(p), ids = l.filter((x) => x.type === 'simple_identifier'); f.params.push({ n: give(ids.at(-1)?.text || '_', own), t: type(l.find(isType)) }); } f.ret = type(kids(t).filter(isType).at(-1)); }
      body(n, own);
      return { k: 'fn', fn: f };
    }
    case 'prefix_expression': { const t = field(n, 'target') || kids(n).at(-1); if (n.children[0]?.type === '.' && t?.type === 'simple_identifier') { const e = { k: 'attr', o: null, n: t.text, line: lineOf(t) }; at.fn.refs.push(e); return e; } return expr(t, at); }
    case 'postfix_expression': return expr(field(n, 'target') || kids(n)[0], at);
    case 'try_expression': case 'await_expression': return expr(field(n, 'expr') || kids(n).at(-1), at);
    case 'as_expression': { const e = expr(field(n, 'expr') || kids(n)[0], at), t = type(kids(n).filter(isType).at(-1)); return t ? { k: 'cast', t, e } : e; }
    case 'check_expression': expr(kids(n)[0], at); return { k: 'lit', t: 'bool' };
    case 'ternary_expression': expr(field(n, 'condition'), at); return any([expr(field(n, 'if_true'), at), expr(field(n, 'if_false'), at)]);
    case 'nil_coalescing_expression': return any(many(kids(n)));
    case 'assignment': { const t = field(n, 'target'), e = expr(field(n, 'result'), at), l = kids(t)[0]; if (l?.type === 'simple_identifier' && named(l.text, at) !== l.text) at.fn.binds.push({ to: named(l.text, at), v: { k: 'expr', e, set: true } }); else if (l) expr(l, at); return null; }
    case 'array_literal': return { k: 'seq', e: many(kids(n)).filter(Boolean) };
    case 'dictionary_literal': { const l = kids(n); return { k: 'map', e: many(l).filter((x, i) => i % 2 && x) }; }
    case 'tuple_expression': { const l = kids(n).filter((x) => x.type !== 'simple_identifier' || field(n, 'name')?.startIndex !== x.startIndex), e = many(l.length ? l : kids(n)); return e.length === 1 ? e[0] : { k: 'tup', e: e.map((x) => x || { k: 'none' }) }; }
    case 'line_string_literal': case 'multi_line_string_literal': return text('String', kids(n).map((x) => (/interpol/.test(x.type) ? many(kids(x)).at(-1) || null : x.text)));
    case 'integer_literal': case 'real_literal': case 'boolean_literal': case 'hex_literal': case 'bin_literal': case 'oct_literal': return { k: 'lit', t: n.type };
    case 'selector_expression': case 'key_path_expression': case 'line_str_text': case 'multi_line_str_text': case 'wildcard_pattern': case 'directive': return null;
    case 'if_statement': case 'switch_statement': case 'statements': case 'do_statement': case 'for_statement': case 'guard_statement': case 'while_statement': case 'control_transfer_statement': case 'property_declaration': return statement(n, at);
    case 'comparison_expression': case 'equality_expression': { const [x, y] = many(kids(n)); stands(y, { like: x }); return { k: 'lit', t: 'bool' }; }
    case 'conjunction_expression': case 'disjunction_expression': many(kids(n)); return { k: 'lit', t: 'bool' };
    case 'additive_expression': case 'multiplicative_expression': case 'infix_expression': { const [l, r] = many(kids(n)); return (n.children[1]?.type === '+' && joined(l, r)) || l; }
    default: if (isType(n)) return { k: 'typed', t: type(n) }; many(kids(n)); return null;
  }
}

// ---- what Swift means by these facts

const none = () => new Set();
const KEEP = new Set(['filter', 'sorted', 'reversed', 'dropFirst', 'dropLast', 'prefix', 'suffix', 'drop', 'shuffled', 'lazy', 'joined', 'union', 'intersection', 'subtracting', 'symmetricDifference', 'removingDuplicates', 'uniqued', 'dropLast']);
const ONE = new Set(['first', 'last', 'min', 'max', 'randomElement', 'popLast', 'popFirst', 'removeFirst', 'removeLast', 'remove', 'next']);
/** The part of a project a file is built into: Sources/App/..., Tests/AppTests/... */
const part = (p) => /^(.*?(?:^|\/)(?:Sources|Tests|Source|Plugins)\/[^/]+)\//.exec(p)?.[1] || p.split('/').slice(0, -1)[0] || '';

export const policy = {
  ctor: 'init', implicitThis: true, declares: true, overloads: true, shadow: true, filesApart: true, oneOf: true, entries: true, callable: 'callAsFunction', index: ['subscript'], iterate: [['makeIterator', 'next']],
  module: () => [],

  open(r, mods) {
    r.sw = { items: new Map(), outside: new Map() };
    const put = (name, kind, x, m) => { if (!r.sw.items.has(name)) r.sw.items.set(name, []); r.sw.items.get(name).push({ kind, x, m }); };
    const types = (c, up, m) => { if (c.kind !== 'extension') put([up, c.name].filter(Boolean).join('.'), 'type', c, m); const here = c.kind === 'extension' ? c.q : [up, c.name].filter(Boolean).join('.'); for (const k of c.classes) types(k, here, m); };
    for (const m of mods) { for (const c of m.classes) types(c, '', m); for (const f of m.fns) put(f.name, 'fn', f, m); for (const x of m.names) put([x.owner, x.name].filter(Boolean).join('.'), 'name', x, m); }
    const lent = new Set();   // protocols of the project that outside types are made to follow
    for (const m of mods) for (const { c, names } of m.extends) {
      const to = policy.find(r, names.join('.'), m).find((x) => x.kind === 'type')?.x || policy.values(r, policy.find(r, names.join('.'), m), null).values().next().value?.c;
      if (!to || to === c) { c.outside = names.join('.'); for (const f of [...c.fns, ...c.bases.flatMap((b) => policy.find(r, b.n, m)).filter((x) => x.kind === 'type').flatMap((x) => { lent.add(x.x); return []; })]) { if (!r.sw.outside.has(f.name)) r.sw.outside.set(f.name, []); r.sw.outside.get(f.name).push(f); } continue; }
      for (const f of c.fns) { to.fns.push(f); r.owners.get(f).cls = to; }
      for (const k of c.classes) { to.classes.push(k); r.owners.get(k).cls = to; }
      to.fields.push(...c.fields);
      for (const b of c.bases) to.bases.push({ ...b, l: 0 });
      c.fns = []; c.classes = []; c.same = to; c.name = '';
    }
    for (const c of lent) for (const f of c.fns) { if (!r.sw.outside.has(f.name)) r.sw.outside.set(f.name, []); if (!r.sw.outside.get(f.name).includes(f)) r.sw.outside.get(f.name).push(f); }
  },

  /** What a full name stands for: in the same part of the project first, then anywhere it is not private. */
  find(r, full, m) {
    const all = (r.sw.items.get(full) || []).filter((i) => i.m === m || !(i.x.is?.local || i.x.local)), own = all.filter((i) => part(i.m.path) === part(m.path));
    return own.length ? own : all;
  },
  values(r, l, args) {
    const out = none();
    for (const i of l) {
      if (i.kind === 'type') out.add(r.klass(i.x, args)); else if (i.kind === 'fn') out.add(r.func(i.x, null));
      else { const env = r.env(i.m); for (const v of r.guarded(i.x, env, () => new Set(i.x.t ? r.type(i.x.t, env) : i.x.e ? r.expr(i.x.e, env) : []))) out.add(i.x.alias && v.k === 'inst' ? r.klass(v.c, v.args || args) : v); }
    }
    return out;
  },
  /** Inside a type its own nested types come first, then those of the types around it. */
  items(r, s, env) {
    const up = env.self ? env.self.c.q.split('.') : [];
    for (let i = up.length; i >= 0; i--) { const l = policy.find(r, [...up.slice(0, i), ...s].join('.'), env.mod); if (l.length) return l; }
    return [];
  },
  title: (r, s, _, m) => policy.find(r, s.join('.'), m).find((x) => x.kind === 'name')?.x || null,
  inside: () => '',
  global: (r, n, env) => policy.values(r, policy.items(r, [n], env), null),
  type(r, t, env) {
    const a = t.a?.length ? t.a.map((x) => (x ? r.type(x, env) : none())) : null, out = none();
    for (const v of policy.values(r, policy.items(r, t.n.split('.'), env), a)) if (v.k === 'class') out.add(r.inst(v.c, v.args || a)); else if (v.k !== 'fn') out.add(v);
    return out;
  },

  /** The labels a call writes must be those of the function, with what has a default left out. */
  fits(e, f) {
    if (!e.labels) return true;
    const want = f.params, given = e.labels; let i = 0;
    for (const p of want) {
      const g = given[i];
      if (i < given.length && (g === null ? i >= given.length - 1 || !p.d : g === p.label)) { i++; if (p.rest) while (given[i] === '' && i < given.length) i++; } else if (!p.d && !p.rest) return false;
    }
    return i === given.length;
  },

  value(r, e, env) {
    switch (e.k) {
      case 'typed': { const out = none(); for (const v of r.type(e.t, env)) out.add(v.k === 'inst' ? r.klass(v.c, v.args) : v); return out; }
      case 'typed2': case 'made': return r.type(e.t, env);
      case 'own': return env.self ? new Set([r.klass(env.self.c, env.self.args)]) : none();
      case 'case': { const out = none(); for (const v of r.source(e.v, env)) { if (v.k === 'inst') { const t = v.c.cases?.[e.n]?.[e.i]?.[1]; if (t) for (const x of r.type(t, r.classEnv(v.c, v))) out.add(x); } else if (v.k === 'of') for (const x of v.s) out.add(x); } if (!out.size && e.n === 'some') for (const v of r.source(e.v, env)) out.add(v); return out; }
      default: return none();
    }
  },
  path(r, e, env) {
    const out = none();
    if (!e.o) {
      const c = e.ctx, want = none(); if (!c) return out;
      if (c.t) for (const v of r.type(c.t, env)) want.add(v); else if (c.ret?.ret) for (const v of r.type(c.ret.ret, r.env(c.ret, env.self))) want.add(v); else if (c.like) for (const v of r.expr(c.like, env)) want.add(v);
      else if (c.call) for (const v of r.expr(c.call.f, env)) {
        const fns = v.k === 'fn' ? [v] : v.k === 'class' ? [...r.member(r.inst(v.c, v.args), 'init')].filter((x) => x.k === 'fn') : [], ok = fns.filter((x) => policy.fits(c.call.f, x.f));
        for (const x of ok.length ? ok : fns) { const p = c.label ? x.f.params.find((y) => y.label === c.label) : x.f.params[c.i]; if (p?.t) for (const y of r.type(p.t, r.env(x.f, x.self))) want.add(y); }
        if (v.k === 'inst' && v.c.cases) { const t = v.c.cases[c.call.f.n]?.[c.i]?.[1]; if (t) for (const y of r.type(t, r.classEnv(v.c, v))) want.add(y); }
      }
      for (const v of want) for (const x of r.member(v.k === 'inst' ? r.klass(v.c, v.args) : v, e.n)) out.add(x);
      return out;
    }
    for (const v of e.o ? r.expr(e.o, env) : []) {
      if (v.k === 'of') { if (ONE.has(e.n)) for (const x of v.s) out.add(x); else if (e.n === 'values' && v.kind === 'map') out.add(r.of('seq', v.s)); else if (KEEP.has(e.n)) out.add(v); } else if (v.k === 'tup') { const i = { key: 0, value: 1, offset: 0, element: 1 }[e.n]; for (const x of v.l[i] || []) out.add(x); }
    }
    if (!out.size) for (const f of policy.extension(r, e, env)) { const v = r.func(f, null); if (f.is.prop) for (const x of r.call(v)) out.add(x); else out.add(v); }
    return out;
  },
  callback(r, v, name, i) {
    if (v.k !== 'of') return v.k === 'inst' && /^(map|flatMap|then|sink)$/.test(name) ? null : null;
    if (name === 'reduce') return i === 1 ? v.s : null;
    if (v.kind === 'map') return /^(mapValues|compactMapValues)$/.test(name) ? v.s : i === 0 ? new Set([r.tup([none(), v.s])]) : null;
    return i === 0 || /^(sorted|sort|min|max)$/.test(name) ? v.s : null;
  },
  /** A method an extension gives to a type from outside the project: `"text".trimmed()`. */
  extension(r, e, env) {
    const l = e.k === 'attr' && e.o ? r.sw.outside.get(e.n) : null;
    if (!l || [...r.expr(e.o, env)].some((v) => v.k === 'inst' && r.has(v, e.n))) return [];
    // only when no type of the project has the name as well
    r.sw.count ||= [...r.owners].reduce((m, [x, o]) => (o.kind === 'fn' && x.name ? m.set(x.name, (m.get(x.name) || 0) + 1) : m), new Map());
    const fit = l.filter((f) => policy.fits(e, f));
    return r.sw.count.get(e.n) === l.length ? (fit.length ? fit : l).slice(0, 1) : [];
  },

  call(r, e, env) {
    const f = e.f, a = e.a;
    if (f?.k === 'name' || f?.k === 'attr') { const v = r.expr(f, env); if ([...v].some((x) => x.k === 'inst' && x.c.cases && f.n in x.c.cases)) return new Set(v); }
    if (f?.k === 'name' && f.n === 'zip') return new Set([r.of('seq', new Set([r.tup(a.map((x) => r.elem(r.expr(x, env))))]))]);
    if (f?.k === 'name' && /^(Array|Set|withExtendedLifetime|try|await)$/.test(f.n) && a[0]) return new Set(r.expr(a[0], env));
    if (f?.k !== 'attr') return null;
    const out = none(), back = () => { const s = none(); for (const x of a) if (x?.k === 'fn' || x?.k === 'attr' || x?.k === 'name') for (const v of r.expr(x, env)) if (v.k === 'fn' || v.k === 'ret') for (const y of r.call(v)) s.add(y); else if (v.k === 'class') s.add(r.inst(v.c)); return s; }; let hit = false;
    for (const v of f.o ? r.expr(f.o, env) : []) {
      if (v.k !== 'of') continue;
      hit = true;
      if (/^(map|compactMap)$/.test(f.n)) out.add(r.of('seq', back())); else if (f.n === 'flatMap') out.add(r.of('seq', r.elem(back()).size ? r.elem(back()) : back()));
      else if (/^(mapValues|compactMapValues)$/.test(f.n)) out.add(r.of('map', back())); else if (f.n === 'enumerated') out.add(r.of('seq', new Set([r.tup([none(), v.s])])));
      else if (f.n === 'reduce') { if (a[0]) for (const x of r.expr(a[0], env)) out.add(x); } else if (ONE.has(f.n)) for (const x of v.s) out.add(x); else if (KEEP.has(f.n)) out.add(v.kind === 'map' && f.n !== 'filter' ? r.of('seq', new Set([r.tup([none(), v.s])])) : v);
    }
    return hit ? out : null;
  },
};
