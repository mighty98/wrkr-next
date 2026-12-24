// Rust files to facts, and what Rust needs from the resolver.
//
// A crate is a tree of modules, one per file or written in place; names come in through `use`. Methods are written in
// `impl` blocks, which may sit in any file of the crate, and a trait is met by an `impl` that says so.
import { expand, rulesOf } from './macros.mjs';
import { endOf, field, grammar, joined, kids, lineOf, text } from './parse.mjs';

export const extensions = ['.rs'];

let parse = null;
export async function read(path, text) { parse = await grammar('rust'); return parse(text, (root) => moduleOf(root, path)); }

const THROUGH = new Set(['Box', 'Rc', 'Arc', 'Cow', 'Pin', 'Ref', 'RefMut', 'MutexGuard', 'RwLockReadGuard', 'RwLockWriteGuard', 'Cell', 'ManuallyDrop', 'Reverse', 'Wrapping']);
const WAIT = new Set(['Option', 'Result', 'RefCell', 'Mutex', 'RwLock', 'Lazy', 'LazyLock', 'OnceCell', 'OnceLock', 'Weak', 'Poll', 'JoinHandle', 'LazyCell', 'ArcSwap', 'Receiver', 'Sender', 'LockResult']);
const SEQ = new Set(['Vec', 'VecDeque', 'HashSet', 'BTreeSet', 'BinaryHeap', 'LinkedList', 'SmallVec', 'IndexSet', 'FxHashSet', 'Iterator', 'IntoIterator', 'DoubleEndedIterator', 'ExactSizeIterator', 'Stream', 'Iter', 'IntoIter', 'ArrayVec', 'AHashSet', 'DashSet', 'ThinVec']);
const MAP = new Set(['HashMap', 'BTreeMap', 'IndexMap', 'FxHashMap', 'AHashMap', 'DashMap']);

const segs = (n) => (!n ? [] : /^scoped_/.test(n.type) ? [...segs(field(n, 'path')), field(n, 'name').text] : n.type === 'generic_type' || n.type === 'generic_type_with_turbofish' ? segs(field(n, 'type')) : n.type === 'bracketed_type' ? segs(kids(n)[0]) : n.type === 'qualified_type' ? segs(field(n, 'type')) : [n.text]);
function type(n) {
  if (!n) return null;
  switch (n.type) {
    case 'type_identifier': case 'identifier': return n.text === 'Self' ? { k: 'self' } : { k: 't', n: n.text, l: lineOf(n) };
    case 'scoped_type_identifier': case 'scoped_identifier': { const s = segs(n); return s[0] === 'Self' ? null : { k: 't', n: s.join('.'), l: lineOf(n) }; }
    case 'generic_type': case 'generic_type_with_turbofish': {
      const s = segs(field(n, 'type')), last = s.at(-1), list = kids(field(n, 'type_arguments')), a = list.filter((x) => x.type !== 'lifetime' && x.type !== 'type_binding').map(type), item = list.find((x) => x.type === 'type_binding');
      if (THROUGH.has(last)) return a.at(-1);   // a map's guard names its key first
      if (/^(Deref|DerefMut|AsRef|AsMut|Borrow|BorrowMut|Into)$/.test(last)) return item ? type(field(item, 'type')) : a[0];
      const own = { k: 't', n: s.join('.'), a, l: lineOf(n) }, inner = item ? type(field(item, 'type')) : a[0];
      const known = SEQ.has(last) ? { k: 'seq', t: inner } : MAP.has(last) ? { k: 'map', t: a[1] } : WAIT.has(last) || last === 'Result' ? { k: 'wait', t: a[0] } : last === 'Future' ? inner : null;
      return known ? (known.k === 't' || known === inner ? known : { ...known, as: own }) : own;
    }
    case 'reference_type': case 'pointer_type': return type(field(n, 'type') || kids(n).at(-1));
    case 'array_type': case 'slice_type': return { k: 'seq', t: type(field(n, 'element') || kids(n)[0]) };
    case 'tuple_type': return { k: 'tup', t: kids(n).map(type) };
    case 'dynamic_type': case 'abstract_type': return type(field(n, 'trait') || kids(n)[0]);
    case 'function_type': return { k: 'fn', p: kids(field(n, 'parameters')).map((x) => type(field(x, 'type') || x)), r: type(field(n, 'return_type')) };
    case 'bounded_type': case 'higher_ranked_trait_bound': return type(kids(n).find((x) => x.type !== 'lifetime' && x.type !== 'type_parameters'));
    case 'trait_bounds': { const t = kids(n).filter((x) => x.type !== 'lifetime').map(type).filter(Boolean); return t.length > 1 ? { k: 'or', t } : t[0] || null; }
    default: return null;
  }
}

const blank = (name, q, n) => ({ name, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });

function moduleOf(root, path) {
  const mod = { path, lang: 'rust', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], uses: [], impls: [], names: [], inner: [], files: [] };
  count = 0; written = new Map(); deep = 0;
  walk(root, { mod, fn: mod, scope: mod, cls: null, q: '', in: '', vars: new Map(), out: null });
  return mod;
}

/** A trait's name; `Deref` is a word of its own here, not what it points to. */
const traitOf = (n) => { if (!n) return null; const s = segs(n); return /^(Deref|DerefMut|AsRef|AsMut|Borrow|BorrowMut|Into)$/.test(s.at(-1)) ? { k: 't', n: s.join('.'), l: lineOf(n) } : type(n); };

function generics(n, x) {
  x.tps = []; x.bounds = [];
  for (const p of kids(field(n, 'type_parameters') || { namedChildren: [] })) {
    if (p.type === 'lifetime' || p.type === 'const_parameter') continue;
    const id = p.type === 'constrained_type_parameter' ? field(p, 'left') : p.type === 'optional_type_parameter' ? field(p, 'name') : p.type === 'type_parameter' ? field(p, 'name') || kids(p)[0] : p;
    if (!id || id.type === 'lifetime') continue;
    x.tps.push(id.type === 'constrained_type_parameter' ? field(id, 'left').text : id.text); x.bounds.push(type(field(p, 'bounds')));
  }
  const w = kids(n).find((y) => y.type === 'where_clause');
  for (const p of w ? kids(w) : []) { const i = x.tps.indexOf(field(p, 'left')?.text), b = type(field(p, 'bounds')); if (i >= 0 && b) x.bounds[i] = x.bounds[i] ? { k: 'or', t: [x.bounds[i], b] } : b; }
}

/** Written for a build without some feature: `#[cfg(not(feature = "x"))]`. */
function standIn(n) { for (let a = n.previousNamedSibling; a && /attribute|comment/.test(a.type); a = a.previousNamedSibling) if (/^#\[cfg\(not\(/.test(a.text)) return true; return false; }

/** A type the language has itself: it leads nowhere, but tells versions apart. */
function plain(n) { while (n?.type === 'reference_type') n = field(n, 'type') || kids(n).at(-1); return n?.type === 'primitive_type' ? { k: 't', n: n.text } : null; }

function func(n, at) {
  const name = field(n, 'name').text, f = { ...blank(name, at.q + name, n), params: [], ret: type(field(n, 'return_type')), returns: [], yields: [], is: {}, in: at.in };
  generics(n, f);
  const own = { ...at, fn: f, scope: f, q: `${f.q}.`, vars: new Map(), out: null };
  f.is.static = !!at.cls;
  if (standIn(n)) f.is.standIn = true;
  for (const p of kids(field(n, 'parameters'))) {
    if (p.type === 'self_parameter') { f.params.push({ n: 'self', self: true }); f.is.static = false; continue; }
    if (p.type === 'parameter' && field(p, 'pattern')?.type === 'self') { f.params.push({ n: 'self', self: true }); f.is.static = false; continue; }
    if (p.type !== 'parameter') continue;
    const id = field(p, 'pattern'), t = type(field(p, 'type')) || plain(field(p, 'type'));
    if (id.type === 'identifier' || id.type === 'mut_pattern') { const n = (id.type === 'mut_pattern' ? kids(id).at(-1) : id).text; f.params.push({ n: give(n, own), t }); }
    else { const hold = `<${f.params.length}>`; f.params.push({ n: hold, t }); bind(id, { k: 'expr', e: { k: 'name', n: hold } }, own); }
  }
  const b = field(n, 'body');
  if (!b) f.is.abstract = true; else { const v = expr(b, own); if (v) f.returns.push(v); }
  return f;
}

/** Names given in this stretch of code, seen only from here. */
const inner = (at) => ({ ...at, vars: new Map(), out: at });
let count = 0, written = new Map(), deep = 0;   // names given, and the macros this file defines
function give(name, at) { const id = `${name}@${++count}`; at.vars.set(name, id); return id; }
function named(name, at) { for (let x = at; x; x = x.out) { const id = x.vars?.get(name); if (id) return id; } return name; }

function walk(n, at) { let v = null; for (const c of kids(n)) v = visit(c, at); return v; }

function uses(n, at, pre = []) {
  // written in a function, it holds there and comes before the module's own names
  if (at.fn !== at.mod && /^(identifier|scoped_identifier|use_as_clause)$/.test(n.type)) { const s = [...pre, ...segs(n.type === 'use_as_clause' ? field(n, 'path') : n)], as = n.type === 'use_as_clause' ? field(n, 'alias').text : s.at(-1); if (s.at(-1) !== 'self') at.vars.set(as, { s }); }
  switch (n.type) {
    case 'use_list': for (const c of kids(n)) uses(c, at, pre); return;
    case 'scoped_use_list': { const p = field(n, 'path'); uses(field(n, 'list'), at, [...pre, ...segs(p)]); return; }
    case 'use_as_clause': at.mod.uses.push({ in: at.in, path: [...pre, ...segs(field(n, 'path'))], as: field(n, 'alias').text }); return;
    case 'use_wildcard': at.mod.uses.push({ in: at.in, path: [...pre, ...segs(kids(n)[0])], glob: true }); return;
    default: { const p = [...pre, ...segs(n)]; if (p.at(-1) === 'self') p.pop(); at.mod.uses.push({ in: at.in, path: p, as: p.at(-1) }); }
  }
}

function visit(n, at) {
  switch (n.type) {
    case 'use_declaration': uses(field(n, 'argument'), at); return null;
    case 'mod_item': { const b = field(n, 'body'), name = field(n, 'name').text; if (!b) { let path = null; for (let a = n.previousNamedSibling; a && /attribute|comment/.test(a.type); a = a.previousNamedSibling) path ||= /^#\[path\s*=\s*"([^"]+)"/.exec(a.text)?.[1]; at.mod.files.push({ name, in: at.in, path }); } else { const p = at.in ? `${at.in}::${name}` : name; at.mod.inner.push(p); walk(b, { ...at, in: p, q: '', fn: at.mod, scope: at.mod, cls: null, vars: new Map(), out: null }); } return null; }
    case 'function_item': case 'function_signature_item': at.scope.fns.push(func(n, at)); return null;
    case 'struct_item': case 'enum_item': case 'union_item': case 'trait_item': {
      const name = field(n, 'name').text, c = { ...blank(name, at.q + name, n), bases: [], fields: [], kind: n.type.replace('_item', ''), in: at.in, variants: {} };
      generics(n, c);
      at.scope.classes.push(c);
      const b = field(n, 'body');
      if (c.kind === 'trait') { c.kind = 'interface'; const up = type(field(n, 'bounds')); if (up) c.bases.push(...(up.k === 'or' ? up.t : [up])); const own = { ...at, fn: c, scope: c, cls: c, q: `${c.q}.` }; for (const m of b ? kids(b) : []) if (/^function_/.test(m.type)) c.fns.push(func(m, own)); }
      else if (c.kind === 'enum') { for (const v of b ? kids(b) : []) if (v.type === 'enum_variant') { const vb = field(v, 'body'); c.variants[field(v, 'name').text] = vb ? parts(vb) : []; } }
      else if (b) for (const [k, t] of parts(b)) c.fields.push({ n: k, t, e: null });
      return null;
    }
    case 'impl_item': {
      const t = type(field(n, 'type')), tr = traitOf(field(n, 'trait')), shell = { ...blank(`<impl ${lineOf(n)}>`, segs(field(n, 'type')).at(-1) || 'impl', n), bases: [], fields: [], kind: 'impl', in: at.in };
      generics(n, shell);
      const own = { ...at, fn: shell, scope: shell, cls: shell, q: `${shell.q}.` };
      if (tr?.k === 't' && tr.n.split('.').at(-1) === 'Deref') for (const m of kids(field(n, 'body') || { namedChildren: [] })) if (m.type === 'type_item' && field(m, 'name').text === 'Target') shell.deref = type(field(m, 'type'));
      for (const m of kids(field(n, 'body') || { namedChildren: [] })) if (/^function_/.test(m.type)) shell.fns.push(func(m, own)); else visit(m, { ...own, scope: shell });
      at.mod.classes.push(shell);
      if (/^(reference_type|generic_type)$/.test(field(n, 'type').type)) shell.through = t;
      at.mod.impls.push({ t, trait: tr, shell });
      return null;
    }
    case 'const_item': case 'static_item': { const id = field(n, 'name'), t = type(field(n, 'type')), v = field(n, 'value'), e = v && expr(v, at); if (id) { if (at.fn === at.mod) at.mod.names.push({ name: id.text, q: id.text, start: lineOf(n), end: endOf(n), kind: 'value', in: at.in, t, e }); else at.fn.binds?.push({ to: id.text, v: { k: 'join', of: [...(t ? [{ k: 'type', t }] : []), ...(e ? [{ k: 'fallback', e }] : [])] } }); } return null; }
    case 'type_item': if (at.fn === at.mod) at.mod.names.push({ name: field(n, 'name').text, q: field(n, 'name').text, start: lineOf(n), end: endOf(n), kind: 'type', in: at.in, t: type(field(n, 'type')), alias: true }); return null;
    case 'let_declaration': { const t = type(field(n, 'type')), v = field(n, 'value'), e = v && expr(v, at), alt = field(n, 'alternative'); bind(field(n, 'pattern'), t ? { k: 'join', of: [{ k: 'type', t }, ...(e ? [{ k: 'fallback', e }] : [])] } : { k: 'expr', e }, at); if (alt) expr(alt, at); return null; }
    case 'expression_statement': { const e = expr(kids(n)[0], at); return /;\s*$/.test(n.text) ? null : e; }
    case 'macro_definition': written.set(field(n, 'name').text, rulesOf(kids(n).filter((x) => x.type === 'macro_rule').map((x) => [field(x, 'left').text, field(x, 'right').text]))); return null;
    case 'attribute_item': case 'inner_attribute_item': case 'extern_crate_declaration': case 'foreign_mod_item': case 'empty_statement': case 'associated_type': return null;
    default: return expr(n, at);
  }
}
/** The fields of a struct or a variant: [[name or position, type]]. */
const parts = (b) => (b.type === 'ordered_field_declaration_list' ? kids(b).filter((x) => /type|identifier/.test(x.type) && x.type !== 'visibility_modifier' && x.type !== 'attribute_item').map((x, i) => [String(i), type(x)]) : kids(b).filter((x) => x.type === 'field_declaration').map((x) => [field(x, 'name').text, type(field(x, 'type'))]));

/** The places of a pattern in order; `_` is not a node with a name, but it holds a place. `..` ends the count. */
const places = (p) => { const l = []; for (const c of p.children) if (c.isNamed || c.text === '_') l.push(c); const i = l.findIndex((c) => c.type === 'remaining_field_pattern'); return (i < 0 ? l : l.slice(0, i)).filter((c) => !/comment/.test(c.type)); };

/** What a pattern names, from the value it is held against. */
function bind(p, v, at, had = new Map()) {
  if (!p) return;
  // `A(x) | B(x)` is one x
  const put = (name, w) => { if (!had.has(name)) had.set(name, give(name, at)); at.fn.binds.push({ to: had.get(name), v: w }); };
  switch (p.type) {
    case 'identifier': if (p.text !== '_' && !/^[A-Z]/.test(p.text)) put(p.text, v); return;
    case 'mut_pattern': case 'ref_pattern': case 'reference_pattern': case 'parameter': bind(kids(p).filter((x) => x.type !== 'mutable_specifier').at(-1), v, at, had); return;
    case 'match_pattern': bind(kids(p)[0], v, at, had); if (field(p, 'condition')) expr(field(p, 'condition'), at); return;
    case 'or_pattern': for (const c of kids(p)) bind(c, v, at, had); return;
    case 'captured_pattern': { const l = kids(p); bind(l[0], v, at, had); bind(l[1], v, at, had); return; }
    case 'tuple_pattern': case 'slice_pattern': places(p).forEach((c, i) => bind(c, { k: 'item', i, of: v }, at, had)); return;
    case 'tuple_struct_pattern': {
      const l = places(p), s = segs(l[0]);
      if (/^(Some|Ok|Ready)$/.test(s.at(-1)) && l[1]) { bind(l[1], { k: 'expr', e: { k: 'inside', v } }, at, had); return; }
      if (s.at(-1) === 'Err') { if (l[1]) bind(l[1], { k: 'none' }, at, had); return; }
      l.slice(1).forEach((c, i) => bind(c, { k: 'expr', e: { k: 'part', s, i: String(i), in: at.in, of: l.length === 2 ? v : null } }, at, had));
      return;
    }
    case 'struct_pattern': {
      const s = segs(field(p, 'type'));
      for (const c of kids(p)) if (c.type === 'field_pattern') { const n = field(c, 'name'), q = field(c, 'pattern'); const x = { k: 'expr', e: { k: 'part', s, i: n.text, in: at.in } }; if (q) bind(q, x, at, had); else put(n.text, x); }
      return;
    }
    default:
  }
}

function args(list, at) { return (list ? kids(list) : []).filter((x) => x.type !== 'attribute_item').map((x) => expr(x, at)); }

/** Objects written in a macro, `{ "a": x, b => y }`, as lists of the same length; blocks of code stay as they are. */
function listed(s) {
  const out = [...s], open = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') { for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === '\\') i++; const k = /^\s*:(?!:)/.exec(s.slice(i + 1, i + 40)); if (k && open.at(-1) !== false) out[i + k[0].length] = ','; }
    else if (c === '{') { const obj = /^\{\s*("(?:[^"\\]|\\.)*"\s*:|\(|\})/.test(s.slice(i, i + 200)); open.push(obj); if (obj) out[i] = '['; }
    else if (c === '}') { if (open.pop()) out[i] = ']'; }
    else if (c === '=' && s[i + 1] === '>' && !open.length) { out[i] = ','; out[i + 1] = ' '; }
  }
  return out.join('');
}

/** What is written between the brackets of a macro is read as arguments, when it reads as such. */
function macro(n, at) {
  const t = kids(n).find((x) => x.type === 'token_tree'), name = segs(field(n, 'macro')).at(-1);
  if (!t || /^(macro_rules|quote|quote_spanned|sql|html|include|include_str|concat|stringify|env|cfg|compile_error)$/.test(name)) return null;
  let s = t.text.slice(1, -1);
  // one of this file's own, used to write functions and types
  const shell = at.scope.kind === 'impl' && at.fn === at.scope;
  if (written.has(name) && deep < 6 && (at.fn === at.mod || shell)) {
    const text = expand(written.get(name), s, lineOf(t));
    if (text !== null) {
      const up = '\n'.repeat(lineOf(t) - 1);
      deep++;
      parse(shell ? `${up}impl A {${text}\n}` : up + text, (root) => { if (!shell) walk(root, at); else for (const m of kids(field(root.descendantsOfType('impl_item')[0], 'body') || { namedChildren: [] })) if (/^function_/.test(m.type)) at.scope.fns.push(func(m, at)); else visit(m, at); });
      deep--;
      return null;
    }
  }
  const from = lineOf(t) - 1, pad = '\n'.repeat(from);
  if (name === 'matches' || name === 'assert_matches') {   // a match with one arm
    let d = 0, i = 0;
    for (; i < s.length; i++) if (/[([{]/.test(s[i])) d++; else if (/[)\]}]/.test(s[i])) d--; else if (s[i] === ',' && !d) break;
    parse(`${pad}fn m(){match ${s.slice(0, i)} { ${s.slice(i + 1).replace(/,\s*$/, '')} => {} }}`, (root) => { const m = root.descendantsOfType('match_expression')[0]; if (m) expr(m, at); });
    return { k: 'lit', t: 'bool' };
  }
  // `"key": value` and `key => value` read as lists
  if (/^(json|bson|doc|hashmap|btreemap|indexmap|phf_map)$/.test(name)) s = listed(s);
  if (name === 'vec') s = s.replace(/;(?=[^;]*$)/, ',');
  const out = [];
  if (s.trim()) parse(`${'\n'.repeat(lineOf(t) - 1)}fn m(){m(${s}\n)}`, (root) => {
    const c = root.descendantsOfType('call_expression')[0], list = c && field(c, 'arguments');
    if (list) for (const x of kids(list)) if (x.type !== 'ERROR') { const e = expr(x, at); if (e) out.push(e); }
  });
  return name === 'vec' ? { k: 'seq', e: out } : /^(dbg|ready|try)$/.test(name) ? out[0] || null : /^(todo|unimplemented|unreachable|panic|bail)$/.test(name) ? null : { k: 'lit', t: name === 'format' ? 'String' : 'macro' };
}

const any = (l) => { const e = l.filter(Boolean); return e.length > 1 ? { k: 'any', e } : e[0] || null; };

function expr(n, at) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at));
  switch (n.type) {
    case 'identifier': { const v = named(n.text, at), e = v.s ? { k: 'path', s: v.s, n: v.s.at(-1), in: at.in, line: lineOf(n) } : { k: 'name', n: v, line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'self': return { k: 'this' };
    case 'scoped_identifier': case 'generic_type_with_turbofish': { const s = segs(n), last = n.type === 'scoped_identifier' ? field(n, 'name') : n, e = { k: 'path', s, n: s.at(-1), in: at.in, line: lineOf(last) }; if (s.length > 1 && s[0] !== 'Self') e.t = { k: 't', n: s.slice(0, -1).join('.'), l: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'generic_function': return expr(field(n, 'function'), at);
    case 'field_expression': { const p = field(n, 'field'), o = expr(field(n, 'value'), at); if (p.type === 'integer_literal') return { k: 'any', e: [{ k: 'sub', o, i: +p.text }, { k: 'attr', o, n: p.text }] }; const e = { k: 'attr', o, n: p.text, line: lineOf(p) }; at.fn.refs.push(e); return e; }
    case 'call_expression': {
      const fn = field(n, 'function');
      if (fn.type === 'identifier' && /^(Some|Ok|Err)$/.test(fn.text)) { const [v] = args(field(n, 'arguments'), at); return fn.text === 'Err' ? null : { k: 'some', e: v }; }
      const f = expr(fn, at), a = [], e = { k: 'call', f, a, line: lineOf(n) };
      if (f && f.n && f.k !== 'any') { f.call = true; f.args = a; }
      a.push(...args(field(n, 'arguments'), at));
      a.forEach((x, i) => { if (x?.k === 'fn') x.fn.arg = { call: e, i }; });
      return e;
    }
    case 'struct_expression': { const t = type(field(n, 'name')); for (const x of kids(field(n, 'body'))) if (x.type === 'field_initializer') expr(field(x, 'value') || kids(x).at(-1), at); else if (x.type === 'shorthand_field_initializer') expr(kids(x)[0], at); else { const b = kids(x)[0]; if (!b) continue; if (b.text === 'Default::default()') at.fn.refs.push({ k: 'path', s: [...segs(field(n, 'name')), 'default'], n: 'default', in: at.in, line: lineOf(b), call: true, args: [] }); else expr(b, at); } return { k: 'made', t, s: segs(field(n, 'name')), in: at.in }; }
    case 'closure_expression': {
      const f = { ...blank('', `${at.q}<closure>`, n), params: [], ret: type(field(n, 'return_type')), returns: [], yields: [], is: { lambda: true } }, own = { ...inner(at), fn: f, scope: f };
      at.fn.lambdas.push(f);
      for (const p of kids(field(n, 'parameters'))) { const id = p.type === 'parameter' ? field(p, 'pattern') : p, t = p.type === 'parameter' ? type(field(p, 'type')) : null; let x = id; while (x && /^(reference_pattern|mut_pattern|ref_pattern)$/.test(x.type)) x = kids(x).filter((y) => y.type !== 'mutable_specifier').at(-1); if (x?.type === 'identifier') f.params.push({ n: give(x.text, own), t }); else { const hold = `<${f.params.length}>`; f.params.push({ n: hold, t }); bind(x, { k: 'expr', e: { k: 'name', n: hold } }, own); } }
      const v = expr(field(n, 'body'), own); if (v) f.returns.push(v);
      return { k: 'fn', fn: f };
    }
    case 'block': case 'unsafe_block': case 'async_block': case 'const_block': case 'source_file': return walk(n.type === 'block' ? n : kids(n).at(-1), inner(at));
    case 'if_expression': { const own = inner(at); expr(field(n, 'condition'), own); const c = field(n, 'consequence'), a = field(n, 'alternative'); return any([expr(c, own), a && expr(a.type === 'else_clause' ? kids(a)[0] : a, at)]); }
    case 'let_condition': bind(field(n, 'pattern'), { k: 'expr', e: expr(field(n, 'value'), at) }, at); return null;
    case 'let_chain': many(kids(n)); return null;
    case 'while_expression': { const own = inner(at); expr(field(n, 'condition'), own); expr(field(n, 'body'), own); return null; }
    case 'loop_expression': return expr(field(n, 'body'), at);
    case 'for_expression': { const e = expr(field(n, 'value'), at), own = inner(at); bind(field(n, 'pattern'), { k: 'elem', e }, own); expr(field(n, 'body'), own); return null; }
    case 'match_expression': { const e = expr(field(n, 'value'), at); return any(kids(field(n, 'body')).filter((x) => x.type === 'match_arm').map((x) => { const own = inner(at); bind(field(x, 'pattern'), { k: 'expr', e }, own); return expr(field(x, 'value'), own); })); }
    case 'return_expression': { const e = kids(n)[0] && expr(kids(n)[0], at); if (e) at.fn.returns?.push(e); return null; }
    case 'break_expression': many(kids(n).filter((x) => x.type !== 'label')); return null;
    case 'try_expression': return { k: 'inside', v: { k: 'expr', e: expr(kids(n)[0], at) } };
    case 'unary_expression': { const e = expr(kids(n).at(-1), at); return n.text[0] === '*' && (e?.k === 'this' || e?.k === 'deref') ? { k: 'deref' } : e; }
    case 'await_expression': case 'reference_expression': case 'parenthesized_expression': return expr(field(n, 'value') || kids(n).at(-1), at);
    case 'assignment_expression': { const l = field(n, 'left'), e = expr(field(n, 'right'), at); if (l.type === 'identifier') at.fn.binds.push({ to: named(l.text, at), v: { k: 'expr', e, set: true } }); else expr(l, at); return null; }
    case 'binary_expression': case 'compound_assignment_expr': { const [l, r] = many([field(n, 'left'), field(n, 'right')]), op = field(n, 'operator')?.text || ''; return (op === '+' && joined(l, r)) || (/^(\+|-|\*|\/|%|\||&|\^)$/.test(op) ? l : { k: 'lit', t: 'bool' }); }
    case 'index_expression': { const l = kids(n), o = expr(l[0], at); expr(l[1], at); return { k: 'sub', o, i: l[1]?.type === 'range_expression' ? 'slice' : null }; }
    case 'tuple_expression': return { k: 'tup', e: many(kids(n)).map((x) => x || { k: 'none' }) };
    case 'array_expression': return { k: 'seq', e: many(kids(n)).filter(Boolean) };
    case 'type_cast_expression': { const e = expr(field(n, 'value'), at), t = field(n, 'type'); return t.type === 'primitive_type' ? { k: 'lit', t: t.text } : type(t) ? { k: 'cast', t: type(t), e } : e; }
    case 'macro_invocation': return macro(n, at);
    case 'string_literal': case 'raw_string_literal': return text(n.type, [n.text.replace(/^b?r?#*"|"#*$/g, '')]);
    case 'char_literal': case 'integer_literal': case 'float_literal': case 'boolean_literal': return { k: 'lit', t: n.type };
    case 'range_expression': many(kids(n)); return null;
    case 'token_tree': case 'attribute_item': case 'label': case 'lifetime': case 'unit_expression': case 'continue_expression': case 'line_comment': case 'block_comment': return null;
    case 'function_item': case 'struct_item': case 'enum_item': case 'impl_item': case 'trait_item': case 'use_declaration': case 'const_item': case 'static_item': case 'let_declaration': case 'expression_statement': case 'mod_item': case 'type_item': case 'macro_definition': return visit(n, at);
    default: many(kids(n)); return null;
  }
}

// ---- what Rust means by these facts

const none = () => new Set();
const SAME = new Set(['clone', 'cloned', 'copied', 'to_owned', 'as_ref', 'as_mut', 'borrow', 'borrow_mut', 'as_deref', 'as_deref_mut', 'into', 'deref', 'deref_mut', 'by_ref', 'into_inner', 'to_vec', 'as_slice', 'as_mut_slice', 'into_boxed_slice', 'unwrap_or_clone', 'pin', 'await', 'boxed', 'leak', 'downgrade', 'upgrade', 'make_mut', 'get_mut', 'as_ptr', 'as_pin_mut', 'then', 'fuse']);
const OUT = new Set(['unwrap', 'expect', 'unwrap_or', 'unwrap_or_default', 'unwrap_or_else', 'unwrap_unchecked', 'lock', 'read', 'write', 'borrow', 'borrow_mut', 'try_lock', 'get_or_init', 'get_or_insert_with', 'get_or_insert', 'or_insert', 'or_insert_with', 'or_default', 'load', 'load_full', 'force', 'into_inner', 'insert', 'recv', 'try_recv']);
const HELD = new Set(['ok', 'err', 'ok_or', 'ok_or_else', 'or', 'or_else', 'filter', 'take', 'replace', 'map_err', 'context', 'with_context', 'as_ref', 'as_mut', 'as_deref', 'as_deref_mut', 'cloned', 'copied', 'clone', 'inspect', 'inspect_err', 'xor', 'transpose', 'get', 'get_mut', 'upgrade', 'try_lock', 'lock', 'read', 'write', 'join', 'await']);
const SOME = new Set(['next', 'first', 'last', 'get', 'get_mut', 'pop', 'pop_front', 'pop_back', 'peek', 'front', 'back', 'min', 'max', 'min_by_key', 'max_by_key', 'min_by', 'max_by', 'find', 'nth', 'next_back', 'reduce', 'remove', 'iter_next', 'first_mut', 'last_mut', 'peek_mut', 'recv', 'next_if', 'insert', 'swap_remove', 'choose']);
const KEEP = new Set(['iter', 'iter_mut', 'into_iter', 'filter', 'rev', 'skip', 'take', 'take_while', 'skip_while', 'step_by', 'chain', 'peekable', 'cloned', 'copied', 'collect', 'inspect', 'fuse', 'by_ref', 'cycle', 'values', 'values_mut', 'into_values', 'drain', 'to_vec', 'clone', 'as_slice', 'sorted', 'sorted_by', 'sorted_by_key', 'dedup', 'unique', 'par_iter', 'into_par_iter', 'par_iter_mut', 'as_ref', 'as_mut', 'to_owned', 'split_off', 'retain', 'extend', 'union', 'intersection', 'difference', 'with_capacity', 'as_mut_slice', 'split_at', 'into_boxed_slice', 'rsplit', 'split']);
const MAPS = new Set(['map', 'filter_map', 'flat_map', 'then', 'map_while', 'scan', 'and_then', 'try_map', 'map_or', 'map_or_else', 'unwrap_or_else']);

const STD = new Set([...SAME, ...OUT, ...HELD, ...SOME, ...KEEP, ...MAPS, ...'new default from try_from from_str into try_into to_string len is_empty push push_str contains contains_key starts_with ends_with replace split trim parse find eq ne cmp partial_cmp hash fmt write write_all write_str flush read read_to_string read_exact seek lines chars bytes as_str as_bytes as_ptr join send poll call drop index add sub mul div neg not count any all sum fold position extend sort clear reserve capacity append path display name description source exists open create close start stop run wait kill status spawn output arg args env id kind get_or key value entry size_hint for_each on state'.split(' ')]);

const dir = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Every file's crate and place in it: from the crate's roots, along `mod name;`. */
function place(r, mods, config) {
  const files = new Map(mods.map((m) => [m.path, m])), join = (...l) => { const out = []; for (const x of l.filter(Boolean).join('/').split('/')) if (x === '..') out.pop(); else if (x !== '.') out.push(x); return out.join('/'); };
  const visit = (m, crate, at, own) => {
    if (m.crate !== undefined) return;
    m.crate = crate; m.at = at;
    const here = dir(m.path), base = own || /(^|\/)mod\.rs$/.test(m.path) ? here : m.path.replace(/\.rs$/, '');
    for (const f of m.files) {
      const into = f.in ? f.in.split('::').join('/') : '';
      const next = f.path ? files.get(join(f.in ? join(base, into) : here, f.path)) : files.get(join(base, into, `${f.name}.rs`)) || files.get(join(base, into, f.name, 'mod.rs'));
      if (next) visit(next, crate, [at, f.in, f.name].filter(Boolean).join('::'), !!f.path);
    }
  };
  for (const c of config.filter((x) => /(^|\/)Cargo\.toml$/.test(x.path) && /^\s*\[package\]/m.test(x.text))) {
    const d = dir(c.path), parts = c.text.split(/^\s*(?=\[)/m), value = (t, k) => new RegExp(`^\\s*${k}\\s*=\\s*"([^"]+)"`, 'm').exec(t)?.[1];
    const lib = parts.find((x) => /^\[lib\]/.test(x)) || '', name = (value(lib, 'name') || value(parts.find((x) => /^\[package\]/.test(x)) || '', 'name') || '').replace(/-/g, '_');
    const roots = [join(d, value(lib, 'path') || 'src/lib.rs'), ...parts.filter((x) => /^\[\[(bin|test|bench|example)\]\]/.test(x)).map((x) => value(x, 'path')).filter(Boolean).map((x) => join(d, x)), join(d, 'src/main.rs'), join(d, 'build.rs')];
    if (files.has(roots[0]) && !r.rs.crates.has(name)) r.rs.crates.set(name, roots[0]);
    const under = new RegExp(`^${d ? `${d.replace(/[^\w/]/g, '\\$&')}/` : ''}(tests|benches|examples|src/bin)/([^/]+\\.rs|[^/]+/main\\.rs)$`);
    // declared ones first: a file of tests/ that another one declares is a module of it
    const loose = [...files.keys()].filter((x) => under.test(x)), claimed = new Set();
    for (const x of [...roots, ...loose]) for (const f of files.get(x)?.files || []) if (!f.path) for (const y of [`${f.name}.rs`, `${f.name}/mod.rs`]) if (join(dir(x), y) !== x) claimed.add(join(dir(x), y));
    for (const x of [...roots, ...loose.filter((y) => !claimed.has(y))]) if (files.has(x)) visit(files.get(x), x, '', true);
  }
  // what nothing declares: a crate of its own
  const first = (m) => (/(^|\/)(lib|main)\.rs$/.test(m.path) ? 0 : 1);
  for (const m of [...mods].sort((x, y) => first(x) - first(y))) if (m.crate === undefined) visit(m, m.path, '', true);
}

export const policy = {
  ctor: null, declares: true, overloads: true,
  oneOf: true,   // several `impl From<X>` may fit: then it is one of them
  literal: (a, t) => { const n = t.n; if (!n || !/^(str|String|char|bool|[iuf]\d+|[iu]size)$/.test(n)) return !/^(Vec|Option|PathBuf|Path)$/.test(n || ''); return { string_literal: /^str$/, raw_string_literal: /^str$/, String: /^String$/, char_literal: /^char$/, integer_literal: /^([iuf]\d+|[iu]size)$/, float_literal: /^f\d+$/, boolean_literal: /^bool$/ }[a.t]?.test(n) ?? true; },
  basic: (t) => /^(str|String|char|bool|[iuf]\d+|[iu]size)$/.test(t.n || ''),
  filesApart: true,   // a file may hold several modules: a name is looked for in its own module, not in the file

  /** Crates, their modules, and the methods of every impl on the type it is for. */
  open(r, mods, config = []) {
    r.rs = { mods: new Map(), crates: new Map(), of: new Map(), outside: new Map(), paths: new Map() };
    place(r, mods, config);
    for (const m of mods) {
      const add = (at, kind, name, x) => { const k = `${m.crate}|${at}`; if (!r.rs.mods.has(k)) r.rs.mods.set(k, { items: new Map(), uses: [] }); if (name) { const t = r.rs.mods.get(k).items; if (!t.has(name)) t.set(name, []); t.get(name).push({ kind, x, m }); } return r.rs.mods.get(k); };
      const at = (i) => [m.at, i].filter(Boolean).join('::');
      add(m.at);
      if (m.at) { const up = m.at.split('::'); add(up.slice(0, -1).join('::'), 'mod', up.at(-1), m.at); }
      for (const i of m.inner) { const full = at(i).split('::'); add(full.slice(0, -1).join('::'), 'mod', full.at(-1), full.join('::')); add(full.join('::')); }
      for (const f of m.fns) add(at(f.in), 'fn', f.name, f);
      for (const c2 of m.classes) if (c2.kind !== 'impl') add(at(c2.in), 'type', c2.name, c2);
      for (const x of m.names) add(at(x.in), 'name', x.name, x);
      for (const u of m.uses) { add(at(u.in)).uses.push({ ...u, m }); if (r.titles.has(u.path.at(-1))) r.titles.add(u.as); }
    }
    for (const m of mods) for (const i of m.impls) {
      i.shell.bases = [i.t, i.trait].filter(Boolean);
      const to = i.t?.k === 't' ? [...policy.named(r, i.t.n.split('.'), i.shell.in, m)].find((v) => v.k === 'class') : null, c = to?.c;
      if (!c) {
        // only a trait of this project adds methods nobody else has
        const all = i.t?.k === 't' && i.shell.tps?.includes(i.t.n), tr = i.trait ? [...policy.named(r, i.trait.n?.split('.') || [], i.shell.in, m)].find((v) => v.k === 'class')?.c : null;
        if (tr) for (const f of new Set([...i.shell.fns, ...tr.fns.filter((x) => !i.shell.fns.some((y) => y.name === x.name))])) { if (!r.rs.outside.has(f.name)) r.rs.outside.set(f.name, []); r.rs.outside.get(f.name).push({ f, all, tr }); }
        continue;
      }
      for (const f of i.shell.fns) { c.fns.push(f); Object.assign(r.owners.get(f), { cls: c }); f.q = `${c.q}.${f.name}`; if (i.shell.tps?.length) { f.tps = [...(f.tps || []), ...i.shell.tps.filter((x) => !c.tps?.includes(x))]; f.bounds = [...(f.bounds || []), ...i.shell.tps.map((x, k) => [x, i.shell.bounds[k]]).filter(([x]) => !c.tps?.includes(x)).map(([, b]) => b)]; i.shell.tps.forEach((x, k) => { const j = c.tps?.indexOf(x) ?? -1; if (j >= 0 && i.shell.bounds[k]) c.bounds[j] ||= i.shell.bounds[k]; }); } }
      if (i.shell.deref) { c.deref = i.shell.deref; c.derefIn = r.env(i.shell.fns[0] || m, i.shell.fns[0] ? r.inst(c) : undefined); }
      i.shell.fns = []; i.shell.same = c; i.shell.name = '';
      if (i.trait) c.bases.push({ ...i.trait, from: m, in: i.shell.in, l: 0 });
    }
  },
  close(r, mods) {
    const settle = (l) => { for (const f of l) if (f.is?.standIn && l.some((x) => x !== f && x.name === f.name && !x.is.standIn)) f.is.overload = true; };
    for (const t of r.rs.mods.values()) for (const l of t.items.values()) settle(l.filter((x) => x.kind === 'fn').map((x) => x.x));
    for (const m of mods) for (const c of m.classes) settle(c.fns);
  },
  module: () => [],

  /** What a path of names stands for, from a module: classes, functions, variants, constants. */
  named(r, s, inside, m) {
    const out = none();
    for (const x of policy.items(r, s, inside, m)) {
      if (x.kind === 'type') out.add(r.klass(x.x)); else if (x.kind === 'fn') { if (!x.x.is.overload) out.add(r.func(x.x, null)); }
      else if (x.kind === 'name') { const env = r.env(x.m); for (const v of x.x.t ? r.type(x.x.t, env) : x.x.e ? r.expr(x.x.e, env) : []) out.add(x.x.alias && v.k === 'inst' ? r.klass(v.c, v.args) : v); }
      else if (x.kind === 'member') { if (x.c.variants && x.n in x.c.variants) out.add(r.inst(x.c)); else for (const v of r.member(r.klass(x.c), x.n)) out.add(v); }
    }
    return out;
  },
  /** The constant or type alias a path names. */
  title: (r, s, inside, m) => policy.items(r, s, inside, m).find((x) => x.kind === 'name')?.x || null,

  /** The items a path of names leads to, from a module. */
  items(r, s, inside, m) {
    const key = `${m.crate}|${m.at}|${inside}|${s.join('::')}`;
    let had = r.rs.paths.get(key);
    if (!had) r.rs.paths.set(key, (had = policy.walk(r, s, m.crate, [m.at, inside].filter(Boolean).join('::'), new Set())));
    return had;
  },
  walk(r, s, crate, at, seen) {
    let i = 0;
    if (s[0] === 'crate') { at = ''; i = 1; } else if (s[0] === 'self') i = 1; else if (s[0] === 'super') while (s[i] === 'super') { at = at.split('::').slice(0, -1).join('::'); i++; }
    let l = [{ kind: 'mod', x: at, crate }];
    for (; i < s.length && l.length; i++) {
      const next = l.flatMap((x) => {
        if (x.kind === 'mod') return policy.item(r, x.crate, x.x, s[i], seen);
        if (x.kind === 'type') return [{ kind: 'member', c: x.x, n: s[i], m: x.m, crate: x.crate }];
        if (x.kind === 'name' && x.x.alias) return [...r.type(x.x.t, r.env(x.m))].filter((v) => v.k === 'inst').map((v) => ({ kind: 'member', c: v.c, n: s[i], m: x.m, crate: x.crate }));
        return [];
      });
      // the first name may be another crate of this project
      if (!next.length && i === 0 && r.rs.crates.has(s[0])) { l = [{ kind: 'mod', x: '', crate: r.rs.crates.get(s[0]) }]; continue; }
      l = next;
    }
    return l;
  },
  /** An item of a module: written there, or brought in by `use`. */
  item(r, crate, at, n, seen) {
    const t = r.rs.mods.get(`${crate}|${at}`);
    if (!t) return [];
    const own = (t.items.get(n) || []).map((x) => ({ ...x, crate }));
    // a module and a function may share a name
    if (own.some((x) => x.kind !== 'mod')) return own;
    const k = `use ${crate}|${at}|${n}`;
    if (seen.has(k)) return own;
    seen.add(k);
    const go = (path, m, inside) => policy.walk(r, path, m.crate, [m.at, inside].filter(Boolean).join('::'), seen);
    for (const u of t.uses) if (!u.glob && u.as === n) { const l = go(u.path, u.m, u.in); if (l.length) return [...own, ...l]; }
    for (const u of t.uses) if (u.glob) { const l = go(u.path, u.m, u.in).flatMap((x) => (x.kind === 'mod' ? policy.item(r, x.crate, x.x, n, seen) : x.kind === 'type' && x.x.variants && n in x.x.variants ? [{ kind: 'member', c: x.x, n }] : [])); if (l.length) return [...own, ...l.filter((x) => !own.length || x.kind !== 'mod')]; }
    return own;
  },
  inside: (env) => { for (let x = env; x; x = x.up) if (x.fn.in !== undefined) return x.fn.in; return env.self?.c?.in || ''; },

  global(r, n, env) { return policy.named(r, [n], policy.inside(env), env.mod); },
  type(r, t, env) {
    const m = t.from || env.mod, v = policy.named(r, t.n.split('.'), t.in ?? policy.inside(env), m), out = none();
    for (const x of v) if (x.k === 'class') out.add(r.inst(x.c, t.a?.length ? t.a.map((y) => r.type(y, env)) : x.args)); else if (x.k === 'inst' || x.k === 'of') out.add(x);
    if (!out.size && t.a?.length) { const s = none(); for (const y of t.a) for (const x of r.type(y, env)) s.add(x); if (s.size) out.add(r.of('box', s)); }
    return out;
  },

  value(r, e, env) {
    switch (e.k) {
      case 'path': {
        if (e.s[0] === 'Self') { const c = env.self?.c; if (!c) return none(); if (c.variants && e.s[1] in c.variants) return new Set([env.self]); return r.member(r.klass(c), e.s[1]); }
        if (e.s.length === 2) { const tv = r.typeVar(e.s[0], env); if (tv) { const s = none(); for (const v of tv) if (v.k === 'inst') for (const x of r.member(v, e.s[1])) s.add(x); return s; } }
        return policy.named(r, e.s, e.in, env.mod);
      }
      case 'made': { if (e.t?.k === 'self') return env.self ? new Set([env.self]) : none(); if (e.t) { const v = r.type(e.t, env); if (v.size) return new Set(v); } const s = none(); for (const v of policy.named(r, e.s, e.in, env.mod)) if (v.k === 'inst') s.add(v); return s; }
      case 'deref': { const t = env.self?.c.through; const s = t ? r.type(t, r.classEnv(env.self.c)) : none(); return s.size ? s : env.self ? new Set([env.self]) : none(); }
      case 'some': return new Set([r.of('wait', e.e ? r.expr(e.e, env) : none())]);
      case 'inside': { const s = none(); for (const v of r.source(e.v, env)) if (v.k === 'of' && v.kind === 'wait') for (const x of v.s) s.add(x); else s.add(v); return s; }
      case 'part': {   // a field of a struct or of an enum's variant
        const s = none(), last = e.s.at(-1), first = e.s[0] === 'Self' && env.self ? [env.self.c] : [...policy.named(r, e.s, e.in, env.mod)].map((v) => v.c).filter(Boolean);
        if (!first.length && e.of) for (const v of r.source(e.of, env)) if (v.k === 'of' && v.kind === 'box') for (const x of v.s) s.add(x);   // `State(app): State<App>`, a type from outside
        for (const c of first) { const l = c.variants && last in c.variants ? c.variants[last] : c.fields.map((f) => [f.n, f.t]), t = l.find(([k]) => k === e.i)?.[1]; if (t) for (const x of r.type(t, r.classEnv(c))) s.add(x); }
        return s;
      }
      default: return none();
    }
  },

  /** What a value gives when a name is not its own: `impl Deref for Name { type Target = Token }`. */
  behind: (r, v) => (v.c.deref ? r.type(v.c.deref, v.c.derefIn) : none()),

  callback(r, v, name, i) {
    if (v.k !== 'of') return v.k === 'inst' && /^(tap|pipe)$/.test(name) ? new Set([v]) : null;
    if (/^(fold|try_fold)$/.test(name)) return i === 1 ? v.s : null;
    if (v.kind === 'map') return /^(or_insert_with|and_modify)$/.test(name) ? v.s : i === 1 ? v.s : i === 0 ? new Set([r.tup([none(), v.s])]) : null;
    return i === 0 || /^(sort_by|max_by|min_by|reduce|dedup_by|is_sorted_by|sorted_by)$/.test(name) ? v.s : null;
  },

  /** A method a trait of the project gives to a type from outside, `"text".shout()`, or to every type that fits. */
  extension(r, e, env) {
    const l = e.k === 'attr' || (e.k === 'path' && e.s.length > 1) ? r.rs.outside.get(e.n) : null;
    if (!l) return [];
    const on = e.k === 'attr' ? r.expr(e.o, env) : e.t ? r.type(e.t, env) : none(), known = [...on].some((v) => v.k === 'inst' || v.k === 'class');
    // a name the standard library uses as well says nothing about a value we know nothing of
    if (known ? !l.some((x) => x.all) : STD.has(e.n)) return [];
    r.rs.count ||= [...r.owners].reduce((m, [x, o]) => (o.kind === 'fn' && x.name && !x.is?.lambda ? m.set(x.name, [...(m.get(x.name) || []), x]) : m), new Map());
    if (!known) { const mine = new Set(l.flatMap((x) => [x.f, ...x.tr.fns])); if (r.rs.count.get(e.n).some((f) => !mine.has(f) && !l.some((x) => x.tr === r.owners.get(f)?.cls || r.subs.get(x.tr)?.has(r.owners.get(f)?.cls)))) return []; }
    const fit = known ? l.filter((x) => x.all) : l, trait = new Set(fit.map((x) => x.tr));
    if (trait.size !== 1) return [];
    return fit.length === 1 ? [fit[0].f] : [[...trait][0].fns.find((f) => f.name === e.n)].filter(Boolean);
  },

  call(r, e, env) {
    const f = e.f, a = e.a;
    if (f?.k === 'path') {
      // `Rc::new(x)`, `Mutex::new(x)`, `Arc::clone(&x)`
      const v = r.expr(f, env);
      if (!v.size) { const t = f.s.at(-2), x = a[0] ? r.expr(a[0], env) : none(); if (THROUGH.has(t) && /^(new|clone|from|pin)$/.test(f.n)) return new Set(x); if (/^(default|from|deserialize|try_from|from_str|from_row|parse_from|parse)$/.test(f.n)) { const c = f.s[0] === 'Self' ? (env.self ? [env.self] : []) : f.t ? [...r.type(f.t, env)].filter((y) => y.k === 'inst') : []; if (c.length) return new Set(/^(try_from|from_str|from_row|deserialize)$/.test(f.n) ? [r.of('wait', new Set(c))] : c); } if (WAIT.has(t)) return new Set([r.of('wait', /^(new|from)$/.test(f.n) ? new Set([...x].flatMap((y) => (y.k === 'fn' ? [...r.call(y)] : [y]))) : none())]); return null; }
      if ([...v].some((x) => x.k === 'inst')) return new Set([...v].filter((x) => x.k === 'inst'));   // a variant with its values
      return null;
    }
    if (f?.k === 'name') { const v = r.expr(f, env); if ([...v].some((x) => x.k === 'class')) return new Set([...v].filter((x) => x.k === 'class').map((x) => r.inst(x.c, x.args))); if ([...v].some((x) => x.k === 'inst')) return new Set(v); return null; }
    if (f?.k !== 'attr') return null;
    const n = f.n, out = none(); let hit = false;
    const back = () => { const s = none(); for (const x of a) if (x) for (const v of r.expr(x, env)) if (v.k === 'fn' || v.k === 'ret') for (const y of r.call(v)) s.add(y); else if (v.k === 'class') s.add(r.inst(v.c)); return s; };
    let on = r.expr(f.o, env);
    if ([...on].some((v) => v.k === 'inst' && v.c.deref && !r.has(v, n) && !SAME.has(n))) on = new Set([...on].flatMap((v) => (v.k === 'inst' && v.c.deref && !r.has(v, n) ? [...policy.behind(r, v)] : [v])));
    // `outside.map(|x| ours(x))`: whatever it is, what the closure gives is inside
    if (!on.size && /^(map|and_then|filter_map|flat_map|map_or|map_or_else|then)$/.test(n)) { const s = back(); if (!s.size) return null; return /^map_or/.test(n) ? s : new Set([r.of('wait', n === 'map' || n === 'then' ? s : new Set([...s].flatMap((x) => (x.k === 'of' ? [...x.s] : [x]))))]); }
    for (const v of on) {
      if (v.k === 'inst') { if (!r.has(v, n) && SAME.has(n)) { hit = true; out.add(v); } continue; }
      if (v.k !== 'of') continue;
      hit = true;
      if (v.kind === 'wait') {
        if (/^(map|and_then)$/.test(n)) { const s = none(); for (const x of back()) if (n === 'and_then' && x.k === 'of' && x.kind === 'wait') for (const y of x.s) s.add(y); else s.add(x); out.add(r.of('wait', s)); }
        else if (/^(map_or|map_or_else)$/.test(n)) for (const x of back()) out.add(x);
        else { if (OUT.has(n)) for (const x of v.s) out.add(x); if (HELD.has(n)) out.add(v); if (!HELD.has(n) && KEEP.has(n)) out.add(r.of('seq', v.s)); else if (!OUT.has(n) && !HELD.has(n) && SOME.has(n)) out.add(v); }
        continue;
      }
      if (v.kind === 'map') { if (/^(values|into_values|values_mut)$/.test(n)) out.add(r.of('seq', v.s)); else if (/^(iter|iter_mut|into_iter|drain)$/.test(n)) out.add(r.of('seq', new Set([r.tup([none(), v.s])]))); else if (/^(get|get_mut|remove|insert|entry|get_or_insert_with|pop_first|pop_last)$/.test(n)) out.add(r.of('wait', v.s)); else if (n === 'clone') out.add(v); continue; }
      if (MAPS.has(n)) { const s = none(); for (const x of back()) if (/^(filter_map|flat_map|map_while|scan)$/.test(n) && x.k === 'of') for (const y of x.s) s.add(y); else s.add(x); out.add(r.of('seq', s)); }
      else if (n === 'enumerate') out.add(r.of('seq', new Set([r.tup([none(), v.s])]))); else if (n === 'zip') { const o = a[0] ? r.elem(r.expr(a[0], env)) : none(); out.add(r.of('seq', new Set([r.tup([v.s, o])]))); }
      else if (/^(chunks|windows|chunks_exact|split_at_mut)$/.test(n)) out.add(r.of('seq', new Set([v]))); else if (n === 'partition') out.add(r.tup([new Set([v]), new Set([v])])); else if (/^(flatten)$/.test(n)) { const s = none(); for (const x of v.s) if (x.k === 'of') for (const y of x.s) s.add(y); else s.add(x); out.add(r.of('seq', s)); }
      else { if (KEEP.has(n)) out.add(v); if (SOME.has(n)) out.add(r.of('wait', v.s)); }
    }
    return hit ? out : null;
  },
};
