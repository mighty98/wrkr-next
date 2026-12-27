// Kotlin files to facts, and what Kotlin needs from the resolver. Kotlin and Java share projects: each sees the other's
// classes, so both keep them in the same tables (see `open` in java.mjs).
import { compared, endOf, errors, grammar, hasError, joined, kids, lineOf, noted, text } from './parse.mjs';
import { policy as java } from './java.mjs';

export const extensions = ['.kt', '.kts'];

/** What the grammar does not know, said in a way it does. Nothing moves to another line. */
export const OLDER = [
  [/(?<=[^\s{;>$]) \}/g, ';}'],                                    // `object { fun make() = Kid() }`: the end of the last one
  [/\bfun(\s+interface\b)/g, '$1'],
  [/(\bclass\s+\w+(?:<[^>{(]*>)?)(\s+(?:(?:@[\w.:]+(?:\([^)]*\))?|internal|private|protected|public)\s+)*)constructor(\s*)\(/g, (_, c, mid, gap) => `${c} constructor(${(mid + gap).replace(/[^\n]/g, '')}`],
  [/\b0b(?=[01])/g, '0x'],
  [/\.\.</g, '..'],
  [/\b(?:\w+\.)+(\w+\.\()/g, '$1'],                                // `Response.Builder.() -> Unit`
  [/\bannotation\b(?!\s+class\b)/g, 'annotation_'],
  [/^(\s*)context\([^)\n]*\)/gm, '$1'],
  [/\$\$"/g, '"'],
  [/\bin(?=\d)/g, 'in_'], [/!is(?=[A-Z])/g, '! is'],                  // names that begin like a keyword
  [/(->\s*return)[ \t]*(?=\n)/g, '$1 Unit'],
];

/** A file with errors is read once more in older Kotlin, and the better reading is kept. */
export async function read(path, text) {
  const parse = await grammar('kotlin'), go = (t) => parse(t, (root) => ({ bad: hasError(root) ? errors(root).length + 1 : 0, mod: moduleOf(root, path) }));
  const first = go(text);
  if (!first.bad) return first.mod;
  const again = go(OLDER.reduce((t, [from, to]) => t.replace(from, to), text));
  return again.bad < first.bad ? again.mod : first.mod;
}

const SEQ = new Set(['List', 'MutableList', 'ArrayList', 'Set', 'MutableSet', 'HashSet', 'LinkedHashSet', 'Collection', 'MutableCollection', 'Iterable', 'Iterator', 'Sequence', 'Array', 'ArrayDeque', 'Flow', 'StateFlow', 'MutableStateFlow', 'SharedFlow', 'MutableSharedFlow', 'LiveData', 'MutableLiveData', 'Channel', 'Stream', 'Page', 'PagingData', 'Optional', 'Queue', 'Deque', 'LinkedList', 'Observable', 'Flowable', 'Flux']);
const MAP = new Set(['Map', 'MutableMap', 'HashMap', 'LinkedHashMap', 'ConcurrentHashMap', 'TreeMap', 'SortedMap', 'SparseArray']);
const WAIT = new Set(['Deferred', 'Lazy', 'Provider', 'Mono', 'Single', 'Maybe', 'CompletableFuture', 'Result', 'ThreadLocal', 'AtomicReference', 'WeakReference', 'Supplier', 'Callable', 'State', 'MutableState', 'Task', 'ResponseEntity', 'Response', 'Call']);
const child = (n, ...types) => (n ? kids(n).find((x) => types.includes(x.type)) : null);
const name = (n) => child(n, 'simple_identifier', 'type_identifier')?.text;

function type(n) {
  if (!n) return null;
  switch (n.type) {
    case 'user_type': {
      const parts = kids(n).filter((x) => x.type === 'type_identifier').map((x) => x.text), args = child(n, 'type_arguments'), a = args ? kids(args).map((x) => type(child(x, ...TYPE))) : null, last = parts.at(-1);
      if (last === 'Entry') return { k: 'tup', t: [a?.[0], a?.[1]] };
      const known = a && (SEQ.has(last) ? { k: 'seq', t: a[0] } : MAP.has(last) ? { k: 'map', t: a.at(-1) } : WAIT.has(last) ? { k: 'wait', t: a[0] } : last === 'Pair' || last === 'Triple' ? { k: 'tup', t: a } : last === 'KClass' || last === 'Class' ? { k: 'class', t: a[0] } : null);
      const own = { k: 't', n: parts.join('.'), l: lineOf(n), ...(a ? { a } : {}) };
      return known ? (known.k === 'tup' || known.k === 'class' ? known : { ...known, as: own }) : own;
    }
    case 'nullable_type': case 'parenthesized_type': case 'not_nullable_type': return type(child(n, ...TYPE));
    case 'function_type': { const l = kids(n), ps = child(n, 'function_type_parameters'), recv = l[0] !== ps ? type(l[0]) : null; return { k: 'fn', p: [...(recv ? [recv] : []), ...kids(ps).map((x) => type(x.type === 'parameter' ? child(x, ...TYPE) : x))], r: type(l.at(-1)), recv }; }
    default: return null;
  }
}
const TYPE = ['user_type', 'nullable_type', 'function_type', 'parenthesized_type', 'not_nullable_type'];

const blank = (nm, q, n) => ({ name: nm, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });
const words = (n) => new Set((child(n, 'modifiers')?.text || '').split(/[\s\n]+/));
let anon = 0;

function moduleOf(root, path) {
  const mod = { path, lang: 'kotlin', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], pkg: '', wide: [], names: [], ext: [] };
  const at = { mod, fn: mod, scope: mod, cls: null, q: '' };
  for (const n of kids(root)) {
    if (n.type === 'package_header') mod.pkg = child(n, 'identifier')?.text.replace(/\s/g, '') || '';
    else if (n.type === 'import_list') for (const i of kids(n)) {
      const from = child(i, 'identifier')?.text.replace(/[\s`]/g, ''), as = child(i, 'import_alias');
      if (!from) continue;
      if (child(i, 'wildcard_import')) mod.wide.push({ from }); else mod.imports.push({ as: as ? name(as) : from.split('.').pop(), from, name: 'member' });
    } else visit(n, at);
  }
  return mod;
}

const notesOf = (n) => { const m = child(n, 'modifiers'); return m ? kids(m).filter((x) => x.type === 'annotation') : []; };
function typeParams(n, x) {
  x.tps = []; x.bounds = [];
  for (const p of kids(child(n, 'type_parameters') || { namedChildren: [] })) { x.tps.push(name(p)); x.bounds.push(type(child(p, ...TYPE))); }
}

function classOf(n, at) {
  const obj = n.type === 'object_declaration', nm = name(n), c = { ...blank(nm, at.q + nm, n), bases: [], fields: [], ...noted(notesOf(n)), kind: obj ? 'object' : /\binterface\b/.test(n.text.slice(0, 300).split(/[{(:]/)[0]) ? 'interface' : child(n, 'enum_class_body') ? 'enum' : 'class' };
  typeParams(n, c);
  at.scope.classes.push(c);
  const own = { ...at, fn: c, scope: c, cls: c, q: `${c.q}.` };
  const ctor = child(n, 'primary_constructor'), given = kids(n).filter((x) => x.type === 'delegation_specifier');
  // the constructor in the class header, and the fields it declares
  const f = { ...blank('<init>', c.q, ctor || n), params: [], ret: null, returns: [], yields: [], is: { ctor: true } };
  if (!ctor) { f.end = f.start; f.is.implied = f.is.overload = true; }
  const inCtor = { ...own, fn: f, scope: f };
  for (const p of ctor ? kids(ctor) : []) if (p.type === 'class_parameter') {
    const id = name(p), t = type(child(p, ...TYPE)), d = defaultOf(p, inCtor);
    f.params.push({ n: id, t, d, opt: p.children.some((x) => x.type === '='), ...noted(notesOf(p)) });
    if (child(p, 'binding_pattern_kind')) c.fields.push({ n: id, t, e: null, ...noted(notesOf(p)) });
  }
  for (const g of given) {
    const call = child(g, 'constructor_invocation'), t = type(child(call || g, 'user_type') || child(child(g, 'explicit_delegation'), 'user_type'));
    if (t) c.bases.push(t.as || t);
    if (call) { const a = args(child(call, 'value_arguments'), inCtor); f.refs.push({ k: 'attr', o: { k: 'super' }, n: '<init>', line: lineOf(call), call: true, args: a.a }); }
    const by = child(g, 'explicit_delegation'); if (by) expr(kids(by).at(-1), inCtor);
  }
  if ((ctor || c.kind === 'class') && !(!ctor && child(n, 'class_body') && kids(child(n, 'class_body')).some((x) => x.type === 'secondary_constructor'))) c.fns.push(f); else if (f.refs.length) c.refs.push(...f.refs);
  if (words(n).has('data')) f.params.forEach((p, i) => c.fns.push(implied(`component${i + 1}`, c, n, p.t))), c.fns.push(implied('copy', c, n, { k: 'self' }));
  body(child(n, 'class_body', 'enum_class_body'), own);
}
/** A method the compiler writes: it has a type but no code of its own to point at. */
const implied = (nm, c, n, ret) => ({ ...blank(nm, `${c.q}.${nm}`, n), params: [], ret, returns: [], yields: [], is: { overload: true, implied: true } });
const defaultOf = (p, at) => { const l = kids(p), e = l.at(-1); return e && !TYPE.includes(e.type) && !/identifier|modifiers|binding_pattern_kind/.test(e.type) ? expr(e, at) : null; };

function body(n, at) {
  for (const m of n ? kids(n) : []) {
    switch (m.type) {
      case 'companion_object': {
        const c = { ...blank(name(m) || 'Companion', `${at.q}${name(m) || 'Companion'}`, m), bases: [], fields: [], tps: [], bounds: [], kind: 'object' };
        for (const g of kids(m)) if (g.type === 'delegation_specifier') { const t = type(child(child(g, 'constructor_invocation') || g, 'user_type')); if (t) c.bases.push(t.as || t); }
        at.cls.classes.push(c); at.cls.companion = c.name;
        body(child(m, 'class_body'), { ...at, fn: c, scope: c, cls: c, q: `${c.q}.` });
        break;
      }
      case 'secondary_constructor': {
        const f = { ...blank('<init>', at.cls.q, m), params: [], ret: null, returns: [], yields: [], is: { ctor: true } }, own = { ...at, fn: f, scope: f };
        params(child(m, 'function_value_parameters'), f, own);
        const to = child(m, 'constructor_delegation_call');
        if (to) f.refs.push({ k: 'attr', o: { k: /^super/.test(to.text) ? 'super' : 'this' }, n: '<init>', line: lineOf(to), call: true, args: args(child(to, 'value_arguments'), own).a });
        at.cls.fns.push(f);
        if (child(m, 'statements')) walk(child(m, 'statements'), own);
        break;
      }
      case 'anonymous_initializer': walk(child(m, 'statements') || m, at); break;
      case 'enum_entry': {
        const inner = child(m, 'class_body'), a = args(child(m, 'value_arguments'), at).a, cls = inner ? anonymous(inner, at, [{ k: 't', n: at.cls.name }]) : at.cls.name;
        const f = { k: 'name', n: cls, line: lineOf(m), call: true, args: a };
        at.cls.refs.push(f);
        at.cls.fields.push({ n: name(m), t: null, e: { k: 'expr', e: { k: 'call', f, a } }, static: true });
        break;
      }
      case 'property_declaration': property(m, at, kids(n)); break;
      case 'getter': case 'setter': break;
      default: visit(m, at);
    }
  }
}

/** `val x: T = e`, `val x get() = e`, `val x by lazy { e }`; an extension property belongs to its receiver. */
function property(m, at, around) {
  const v = child(m, 'variable_declaration'), many = child(m, 'multi_variable_declaration'), l = kids(m);
  const by = child(m, 'property_delegate'), get = child(m, 'getter') || sibling(m, around, 'getter'), set = child(m, 'setter') || sibling(m, around, 'setter');
  const value = l.filter((x) => !['modifiers', 'binding_pattern_kind', 'variable_declaration', 'multi_variable_declaration', 'getter', 'setter', 'property_delegate', 'type_parameters', 'type_constraints', ...TYPE].includes(x.type))[0];
  const t = v && type(child(v, ...TYPE)), here = { ...at, want: t };
  if (many) { const e = value && expr(value, at); at.fn.binds.push({ to: kids(many).map((x) => name(x)), v: e ? { k: 'expr', e } : { k: 'none' } }); return; }
  if (!v) return;
  const id = name(v), recv = child(m, ...TYPE);
  let e = value ? expr(value, here, t) : null;
  if (by) { const x = kids(by)[0], d = expr(x, at), f = d?.k === 'call' && d.f?.n === 'lazy' && d.a.find((y) => y?.k === 'fn'); e = f ? { k: 'call', f, a: [] } : { k: 'held', e: d }; }
  const code = (g, params2 = []) => { const f = { ...blank(id, `${at.q}${id}`, g), params: params2, ret: g.type === 'getter' ? t || type(child(g, ...TYPE)) : null, returns: [], yields: [], is: { prop: g.type === 'getter', setter: g.type === 'setter' } }; const b = child(g, 'function_body'); if (b) bodyOf(b, f, { ...at, fn: f, scope: f }); return f; };
  if (recv && l.indexOf(recv) < l.indexOf(v)) { const f = get ? code(get) : null; if (f) { f.on = type(recv); f.is.ext = true; f.is.prop = true; at.mod.ext.push(f); at.scope.fns.push(f); } return; }
  if (get && child(get, 'function_body')) { const f = code(get); at.scope.fns.push(f); if (set && child(set, 'function_body')) at.scope.fns.push(code(set, [{ n: name(child(set, 'parameter_with_optional_type', 'parameter')) || 'value', t }])); if (!e) return; }
  const src = { k: 'join', of: [...(t ? [{ k: 'type', t }] : []), ...(e ? [{ k: 'fallback', e }] : [])] };
  if (at.cls && at.scope === at.cls) at.cls.fields.push({ n: id, t, e: e ? { k: 'expr', e } : null, ...noted(notesOf(m)) });
  else { at.fn.binds.push({ to: id, v: src }); if (at.fn === at.mod) at.mod.names.push({ name: id, q: id, start: lineOf(m), end: endOf(m), kind: 'value' }); }
}
/** The grammar puts `get() = ...` on a line of its own beside the property it belongs to. */
const sibling = (m, around, kind) => { const i = around ? around.findIndex((x) => x.id === m.id) : -1; for (const x of i < 0 ? [] : around.slice(i + 1, i + 3)) { if (x.type === kind) return x; if (x.type !== 'getter' && x.type !== 'setter') return null; } return null; };

function func(n, at) {
  const l = kids(n), id = child(n, 'simple_identifier'), f = { ...blank(id?.text || '', at.q + (id?.text || '<fun>'), n), params: [], ret: null, returns: [], yields: [], is: {} }, own = { ...at, fn: f, scope: f, q: `${at.q}${id?.text || '<fun>'}.` };
  typeParams(n, f);
  const at0 = id ? l.findIndex((x) => x.id === id.id) : 0, ps = l.findIndex((x) => x.type === 'function_value_parameters'), recv = l.slice(0, at0).find((x) => TYPE.includes(x.type)), ret = l.slice(ps + 1).find((x) => TYPE.includes(x.type));
  f.ret = type(ret);
  if (words(n).has('operator')) f.is.operator = true;
  params(l[ps], f, own);
  const b = child(n, 'function_body');
  if (!b) f.is.abstract = true; else bodyOf(b, f, own);
  if (recv) { f.on = type(recv); f.is.ext = true; at.mod.ext.push(f); }
  return f;
}
/** `{ ... }` or `= expression`, whose value is what the function gives back. */
function bodyOf(b, f, at) {
  const s = child(b, 'statements');
  if (s) { walk(s, at); return; }
  const e = kids(b)[0];
  if (e && !/^\{/.test(b.text)) { const v = expr(e, at, f.ret); if (v) f.returns.push(v); } else if (e) visit(e, at);
}
function params(ps, f, at) {
  const l = ps ? kids(ps) : [], given = new Set((ps?.children || []).flatMap((x, i, all) => (x.type === '=' ? [all[i - 1].id] : [])));
  l.forEach((p, i) => {
    if (p.type !== 'parameter') return;
    // (`= null` has no node of its own)
    const next = l[i + 1], d = next && !['parameter', 'parameter_modifiers'].includes(next.type) ? expr(next, at) : null, rest = l[i - 1]?.type === 'parameter_modifiers' && /vararg/.test(l[i - 1].text);
    f.params.push({ n: name(p), t: type(child(p, ...TYPE)), d, opt: given.has(p.id), rest: rest ? 'seq' : null, ...(l[i - 1]?.type === 'parameter_modifiers' ? noted(kids(l[i - 1]).filter((x) => x.type === 'annotation')) : {}) });
  });
}

function anonymous(n, at, bases) {
  const c = { ...blank(`$${++anon}`, `${at.q}$`, n), bases, fields: [], tps: [], bounds: [], kind: 'class' };
  (at.fn.fns && at.fn !== at.cls ? at.fn : at.cls || at.mod).classes.push(c);
  body(n, { ...at, fn: c, scope: c, cls: c, q: at.q });
  return c.name;
}

/** Statements; the value of the last one is what a lambda gives back. */
function walk(n, at) { let v = null; for (const c of kids(n)) v = visit(c, at); return v; }

function visit(n, at) {
  switch (n.type) {
    case 'class_declaration': case 'object_declaration': classOf(n, at); return null;
    case 'function_declaration': { const f = func(n, at); at.scope.fns.push(f); return null; }
    case 'property_declaration': property(n, at, null); return null;
    case 'type_alias': { const l = kids(n), id = l.find((x) => x.type === 'type_identifier').text; at.fn.binds.push({ to: id, v: { k: 'type', t: type(l.find((x) => TYPE.includes(x.type))) } }); if (at.fn === at.mod) at.mod.names.push({ name: id, q: id, start: lineOf(n), end: endOf(n), kind: 'type' }); return null; }
    case 'for_statement': {
      const l = kids(n), v = l.find((x) => /variable_declaration$/.test(x.type)), i = l.indexOf(v), e = expr(l[i + 1], at);
      at.fn.binds.push({ to: v.type === 'variable_declaration' ? name(v) : kids(v).map((x) => name(x)), v: { k: 'elem', e } });
      for (const x of l.slice(i + 2)) visit(x, at);
      return null;
    }
    case 'while_statement': case 'do_while_statement': case 'statements': return walk(n, at);
    case 'control_structure_body': return walk(n, at);
    case 'assignment': {
      const [l, r] = [kids(n)[0], kids(n).at(-1)], e = expr(r, at), t = l.type === 'directly_assignable_expression' ? kids(l) : [l];
      if (t.length === 1 && t[0].type === 'simple_identifier') { const f = { k: 'name', n: t[0].text, line: lineOf(l), store: true }; at.fn.refs.push(f); at.fn.binds.push({ to: t[0].text, v: { k: 'expr', e, set: true } }); }
      else { const v = suffixes(t, at); if (v?.k === 'attr') v.store = true; if (v?.k === 'attr' && e) (at.fn.stores ||= []).push({ to: v, e }); }
      return null;
    }
    case 'jump_expression': { const e = kids(n).filter((x) => x.type !== 'label').at(-1), v = e && expr(e, at, /^return/.test(n.text) ? at.fn.ret : null); if (v && /^return/.test(n.text)) (at.fnOut || at.fn).returns?.push(v); return null; }
    default: return expr(n, at);
  }
}

/** `a.b.c` written as a first part and what follows it. */
function suffixes(l, at) {
  let v = expr(l[0], at);
  for (const s of l.slice(1)) v = s.type === 'navigation_suffix' ? attr(v, s, at) : s.type === 'indexing_suffix' ? (kids(s).forEach((x) => expr(x, at)), { k: 'sub', o: v, i: null }) : v;
  return v;
}
function attr(o, s, at) { const p = kids(s)[0]; if (!p) return o; if (p.type !== 'simple_identifier') return expr(p, at); const e = { k: 'attr', o, n: p.text, line: lineOf(p) }; at.fn.refs.push(e); return e; }

function lambda(n, at, want) {
  const f = { ...blank('', `${at.q}<lambda>`, n), params: [], returns: [], yields: [], is: { lambda: true } }, ps = child(n, 'lambda_parameters');
  at.fn.lambdas.push(f);
  if (ps) for (const p of kids(ps)) f.params.push(p.type === 'multi_variable_declaration' ? { n: kids(p).map((x) => name(x)) } : { n: name(p), t: type(child(p, ...TYPE)) }); else f.params.push({ n: 'it' });
  const s = child(n, 'statements');
  if (want) f.want = want;
  if (s) { const v = walk(s, { ...at, fn: f, scope: f, fnOut: at.fnOut || at.fn }); if (v) f.returns.push(v); }
  return { k: 'fn', fn: f };
}

function args(list, at) {
  const a = [], kw = {};
  for (const x of list ? kids(list) : []) {
    const l = kids(x), named = l[0]?.type === 'simple_identifier' && x.children.some((y) => y.type === '='), e = named && l.length < 2 ? null : expr(l.at(-1), at);   // (`note = null`)
    if (l.at(-1)?.type === 'spread_expression' || /^\*/.test(x.text)) a.rest = true;
    if (named) { kw[l[0].text] = e; a.named = true; } else (a.free ||= []).push(a.length);   // an unnamed one stands for the parameter at its place, also behind named ones
    a.push(e);
  }
  return { a, kw };
}

const any = (l) => { const e = l.filter(Boolean); return e.length > 1 ? { k: 'any', e } : e[0] || null; };

function expr(n, at, want) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at));
  switch (n.type) {
    case 'simple_identifier': { const e = { k: 'name', n: n.text.replace(/`/g, ''), line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'this_expression': return child(n, 'type_identifier', 'simple_identifier') ? { k: 'outer', n: name(n) } : { k: 'this' };
    case 'super_expression': return { k: 'super' };
    case 'navigation_expression': return suffixes(kids(n), at);
    case 'postfix_expression': case 'spread_expression': case 'annotated_expression': case 'labeled_expression': case 'parenthesized_expression': return expr(kids(n).filter((x) => x.type !== 'annotation' && x.type !== 'label').at(-1), at, want);
    case 'call_expression': {
      const [fn, suffix] = kids(n), f0 = expr(fn, at), list = child(suffix, 'value_arguments'), lam = child(suffix, 'annotated_lambda'), targs = child(suffix, 'type_arguments');
      // `run(x) { ... }`: the block is one more argument of the same call
      if (f0?.k === 'call' && !list && lam) { const f = lambda(child(lam, 'lambda_literal'), at); f.fn.arg = { call: f0, i: f0.a.length }; f0.a.push(f); f0.a.tail = true; return f0; }
      const f = f0 && (f0.k === 'name' || f0.k === 'attr') ? f0 : f0 || { k: 'none' }, a = [], e = { k: 'call', f, a, line: lineOf(n), ...(targs ? { targs: kids(targs).map((x) => type(child(x, ...TYPE))) } : {}) };
      if (f.k === 'name' || f.k === 'attr') { f.call = true; f.args = a; }
      const got = args(list, at);
      a.push(...got.a); if (got.a.rest) a.rest = true; if (got.a.free) a.free = got.a.free; if (got.a.named) f.kw = got.kw;
      if (lam) { a.push(lambda(child(lam, 'lambda_literal'), at)); a.tail = true; }
      a.forEach((x, i) => { if (x?.k === 'fn') x.fn.arg = { call: e, i }; });
      return e;
    }
    case 'indexing_expression': return suffixes(kids(n), at);
    case 'lambda_literal': return lambda(n, at, want?.k === 'fn' ? want : null);
    case 'anonymous_function': { const f = func(n, at); f.is.lambda = true; at.fn.lambdas.push(f); return { k: 'fn', fn: f }; }
    case 'object_literal': { const bases = [], a = []; for (const g of kids(n)) if (g.type === 'delegation_specifier') { const c = child(g, 'constructor_invocation'), t = type(child(c || g, 'user_type')); if (t) bases.push(t.as || t); if (c) a.push(...args(child(c, 'value_arguments'), at).a); } const cls = anonymous(child(n, 'class_body') || n, at, bases), f = { k: 'name', n: cls }; return { k: 'call', f, a, line: lineOf(n) }; }
    case 'callable_reference': { const l = kids(n), m = l.at(-1); if (!m) return null; const o = l.length > 1 ? (l[0].type === 'type_identifier' ? { k: 'name', n: l[0].text } : expr(l[0], at)) : null, e = o ? { k: 'attr', o, n: m.text, line: lineOf(m) } : { k: 'name', n: m.text, line: lineOf(m) }; if (/::\s*class$/.test(n.text)) return { k: 'cast', t: { k: 'class', t: { k: 't', n: l[0].text } }, e: null }; at.fn.refs.push(e); return e; }
    case 'if_expression': { const l = kids(n), arms = l.filter((x) => x.type === 'control_structure_body'); many(l.filter((x) => x.type !== 'control_structure_body')); return any(arms.map((x) => visit(x, at))); }
    case 'when_expression': {
      const s = child(n, 'when_subject'), v = s && child(s, 'variable_declaration');
      if (s) { const e = expr(kids(s).at(-1), at); if (v) at.fn.binds.push({ to: name(v), v: { k: 'expr', e } }); }
      return any(kids(n).filter((x) => x.type === 'when_entry').map((x) => { for (const c of kids(x)) if (c.type === 'when_condition') for (const y of kids(c)) if (y.type !== 'type_test') expr(kids(y).length && y.type === 'range_test' ? kids(y)[0] : y, at); return visit(kids(x).at(-1), at); }));
    }
    case 'try_expression': { const out = []; for (const x of kids(n)) if (x.type === 'statements') out.push(walk(x, at)); else if (x.type === 'catch_block') { at.fn.binds.push({ to: name(x), v: { k: 'type', t: type(child(x, ...TYPE)) } }); const s = child(x, 'statements'); if (s) out.push(walk(s, at)); } else if (child(x, 'statements')) walk(child(x, 'statements'), at); return any(out); }
    case 'elvis_expression': return any(kids(n).map((x) => (x.type === 'jump_expression' ? (visit(x, at), null) : expr(x, at))));
    case 'as_expression': { const [e, t] = kids(n); return { k: 'cast', t: type(t), e: expr(e, at) }; }
    case 'check_expression': expr(kids(n)[0], at); return { k: 'lit', t: 'Boolean' };
    case 'infix_expression': { const [l, m, r] = kids(n); if (m?.type !== 'simple_identifier') { many(kids(n)); return null; } const f = { k: 'attr', o: expr(l, at), n: m.text, line: lineOf(m), call: true, args: [] }, e = { k: 'call', f, a: f.args }; at.fn.refs.push(f); f.args.push(expr(r, at)); return m.text === 'to' ? { k: 'tup', e: [f.o, f.args[0]].filter(Boolean) } : e; }
    case 'additive_expression': case 'multiplicative_expression': { const [l, r] = many(kids(n)); const op = /\+/.test(n.text.slice(kids(n)[0].text.length).trim()[0]) ? '+' : null; return op ? joined(l, r) || { k: 'bin', op, l, r } : { k: 'lit', t: 'number' }; }
    case 'equality_expression': { const [l, r] = many(kids(n)); compared(at, n.children.find((x) => /^[=!]=/.test(x.type))?.type, l, r, n); return { k: 'lit', t: 'Boolean' }; }
    case 'comparison_expression': case 'conjunction_expression': case 'disjunction_expression': many(kids(n)); return { k: 'lit', t: 'Boolean' };
    case 'prefix_expression': { const e = expr(kids(n).at(-1), at); return /^!/.test(n.text) ? { k: 'lit', t: 'Boolean' } : e; }
    case 'string_literal': return text('String', kids(n).map((x) => { if (x.type === 'interpolated_expression') return many(kids(x)).at(-1) || null; if (x.type !== 'interpolated_identifier') return x.text; const e = { k: 'name', n: x.text.replace(/^\$/, ''), line: lineOf(x) }; at.fn.refs.push(e); return e; }));
    case 'collection_literal': return { k: 'seq', e: many(kids(n)).filter(Boolean) };
    case 'integer_literal': case 'long_literal': case 'hex_literal': case 'bin_literal': case 'unsigned_literal': return { k: 'lit', t: 'Int' };
    case 'real_literal': return { k: 'lit', t: 'Double' };
    case 'boolean_literal': return { k: 'lit', t: 'Boolean' };
    case 'character_literal': return { k: 'lit', t: 'Char' };
    case 'null_literal': return null;
    case 'modifiers': case 'annotation': case 'type_modifiers': return null;
    case 'class_declaration': case 'object_declaration': case 'function_declaration': case 'property_declaration': case 'for_statement': case 'while_statement': case 'do_while_statement': case 'assignment': case 'jump_expression': case 'statements': case 'control_structure_body': case 'type_alias': return visit(n, at);
    default: many(kids(n)); return null;
  }
}

// ---- what Kotlin means by these facts

const none = () => new Set();
const getter = (n) => (/^is[A-Z]/.test(n) ? n : `get${n[0].toUpperCase()}${n.slice(1)}`);
const BASIC = new Set(['Int', 'Long', 'Short', 'Byte', 'Char', 'Boolean', 'Float', 'Double', 'String', 'Unit', 'Nothing', 'Any', 'Number', 'CharSequence', 'UInt', 'ULong']);
const MAKES = new Set(['listOf', 'mutableListOf', 'arrayListOf', 'setOf', 'mutableSetOf', 'hashSetOf', 'linkedSetOf', 'arrayOf', 'sequenceOf', 'listOfNotNull', 'setOfNotNull', 'flowOf', 'persistentListOf']);
const ONE = new Set(['first', 'last', 'firstOrNull', 'lastOrNull', 'single', 'singleOrNull', 'find', 'findLast', 'get', 'getOrNull', 'getOrElse', 'elementAt', 'elementAtOrNull', 'random', 'randomOrNull', 'maxByOrNull', 'minByOrNull', 'maxBy', 'minBy', 'maxOrNull', 'minOrNull', 'removeAt', 'removeFirst', 'removeLast', 'removeFirstOrNull', 'removeLastOrNull', 'getOrPut', 'getOrDefault', 'getValue', 'await', 'next', 'poll', 'pop', 'peek', 'orElse', 'orElseThrow', 'orElseGet', 'reduce', 'put', 'remove', 'firstNotNullOf', 'getOrThrow', 'body', 'blockingGet', 'receive', 'getCompleted', 'component1', 'component2']);
const KEEP = new Set(['filter', 'filterNot', 'filterNotNull', 'filterIsInstance', 'sorted', 'sortedBy', 'sortedByDescending', 'sortedWith', 'sortedDescending', 'reversed', 'distinct', 'distinctBy', 'take', 'takeLast', 'takeWhile', 'drop', 'dropLast', 'dropWhile', 'toList', 'toMutableList', 'toSet', 'toMutableSet', 'asSequence', 'asIterable', 'asReversed', 'plus', 'minus', 'union', 'intersect', 'subtract', 'orEmpty', 'ifEmpty', 'onEach', 'shuffled', 'subList', 'toTypedArray', 'iterator', 'listIterator', 'toHashSet', 'stream', 'collect', 'flowOn', 'distinctUntilChanged', 'catch', 'onStart', 'toSortedSet', 'asFlow', 'stateIn', 'shareIn', 'slice', 'requireNoNulls', 'debounce', 'toCollection', 'filterTo', 'also', 'apply', 'takeIf', 'takeUnless']);
const MAPS = new Set(['map', 'mapNotNull', 'mapIndexed', 'flatMap', 'mapTo', 'mapNotNullTo', 'flatMapLatest', 'mapLatest', 'mapIndexedNotNull', 'flatMapConcat', 'transform', 'mapCatching', 'then']);
const LAST = new Set(['fold', 'mapIndexed', 'forEachIndexed', 'filterIndexed', 'onEachIndexed', 'mapIndexedNotNull', 'foldRight', 'mapValuesTo', 'reduceIndexed', 'scan', 'runningFold']);

export const policy = {
  ...java,
  declares: false,
  ctor: '<init>', implicitThis: true, methodsApart: true, overloads: true, shadow: true, operators: { '+': 'plus' }, index: ['get'], callable: 'invoke', iterate: [['iterator', 'next']],
  literal(a, t) { if (a.t === 'null') return true; if (t.k !== 't') return false; if (/^(Any|T)$/.test(t.n)) return true; if (a.t === 'number' || a.t === 'Int' || a.t === 'Double') return /^(Int|Long|Short|Byte|Float|Double|Number|UInt|ULong|int|long|float|double)$/.test(t.n); if (a.t === 'String') return /^(String|CharSequence)$/.test(t.n); return a.t === t.n || a.t.toLowerCase() === t.n; },
  basic: (t) => t.k === 't' && BASIC.has(t.n),

  open(r, mods) {
    java.open(r, mods);
    r.loose ||= new Map();   // package -> { name -> [module] }: functions, properties and aliases written outside any class
    r.extra ||= new Map();   // name -> extension functions
    for (const m of mods) {
      const p = r.loose.get(m.pkg) || new Map(); r.loose.set(m.pkg, p);
      const put = (n) => { if (typeof n !== 'string') return; if (!p.has(n)) p.set(n, []); if (!p.get(n).includes(m)) p.get(n).push(m); };
      for (const f of m.fns) if (!f.on) put(f.name);
      for (const b of m.binds) for (const n of [b.to].flat()) put(n);
      // Java reads a Kotlin property through its getter
      const seen = (c) => {
        for (const x of c.fields) if (/^[a-z]/.test(x.n) && !c.fns.some((y) => y.name === getter(x.n))) { const f = { name: getter(x.n), q: `${c.q}.${getter(x.n)}`, start: c.start, end: c.start, params: [], ret: x.t, returns: [], yields: [], fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [], is: { overload: true, implied: true } }; c.fns.push(f); r.owners.set(f, { kind: 'fn', mod: m, cls: c, up: null }); }
        c.classes.forEach(seen);
      };
      m.classes.forEach(seen);
      for (const f of m.ext) { if (!r.extra.has(f.name)) r.extra.set(f.name, []); r.extra.get(f.name).push(f); }
    }
  },
  siblings: (r, m) => [...new Set([...(r.loose?.get(m.pkg)?.values() || [])].flat())],

  loose(r, pkg, n) { const out = none(); for (const m of r.loose?.get(pkg)?.get(n) || []) for (const v of r.exported(m, n, true) || []) if (!(v.k === 'fn' && v.f.on)) out.add(v); return out; },
  importValue(r, i) {
    const c = r.types.get(i.from);
    if (c) return new Set([r.klass(c)]);
    const cut = i.from.lastIndexOf('.'), pre = i.from.slice(0, cut), n = i.from.slice(cut + 1), own = r.types.get(pre);
    return own ? new Set(r.member(r.klass(own), n)) : policy.loose(r, pre, n);
  },
  global(r, n, env) {
    const m = env.mod, near = policy.loose(r, m.pkg, n);
    if (near.size) return near;
    const out = java.global(r, n, env);
    if (out.size) return out;
    for (const w of m.wide) { for (const v of policy.loose(r, w.from, n)) out.add(v); const c = r.types.get(w.from); if (c && r.has(r.klass(c), n)) for (const v of r.member(r.klass(c), n)) out.add(v); }
    return out;
  },

  value(r, e, env) {
    // `this@Outer`
    if (e.k === 'outer') { for (let s = env.self; s;) { if (s.c.name === e.n) return new Set([s]); const o = r.owners.get(s.c); s = o?.cls ? r.inst(o.cls) : null; } return none(); }
    // `by viewModels()`, `by inject<Repo>()`: what the delegate holds
    if (e.k === 'held') { const out = none(); for (const v of r.expr(e.e, env)) if (v.k === 'of' && v.kind === 'wait') for (const x of v.s) out.add(x); else out.add(v); if (!out.size && e.e?.targs?.[0]) for (const v of r.type(e.e.targs[0], env)) out.add(v); return out; }
    return none();
  },

  /** `user.apply { save() }`, `with(repo) { ... }`, `html { ... }`: what the block runs as. */
  blockSelf(r, env) {
    const arg = env.fn.arg, f = arg?.call.f, up = env.up || r.env(env.mod);
    if (!f?.n) return [];
    if (/^(apply|run)$/.test(f.n)) return f.k === 'attr' ? r.expr(f.o, up) : up.self ? [up.self] : [];
    if (f.n === 'with' && f.k === 'name') return r.expr(arg.call.a[0], up);
    const out = [];
    for (const v of r.expr(f, up)) { const p = v.k === 'fn' ? v.f.params.filter((x) => !x.self)[arg.i] : null; if (p?.t?.recv) out.push(...r.type(p.t.recv, r.env(v.f, v.self))); }
    if (!out.length && f.k === 'attr') for (const x of policy.extension(r, f, up)) { const p = x.params[arg.i]; if (p?.t?.recv) out.push(...r.type(p.t.recv, r.env(x))); }
    return out;
  },

  /** What a block's parameter, or its `this`, is. */
  callback(r, v, n, i, arg) {
    if (/^(let|also|run|apply|takeIf|takeUnless|with|use)$/.test(n)) return i === 0 ? new Set([v]) : null;
    if (v.k !== 'of') return null;
    if (v.kind === 'map') { const it = arg.call.a[arg.i]?.fn; return it?.params.length === 2 ? (i === 1 ? v.s : null) : i === 0 ? new Set([r.tup([none(), v.s])]) : null; }
    return LAST.has(n) || n === 'associateWithTo' ? (i === 1 ? v.s : null) : n === 'reduce' || n === 'sortWith' || n === 'zipWithNext' ? v.s : i === 0 ? v.s : null;
  },

  /** Extension functions in reach whose receiver fits: `user.label()` for `fun User.label()`. */
  extension(r, e, env) {
    if (e.k !== 'attr') return [];
    // `user.name` on a Java class is its getName(), `user.name = x` its setName()
    if (!e.call) { const out = [], n = e.store ? `s${getter(e.n).replace(/^(is|get)/, 'et')}` : getter(e.n); for (const v of r.expr(e.o, env)) if (v.k === 'inst' && r.owners.get(v.c).mod.lang === 'java') for (const x of r.member(v, n)) if (x.k === 'fn') out.push(x.f); if (out.length) return out; }
    const l = r.extra?.get(e.n);
    if (!l) return [];
    const on = r.expr(e.o, env), m = env.mod;
    const near = l.filter((f) => { const o = r.owners.get(f).mod; return o === m || o.pkg === m.pkg || m.imports.some((i) => i.from === `${o.pkg}.${f.name}`) || m.wide.some((w) => w.from === o.pkg) || r.owners.get(f).cls; });
    const fits = (f) => {
      const t = f.on;
      if (f.tps?.includes(t?.n) || t?.n === 'Any') return true;
      if (!on.size) return e.o?.k === 'lit' ? t?.n === e.o.t : near.length === 1 && l.length === 1;
      for (const v of on) {
        if (v.k === 'of') { if (t?.k === v.kind) return true; continue; }
        if (v.k === 'inst') for (const w of r.type(t, r.env(f))) if (w.k === 'inst' && r.line(v).some((b) => b.c === w.c)) return true;
      }
      return false;
    };
    return near.filter(fits);
  },

  call(r, e, env) {
    const f = e.f, a = e.a, seq = (s) => new Set([r.of('seq', s)]);
    const back = () => { const s = none(); for (const x of a) if (x) for (const v of r.expr(x, env)) if (v.k === 'fn' || v.k === 'ret') for (const y of r.call(v)) s.add(y); return s; };
    if (f?.k === 'name' && !r.lookup(f.n, env, true).size) {
      if (/^(apply|also|takeIf|takeUnless)$/.test(f.n) && env.self) return new Set([env.self]);
      if (/^(let|run)$/.test(f.n) && env.self) return back();
      if (MAKES.has(f.n)) { const s = none(); for (const x of a) for (const v of r.expr(x, env)) s.add(v); if (!s.size && e.targs?.[0]) for (const v of r.type(e.targs[0], env)) s.add(v); return seq(s); }
      if (/^(mapOf|mutableMapOf|hashMapOf|linkedMapOf)$/.test(f.n)) { const s = none(); for (const x of a) for (const v of r.expr(x, env)) if (v.k === 'tup') for (const y of v.l[1] || []) s.add(y); if (!s.size && e.targs?.[1]) for (const v of r.type(e.targs[1], env)) s.add(v); return new Set([r.of('map', s)]); }
      if (/^(with|run|withContext|runBlocking|synchronized|coroutineScope|runCatching|remember|checkNotNull|requireNotNull|async|flow|sequence|lazy)$/.test(f.n)) { if (/NotNull$/.test(f.n)) return new Set(r.expr(a[0], env)); const s = back(); return /^(async|lazy|runCatching)$/.test(f.n) ? new Set([r.of('wait', s)]) : s; }
      if (/^(emptyList|emptySet|mutableStateOf|MutableStateFlow|MutableLiveData|inject|get|mock|mockk|spyk|koinInject|viewModel|hiltViewModel|viewModels|activityViewModels)$/.test(f.n)) { const s = none(); if (e.targs?.[0]) for (const v of r.type(e.targs[0], env)) s.add(v); for (const x of a) for (const v of r.expr(x, env)) if (v.k !== 'fn') s.add(v); return /^(empty|Mutable|mutable)/.test(f.n) ? seq(s) : s; }
      return null;
    }
    if (f?.k !== 'attr') return null;
    const n = f.n, out = none(); let hit = false;
    for (const v of r.expr(f.o, env)) {
      if (/^(let|run|with)$/.test(n)) { hit = true; for (const x of back()) out.add(x); continue; }
      if (/^(also|apply|takeIf|takeUnless|copy)$/.test(n) && !(v.k === 'inst' && r.has(v, n) && n !== 'copy')) { hit = true; out.add(v); continue; }
      if (v.k === 'class' && v.c.kind === 'enum') { if (n === 'values') { hit = true; out.add(r.of('seq', new Set([r.inst(v.c)]))); } else if (n === 'valueOf') { hit = true; out.add(r.inst(v.c)); } continue; }
      if (v.k === 'fn' && n === 'invoke') { hit = true; for (const x of r.call(v)) out.add(x); continue; }
      if (v.k !== 'of') continue;
      hit = true;
      if (n === 'mapValues') out.add(r.of('map', back()));
      else if (/^(groupBy)$/.test(n)) out.add(r.of('map', new Set([r.of('seq', v.s)]))); else if (/^(associateBy)$/.test(n)) out.add(r.of('map', v.s)); else if (/^(associateWith)$/.test(n)) out.add(r.of('map', back())); else if (/^(associate)$/.test(n)) { const s = none(); for (const x of back()) if (x.k === 'tup') for (const y of x.l[1] || []) s.add(y); out.add(r.of('map', s)); }
      else if (n === 'withIndex') out.add(r.of('seq', new Set([r.tup([none(), v.s])]))); else if (/^(partition)$/.test(n)) out.add(r.tup([new Set([v]), new Set([v])]));
      else if (MAPS.has(n)) { const s = none(); for (const x of back()) if (/^flat/.test(n) && x.k === 'of') for (const y of x.s) s.add(y); else s.add(x); out.add(r.of('seq', s)); }
      else if (KEEP.has(n)) { if (n === 'filterIsInstance' && e.targs?.[0]) out.add(r.of('seq', r.type(e.targs[0], env))); else out.add(v); }
      else if (/^(chunked|windowed)$/.test(n)) out.add(r.of('seq', new Set([v])));
      if (ONE.has(n)) for (const x of v.s) out.add(x);
    }
    if (hit) return out;
    // a repository's finders, and the rest Java's library gives back
    const known = java.call(r, e, env);
    if (known?.size) return known;
    // what an extension function gives back
    const more = policy.extension(r, f, env).filter((x) => x.is?.ext);
    if (!more.length || [...r.expr(f, env)].length) return null;
    for (const x of more) for (const y of r.call(r.func(x, null), e, env)) out.add(y);
    return out;
  },
};
