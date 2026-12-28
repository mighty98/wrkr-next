// Python files to facts, and what Python needs from the resolver.
import { posix } from 'node:path';
import { Built, inOrder, moved, which } from './which/python.mjs';
import { onlySometimes, returnsNothing } from './narrow.mjs';
import { compared, endOf, field, grammar, joined, keyed, kids, lineOf, named, text } from './parse.mjs';

export const extensions = ['.py'];

export async function read(path, source) { return (await grammar('python'))(source, (root) => moduleOf(root, path)); }

const SEQ = new Set(['list', 'List', 'Sequence', 'MutableSequence', 'set', 'Set', 'frozenset', 'FrozenSet', 'Collection', 'deque', 'Deque', 'Iterable', 'Iterator', 'AsyncIterable', 'AsyncIterator', 'Generator', 'AsyncGenerator', 'KeysView', 'ValuesView']);
const MAP = new Set(['dict', 'Dict', 'Mapping', 'MutableMapping', 'defaultdict', 'DefaultDict', 'OrderedDict']);
const FIRST = new Set(['Optional', 'Annotated', 'Final', 'ClassVar', 'Awaitable', 'Required', 'NotRequired', 'ContextManager', 'AbstractContextManager']);

function type(n) {
  if (!n) return null;
  switch (n.type) {
    case 'type': return type(kids(n)[0]);
    case 'identifier': return n.text === 'Self' ? { k: 'self' } : { k: 't', n: n.text, l: lineOf(n) };
    case 'attribute': return n.text.endsWith('.Self') ? { k: 'self' } : { k: 't', n: n.text.replace(/\s/g, ''), l: lineOf(n) };
    case 'binary_operator': return { k: 'or', t: [type(field(n, 'left')), type(field(n, 'right'))] };
    case 'union_type': return { k: 'or', t: kids(n).map(type) };
    case 'string': return quoted(n);
    case 'generic_type': { const [h, args] = kids(n); return generic(h.text, kids(args).map(type), lineOf(n)); }
    case 'subscript': return generic(field(n, 'value').text, kids(n).slice(1).map(type), lineOf(n));
    case 'list': return { k: 'tup', t: kids(n).map(type) };
    default: return null;
  }
}

function generic(head, args, l) {
  const h = head.split('.').pop();
  if (h === 'Union') return { k: 'or', t: args };
  if (FIRST.has(h)) return h === 'NotRequired' && args[0] ? { ...args[0], opt: true } : args[0];
  if (h === 'type' || h === 'Type') return { k: 'class', t: args[0] };
  if (SEQ.has(h)) return { k: 'seq', t: args[0] };
  if (MAP.has(h)) return { k: 'map', t: args.at(-1) };
  if (h === 'tuple' || h === 'Tuple') return args.length === 2 && !args[1] ? { k: 'seq', t: args[0] } : { k: 'tup', t: args };
  if (h === 'Callable') return { k: 'fn', p: args[0]?.k === 'tup' ? args[0].t : null, r: args.at(-1) };
  return { k: 't', n: head.replace(/\s/g, ''), a: args, l };
}

/** A quoted annotation ("Client | None"): names, dots, brackets and bars. */
function quoted(n) {
  const src = n.text.replace(/^[a-zA-Z]*("""|'''|"|')|("""|'''|"|')$/g, '');
  const toks = src.match(/[\w.]+|[[\],|]/g) || [];
  let i = 0;
  const list = () => { const args = []; i++; while (i < toks.length && toks[i] !== ']') { args.push(either()); if (toks[i] === ',') i++; } i++; return args; };
  const one = () => {
    if (toks[i] === '[') return { k: 'tup', t: list() };
    const name = toks[i++];
    if (!name || !/^[\w.]+$/.test(name)) return null;
    if (toks[i] === '[') return generic(name, list());
    return name === 'Self' ? { k: 'self' } : { k: 't', n: name };
  };
  const either = () => { const l = [one()]; while (toks[i] === '|') { i++; l.push(one()); } return l.length > 1 ? { k: 'or', t: l } : l[0]; };
  return either();
}

function moduleOf(root, path) {
  const mod = { path, lang: 'python', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], stars: [], names: [] };
  walk(root, { mod, fn: mod, scope: mod, cls: null, q: '' });
  return mod;
}

function walk(n, at) { for (const c of kids(n)) visit(c, at); }

/** One statement, into the function it belongs to. */
function visit(n, at) {
  switch (n.type) {
    case 'decorated_definition': return define(field(n, 'definition'), at, kids(n).filter((c) => c.type === 'decorator'), n);
    case 'function_definition': case 'class_definition': return define(n, at, [], n);
    case 'import_statement': case 'import_from_statement': case 'future_import_statement': return imports(n, at);
    case 'assignment': {
      const right = field(n, 'right'), t = field(n, 'type'), e = right && expr(right, at);
      return store(field(n, 'left'), t ? { k: 'join', of: [{ k: 'type', t: type(t) }, ...(e ? [{ k: 'fallback', e }] : [])] } : { k: 'expr', e }, at);
    }
    case 'augmented_assignment': {
      const left = field(n, 'left'), l = expr(left, at), r = expr(field(n, 'right'), at), more = field(n, 'operator')?.text === '+=' && joined(l, r);
      if (more && left.type === 'identifier') at.fn.binds.push({ to: left.text, v: { k: 'expr', e: more } });
      if (left.type === 'identifier') { if (field(n, 'operator')?.text === '|=') (at.fn.puts ||= []).push({ o: l, e: null, line: lineOf(n) }); }   // `body |= more`
      else putting(l, { e: more || null }, lineOf(n), at);
      return undefined;
    }
    case 'for_statement': {
      store(field(n, 'left'), { k: 'elem', e: expr(field(n, 'right'), at) }, at);
      visit(field(n, 'body'), at);
      if (field(n, 'alternative')) visit(field(n, 'alternative'), at);
      return undefined;
    }
    case 'with_item': {
      const v = field(n, 'value') || kids(n)[0];
      if (v.type !== 'as_pattern') { expr(v, at); return undefined; }
      const [e, t] = kids(v);
      return store(kids(t)[0] || t, { k: 'enter', e: expr(e, at) }, at);
    }
    case 'except_clause': case 'except_group_clause':
      for (const c of kids(n)) {
        if (c.type !== 'as_pattern') { visit(c, at); continue; }
        const [x, t] = kids(c);
        store(kids(t)[0] || t, { k: 'raise', e: expr(x, at) }, at);
      }
      return undefined;
    case 'return_statement': { const e = kids(n)[0] && expr(kids(n)[0], at); if (e) at.fn.returns?.push(returnsNothing(n, 'python') ? { k: 'lit', t: 'null' } : e); return undefined; }
    case 'global_statement': case 'nonlocal_statement': for (const x of kids(n)) (at.fn.outer ||= new Set()).add(x.text); return undefined;
    case 'pass_statement': case 'break_statement': case 'continue_statement':
    case 'type_alias_statement': case 'case_pattern': return undefined;
    // what is taken in here may fail, or never runs: nobody can say of it that it breaks
    case 'try_statement': return walk(n, { ...at, soft: true });
    case 'if_statement': if (/^(typing\.)?TYPE_CHECKING$/.test(field(n, 'condition')?.text)) return walk(n, { ...at, soft: true }); return walk(n, at);
    case 'delete_statement': for (const c of kids(n).flatMap((x) => (x.type === 'expression_list' ? kids(x) : [x]))) putting(expr(c, at), { e: null, gone: true }, lineOf(c), at); return undefined;   // `del body["x"]`
    case 'block': case 'module': case 'expression_statement': case 'elif_clause': case 'else_clause': case 'while_statement':
    case 'finally_clause': case 'with_statement': case 'with_clause': case 'match_statement': case 'case_clause':
    case 'raise_statement': case 'assert_statement': return walk(n, at);
    default: expr(n, at); return undefined;
  }
}

const blank = (name, q, n, whole) => ({ name, q, start: lineOf(whole), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });

function define(n, at, decorators, whole) {
  const name = field(n, 'name').text, q = at.q + name;
  const decs = decorators.map((d) => kids(d)[0]).filter(Boolean);
  if (n.type === 'class_definition') return defineClass(n, at, decs, blank(name, q, n, whole));
  const f = { ...blank(name, q, n, whole), params: [], ret: type(field(n, 'return_type')), returns: [], yields: [], is: {} };
  for (const d of decs) {
    const s = d.text.replace(/\(.*$/s, '').split('.').pop();
    if (s === 'staticmethod') f.is.static = true;
    else if (s === 'classmethod') f.is.classm = true;
    else if (s === 'property' || s === 'cached_property') f.is.prop = true;
    else if (s === 'setter' || s === 'deleter') f.is.setter = true;
    else if (s === 'overload') f.is.overload = true;
    else if (s === 'contextmanager' || s === 'asynccontextmanager') f.is.ctx = true;
  }
  if (n.child(0)?.type === 'async') f.is.async = true;
  const method = at.cls && at.scope === at.cls;
  if (method && name === '__init__') f.is.ctor = true;
  if (whole.parent?.type !== 'block' || !/^class_definition$/.test(whole.parent.parent?.type || '')) f.maybe = true;
  if (method && name === '__new__') f.is.classm = true;
  const own = { fn: f, scope: f, cls: at.cls, q: q + '.' };
  // `@name` calls name with the function
  for (const d of decs) { const e = expr(d, own); if (e?.k === 'name' || e?.k === 'attr') { e.call = true; e.args = [null]; } }
  // a decorator may change what the function takes
  if (decs.some((d) => !/^(\w+\.)*(staticmethod|classmethod|property|abstractmethod|override|final|cached_property|overload|typing\.override)$/.test(d.text.replace(/^@/, '').trim()))) f.is.wrapped = true;
  let first = true, only = false;
  for (const p of field(n, 'parameters').children) {
    if (p.type === 'keyword_separator' || p.type === '*') { only = true; continue; }
    if (!named(p) || p.type === 'comment') continue;
    let id = p, t = null, d = null, rest = null;
    if (p.type === 'typed_parameter') { id = kids(p)[0]; t = type(field(p, 'type')); }
    else if (p.type === 'default_parameter' || p.type === 'typed_default_parameter') { id = field(p, 'name'); t = type(field(p, 'type')); d = expr(field(p, 'value'), at); }
    if (id?.type === 'list_splat_pattern') { rest = 'seq'; id = kids(id)[0]; } else if (id?.type === 'dictionary_splat_pattern') { rest = 'map'; id = kids(id)[0]; }
    if (id?.type !== 'identifier') continue;
    const x = { n: id.text, t, d, rest, opt: /default_parameter$/.test(p.type), ...(only && !rest ? { only: true } : {}) };
    if (rest === 'seq') only = true;
    if (first && method && !f.is.static) { x.self = f.is.classm ? 'class' : 'inst'; f.me = id.text; }
    first = false;
    f.params.push(x);
  }
  at.scope.fns.push(f);
  walk(field(n, 'body'), own);
  return undefined;
}

function defineClass(n, at, decs, base) {
  const c = { ...base, bases: [], tps: [], fields: [] };
  for (const a of field(n, 'superclasses') ? kids(field(n, 'superclasses')) : []) {
    if (a.type === 'keyword_argument') { expr(field(a, 'value'), at); (c.kw ||= {})[field(a, 'name').text] = field(a, 'value').text; continue; }
    const t = type(a), e = expr(a, at);
    // Generic[T], Protocol[T], Base[T]: capital names in the brackets are this class's type parameters
    for (const x of a.type === 'subscript' ? kids(a).slice(1) : []) if (/^_?[A-Z]\w{0,20}$/.test(x.text) && (/(Generic|Protocol)\s*\[/.test(a.text) || /^_?[A-Z]{1,3}\d?$|T$|_co$/.test(x.text)) && !c.tps.includes(x.text)) c.tps.push(x.text);
    c.bases.push(t || { k: 'of', e });
  }
  for (const d of decs) expr(d, at);
  if (decs.length) c.marked = true;
  at.scope.classes.push(c);
  walk(field(n, 'body'), { fn: c, scope: c, cls: c, q: base.q + '.' });
  for (const b of c.binds) if (typeof b.to === 'string') c.fields.push({ n: b.to, e: b.v, t: null, line: b.line });
  c.binds = [];
}

/** Something is put into a field (`gone`: the field is taken out): of an object by a name, or one whose name is worked out. */
function putting(to, what, line, at) { if (to?.k === 'attr' || to?.k === 'sub') (at.fn.puts ||= []).push({ o: to.o, key: to.k === 'attr' ? to.n : to.key, ...what, line }); }
/** `x = value`, `self.x = value`, `a, b = value`. */
function store(n, v, at) {
  switch (n.type) {
    case 'identifier': if (at.fn === at.mod && !at.mod.names.some((x) => x.name === n.text)) at.mod.names.push({ name: n.text, q: n.text, start: lineOf(n), end: endOf(n.parent || n), kind: 'value' }); at.fn.binds.push({ to: n.text, v: at.fn.outer?.has(n.text) ? { ...v, set: true } : v, ...(at.scope === at.cls ? { line: lineOf(n) } : {}) }); return undefined;
    case 'attribute': {
      const o = field(n, 'object'), name = field(n, 'attribute').text;
      if (at.cls && o.type === 'identifier' && at.fn.me === o.text) at.cls.fields.push({ n: name, e: v, t: null, fn: at.fn });
      const to = { k: 'attr', o: expr(o, at), n: name, line: lineOf(n), store: true };
      at.fn.refs.push(to);
      if (v.k === 'expr' && v.e && at.fn.me !== o.text) (at.fn.stores ||= []).push({ to, e: v.e });
      return undefined;
    }
    case 'pattern_list': case 'tuple_pattern': case 'list_pattern': case 'tuple': case 'list':
      kids(n).forEach((x, i) => store(x, { k: 'item', i, of: v }, at)); return undefined;
    case 'parenthesized_expression': case 'list_splat_pattern': case 'as_pattern_target': return store(kids(n)[0], v, at);
    case 'subscript': { const e = expr(n, at); if (e.key !== undefined) Object.assign(e, { set: true, ...(v.k === 'expr' ? { gives: v.e } : {}) }); else if (e.i === null) putting(e, { e: v.k === 'expr' ? v.e : null }, lineOf(n), at); return undefined; }   // `body["x"] = 1`, `body[key] = 1`
    default: expr(n, at); return undefined;
  }
}

function expr(n, at) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at)).filter(Boolean);
  switch (n.type) {
    case 'identifier': { const e = { k: 'name', n: n.text, line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'attribute': { const a = field(n, 'attribute'), e = { k: 'attr', o: expr(field(n, 'object'), at), n: a.text, line: lineOf(a) }; at.fn.refs.push(e); return e; }
    case 'call': return callOf(n, at);
    case 'subscript': {
      const [o, ...i] = kids(n), e = { k: 'sub', o: expr(o, at), i: null };
      for (const x of i) { if (x.type === 'slice') { e.i = 'slice'; many(kids(x)); } else { if (/^-?\d+$/.test(x.text)) e.i = Number(x.text); keyed(e, expr(x, at), lineOf(x), at); } }
      if (e.key !== undefined && onlySometimes(n)) e.maybe = true;
      return e;
    }
    case 'await': return { k: 'wait', e: expr(kids(n)[0], at) };
    case 'list': case 'set': return { k: 'seq', e: many(kids(n)) };
    case 'tuple': case 'expression_list': return { k: 'tup', e: kids(n).map((x) => expr(x, at)) };
    case 'dictionary': { const keys = []; return { k: 'map', e: kids(n).map((p) => { if (p.type !== 'pair') { keys.push(null); return expr(p, at); } keys.push(expr(field(p, 'key'), at)?.v ?? null); return expr(field(p, 'value'), at); }), keys }; }
    case 'list_comprehension': case 'set_comprehension': case 'generator_expression': case 'dictionary_comprehension': {
      const [body, ...clauses] = kids(n);
      for (const c of clauses) { if (c.type === 'for_in_clause') store(field(c, 'left'), { k: 'elem', e: expr(field(c, 'right'), at) }, at); else many(kids(c)); }
      if (body.type === 'pair') { expr(field(body, 'key'), at); return { k: 'map', e: [expr(field(body, 'value'), at)] }; }
      return { k: 'seq', e: [expr(body, at)] };
    }
    case 'conditional_expression': { const [a, c, b] = kids(n); expr(c, at); return { k: 'any', e: many([a, b]) }; }
    case 'boolean_operator': return { k: 'any', e: many([field(n, 'left'), field(n, 'right')]) };
    case 'binary_operator': {
      const op = field(n, 'operator').text, l = expr(field(n, 'left'), at), r = expr(field(n, 'right'), at);
      return (op === '%' ? filled(l, /%(?:\((\w+)\))?[-+ #0]*[\d.]*[a-zA-Z]/, r?.k === 'tup' ? r.e : [r]) : op === '+' && joined(l, r)) || { k: 'bin', op, l, r };
    }
    case 'named_expression': { const e = expr(field(n, 'value'), at); store(field(n, 'name'), { k: 'expr', e }, at); return e; }
    case 'parenthesized_expression': case 'list_splat': case 'dictionary_splat': case 'as_pattern': return expr(kids(n)[0], at);
    case 'lambda': return lambdaOf(n, at);
    case 'yield': {
      const e = kids(n)[0] && expr(kids(n)[0], at);
      if (at.fn.is) { at.fn.is.gen = true; if (e) at.fn.yields.push(n.child(1)?.type === 'from' ? { k: 'sub', o: e, i: null } : e); }
      return null;
    }
    case 'string': case 'concatenated_string': return text('str', written(n, at));
    case 'integer': case 'float': case 'true': case 'false': case 'none': return { k: 'lit', t: n.type };
    case 'comparison_operator': { const l = kids(n).map((x) => expr(x, at)), ops = n.children.filter((x) => !kids(n).some((y) => y.id === x.id)).map((x) => x.text); for (let i = 0; i + 1 < l.length; i++) compared(at, l.length === 2 ? ops.join(' ') : ops[i], l[i], l[i + 1], n); return { k: 'lit', t: 'bool' }; }
    case 'not_operator': case 'unary_operator': many(kids(n)); return { k: 'lit', t: 'bool' };
    case 'keyword_argument': return expr(field(n, 'value'), at);
    case 'type': return null;
    case 'assignment': visit(n, at); return null;
    default: many(kids(n)); return null;
  }
}

/** The parts of a string, or of several written side by side. */
function written(n, at) {
  return kids(n).flatMap((c) => (c.type === 'string' ? written(c, at) : c.type === 'interpolation' ? [kids(c)[0] ? expr(kids(c)[0], at) : null] : c.type === 'string_content' || c.type === 'escape_sequence' ? [c.text] : []));
}
/** `"/orders/%s" % id`, `"/orders/{}".format(id)`: the values in their places, by position or by name. */
function filled(l, hole, a, kw = {}) {
  if (l?.k !== 'lit' || l.v === undefined) return null;
  const parts = [];
  let left = l.v, i = 0;
  for (let m; (m = hole.exec(left)); left = left.slice(m.index + m[0].length)) parts.push(left.slice(0, m.index), (/^\d+$/.test(m[1]) ? a[+m[1]] : m[1] ? kw[m[1]] : a[i++]) ?? null);
  return text('str', [...parts, left]);
}

function callOf(n, at) {
  const fn = field(n, 'function'), args = field(n, 'arguments');
  if (fn.text === 'super') return { k: 'super' };
  const f = expr(fn, at), e = { k: 'call', f, a: [], kw: {}, line: lineOf(n) };
  if (f) { f.call = true; f.args = e.a; f.kw = e.kw; }
  for (const a of args.type === 'generator_expression' ? [args] : kids(args)) {
    if (a.type === 'keyword_argument') { e.kw[field(a, 'name').text] = expr(field(a, 'value'), at); continue; }
    if (/_splat$/.test(a.type)) { e.a.rest = true; if (a.type === 'list_splat') e.a.sure ??= e.a.length; else (e.more ||= []).push(e.a.length); }
    const x = expr(a, at);
    if (x?.k === 'fn') x.fn.arg = { call: e, i: e.a.length };
    e.a.push(x);
  }
  // which arguments keep their place: those before `*args`; `**options` moves none of them
  if (e.a.rest) { e.a.sure ??= e.a.length; if (e.more) { e.a.sure = Math.min(e.a.sure, ...e.more); delete e.more; } }
  return (f?.k === 'attr' && f.n === 'format' && !e.a.rest && filled(f.o, /\{(\w*)[^{}]*\}/, e.a, e.kw)) || e;
}

function lambdaOf(n, at) {
  const f = { ...blank('', at.q + '<lambda>', n, n), params: [], returns: [], yields: [], is: { lambda: true } };
  for (const p of field(n, 'parameters') ? kids(field(n, 'parameters')) : []) {
    const byDefault = p.type === 'default_parameter';
    f.params.push({ n: (byDefault ? field(p, 'name') : p).text.replace(/^\*+/, ''), d: byDefault ? expr(field(p, 'value'), at) : null });
  }
  at.fn.lambdas.push(f);
  f.returns.push(expr(field(n, 'body'), { ...at, fn: f, scope: f }));
  return { k: 'fn', fn: f };
}

function imports(n, at) {
  const list = at.fn.imports;
  if (n.type === 'import_statement') {
    for (const c of kids(n)) {
      if (c.type === 'aliased_import') list.push({ as: field(c, 'alias').text, from: field(c, 'name').text, name: '*' });
      else { list.push({ as: c.text.split('.')[0], from: c.text.split('.')[0], name: '*' }); }
    }
    return;
  }
  const from = field(n, 'module_name');
  if (!from) return;
  for (const c of kids(n)) {
    if (c.id === from.id) continue;
    if (c.type === 'wildcard_import') { at.scope.stars?.push({ from: from.text }); continue; }
    const renamed = c.type === 'aliased_import';
    if (!renamed && c.type !== 'dotted_name') continue;   // a comment, or the end of a line that goes on in the next
    list.push({ as: (renamed ? field(c, 'alias') : c).text, from: from.text, name: (renamed ? field(c, 'name') : c).text, line: lineOf(c), ...(at.soft ? { soft: true } : {}) });
  }
}

// ---- what Python means by these facts

const CONTAINER = { pop: 'one', get: 'one', popleft: 'one', setdefault: 'one', copy: 'self', values: 'seq', items: 'pairs' };
const none = () => new Set();
/** Those of these files that are open; `lack` is one that is there and is not. */
function files(r, paths) {
  const out = [];
  for (const p of paths) { const m = r.file(p); if (m) out.push(m); else if (r.known?.has(p)) out.lack = p; }
  return out;
}

export const policy = {
  lastWins: true,
  ctor: '__init__', callable: '__call__', enter: ['__enter__', '__aenter__'], index: ['__getitem__'],
  iterate: [['__iter__', '__next__'], ['__aiter__', '__anext__']],
  operators: { '+': '__add__', '-': '__sub__', '*': '__mul__', '/': '__truediv__', '|': '__or__', '&': '__and__', '%': '__mod__', '//': '__floordiv__', '@': '__matmul__' },

  open(r, mods, config) {
    r.dotted = new Map();   // `app.views` -> the paths of files that can be it
    r.meant = new Map();   // (what `which` found)
    const all = r.known ? [...r.known.keys()].filter((p) => p.endsWith('.py')) : mods.map((m) => m.path), has = (p) => (r.known || r.mods).has(p);
    r.built = new Built(config, all);
    for (const path of all) {
      const parts = path.replace(/\.py$/, '').replace(/\/__init__$/, '').split('/');
      // a source root is a folder that is not itself a package: `import jwt` inside app/utils is not app/utils/jwt.py
      for (let i = 0; i < parts.length; i++) { if (i && has(`${path.split('/').slice(0, i).join('/')}/__init__.py`)) continue; const k = parts.slice(i).join('.'); if (!r.dotted.has(k)) r.dotted.set(k, []); r.dotted.get(k).push(path); }
    }
  },

  /** `from ..a import b`, `import a.b`: a module by its dotted name, from any source root. `lack`: a file that can be it, is there and is not open. */
  module(r, i, from) {
    const dots = /^\.*/.exec(i.from)[0].length, rest = i.from.slice(dots);
    if (dots) {
      let dir = posix.dirname(from.path);
      for (let k = 1; k < dots; k++) dir = posix.dirname(dir);
      const at = rest ? posix.join(dir, rest.replaceAll('.', '/')) : dir;
      const there = inOrder(at).map((p) => posix.normalize(p)).find((p) => r.file(p) || r.known?.has(p));
      return there ? files(r, [there]) : [];
    }
    const all = r.dotted.get(rest);
    if (!all) return [];
    const { path, unsure, more } = which(all, rest, from.path, r);
    return Object.assign(files(r, [path]), { unsure, more });
  },
  /** Why an address may lead elsewhere than `module` says, or null. */
  doubt(r, to, i, path, files) { return to.unsure || (to.more ? moved(files) : null); },

  /** `from package import module`. */
  importFallback(r, i, from) { return this.inside(r, i, from).map((m) => r.mod(m)); },
  inside(r, i, from) { return this.module(r, { from: /^\.+$/.test(i.from) ? i.from + i.name : `${i.from}.${i.name}` }, from); },
  submodule(r, m, n) {
    if (!/(^|\/)__init__\.py$/.test(m.path)) return null;
    const dir = posix.dirname(m.path), at = r.file(posix.join(dir, `${n}.py`)) || r.file(posix.join(dir, n, '__init__.py'));
    return at ? new Set([r.mod(at)]) : null;
  },

  /** A TypeVar's bound, or a name given to a union. */
  type(r, t, env) {
    if (t.n.includes('.')) return null;
    let mod = env.mod, b = r.table(mod).get(t.n)?.[0];
    for (let hops = 0; b?.k === 'import' && hops < 5; hops++) { const m = this.module(r, b.i, mod)[0], n = b.i.name; if (!m) return null; mod = m; b = r.table(m).get(n)?.[0]; }
    const e = b?.k === 'expr' ? b.e : b?.k === 'join' ? b.of.find((x) => x.k === 'fallback')?.e : null;
    if (e?.k === 'call' && /TypeVar$/.test(e.f?.n || '')) return e.kw.bound ? r.asType(e.kw.bound, r.env(mod)) : none();
    if ((e?.k === 'bin' && e.op === '|') || e?.k === 'sub') return r.asType(e, r.env(mod));
    return null;
  },

  /** Built-in functions and container methods that values pass through. */
  call(r, e, env) {
    const f = e.f, a = e.a, of = (x) => r.expr(x, env), seq = (s) => new Set([r.of('seq', s)]);
    if (f?.k === 'name') {
      switch (f.n) {
        case 'cast': return a[1] ? r.asType(a[0], env) : null;
        case 'type': return a.length === 1 ? new Set([...of(a[0])].filter((v) => v.k === 'inst').map((v) => r.klass(v.c, v.args))) : null;
        case 'getattr': return a.length === 3 ? of(a[2]) : null;
        case 'list': case 'sorted': case 'reversed': case 'tuple': case 'set': case 'iter': case 'frozenset': return a.length ? seq(r.elem(of(a[0]))) : null;
        case 'filter': return a.length > 1 ? seq(r.elem(of(a[1]))) : null;
        case 'next': return a.length ? r.elem(of(a[0])) : null;
        case 'min': case 'max': return a.length > 1 ? new Set(a.flatMap((x) => [...of(x)])) : a.length ? r.elem(of(a[0])) : null;
        case 'enumerate': return a.length ? seq(new Set([r.tup([none(), r.elem(of(a[0]))])])) : null;
        case 'zip': return seq(new Set([r.tup(a.map((x) => r.elem(of(x))))]));
        case 'map': return a.length > 1 ? seq(new Set([...of(a[0])].flatMap((v) => [...r.call(v)]))) : null;
        default: return null;
      }
    }
    if (f?.k !== 'attr') return null;
    if (f.n === 'cast' && (f.o?.n === 't' || f.o?.n === 'typing')) return a[0] ? r.asType(a[0], env) : null;
    const how = Object.hasOwn(CONTAINER, f.n) && CONTAINER[f.n];
    if (!how) return null;
    const out = none();
    let hit = false;
    for (const v of of(f.o)) {
      if (v.k !== 'of' || (v.kind === 'box' && how !== 'one')) continue;
      hit = true;
      if (how === 'one') for (const x of v.s) out.add(x);
      else out.add(how === 'self' ? v : r.of('seq', how === 'seq' ? v.s : new Set([r.tup([none(), v.s])])));
    }
    return hit ? out : null;
  },
};
