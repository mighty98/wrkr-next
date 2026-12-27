// Java files to facts, and what Java needs from the resolver.
import { compared, endOf, field, grammar, joined, kids, lineOf, noted, text } from './parse.mjs';

export const extensions = ['.java'];

export async function read(path, text) { return (await grammar('java'))(text, (root) => moduleOf(root, path)); }

const SEQ = new Set(['List', 'ArrayList', 'LinkedList', 'Set', 'HashSet', 'LinkedHashSet', 'TreeSet', 'SortedSet', 'NavigableSet', 'Collection', 'Iterable', 'Iterator', 'ListIterator', 'Queue', 'Deque', 'ArrayDeque', 'PriorityQueue', 'BlockingQueue', 'LinkedBlockingQueue', 'ConcurrentLinkedQueue', 'CopyOnWriteArrayList', 'Vector', 'Stack', 'Stream', 'Optional', 'Enumeration', 'Page', 'Slice', 'EnumSet', 'ImmutableList', 'ImmutableSet', 'Flux', 'Multi', 'Streamable']);
const MAP = new Set(['Map', 'HashMap', 'LinkedHashMap', 'TreeMap', 'SortedMap', 'NavigableMap', 'ConcurrentMap', 'ConcurrentHashMap', 'EnumMap', 'WeakHashMap', 'IdentityHashMap', 'Hashtable', 'ImmutableMap']);
const WAIT = new Set(['CompletableFuture', 'Future', 'CompletionStage', 'Mono', 'Uni', 'Callable', 'Supplier', 'Provider', 'ObjectProvider', 'Instance', 'ThreadLocal', 'AtomicReference', 'WeakReference', 'SoftReference', 'ResponseEntity', 'Lazy']);

function type(n) {
  if (!n) return null;
  switch (n.type) {
    case 'type_identifier': case 'identifier': return n.text === 'var' ? null : { k: 't', n: n.text, l: lineOf(n) };
    case 'scoped_type_identifier': case 'scoped_identifier': return { k: 't', n: n.text.replace(/@\w+(\([^)]*\))?\s*/g, '').replace(/\s/g, ''), l: lineOf(n) };
    case 'generic_type': {
      const [h, args] = kids(n), a = (args ? kids(args) : []).map(type), name = h.text.replace(/\s/g, ''), last = name.split('.').pop();
      if (last === 'Entry') return { k: 'tup', t: [a[0], a[1]] };
      const known = SEQ.has(last) ? { k: 'seq', t: a[0] } : MAP.has(last) ? { k: 'map', t: a.at(-1) } : WAIT.has(last) ? { k: 'wait', t: a[0] } : last === 'Class' ? { k: 'class', t: a[0] } : null;
      return known ? { ...known, as: { k: 't', n: name, a, l: lineOf(n) } } : { k: 't', n: name, a, l: lineOf(n) };
    }
    case 'array_type': return { k: 'seq', t: type(field(n, 'element')) };
    case 'wildcard': case 'annotated_type': return type(kids(n).filter((x) => !/annotation$/.test(x.type)).at(-1));
    case 'catch_type': return { k: 'or', t: kids(n).map(type) };
    case 'integral_type': case 'floating_point_type': case 'boolean_type': return { k: 't', n: n.text };
    default: return null;
  }
}

const blank = (name, q, n) => ({ name, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });
let anon = 0;

function moduleOf(root, path) {
  const mod = { path, lang: 'java', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], pkg: '', wide: [] };
  const at = { mod, fn: mod, scope: mod, cls: null, q: '' };
  for (const n of kids(root)) {
    if (n.type === 'package_declaration') mod.pkg = kids(n).filter((x) => /identifier$/.test(x.type)).at(-1).text;
    else if (n.type === 'import_declaration') {
      const name = kids(n).find((x) => /identifier$/.test(x.type)).text, all = kids(n).some((x) => x.type === 'asterisk'), fixed = /^import\s+static\b/.test(n.text);
      if (all) mod.wide.push({ from: name, fixed });
      else mod.imports.push({ as: name.split('.').pop(), from: name, name: fixed ? 'member' : 'class' });
    } else visit(n, at);
  }
  return mod;
}

const TYPES = new Set(['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration', 'annotation_type_declaration']);
const marks = (n) => { const m = kids(n).find((x) => x.type === 'modifiers'); return { text: m ? m.text : '', notes: m ? kids(m).filter((x) => /annotation$/.test(x.type)).map((x) => field(x, 'name').text.split('.').pop()) : [] }; };
const notesOf = (n) => { const m = kids(n).find((x) => x.type === 'modifiers'); return m ? kids(m).filter((x) => /annotation$/.test(x.type)) : []; };
function typeParams(n, x) {
  x.tps = []; x.bounds = [];
  const tps = field(n, 'type_parameters') || kids(n).find((c) => c.type === 'type_parameters');
  for (const p of tps ? kids(tps) : []) { x.tps.push(kids(p).find((c) => /identifier$/.test(c.type)).text); const b = kids(p).find((c) => c.type === 'type_bound'); x.bounds.push(b ? { k: 'or', t: kids(b).map(type) } : null); }
}

function classOf(n, at) {
  const name = field(n, 'name').text, c = { ...blank(name, at.q + name, n), bases: [], fields: [], kind: n.type.split('_')[0], static: / ?static /.test(` ${marks(n).text} `), ...noted(notesOf(n)) };
  typeParams(n, c);
  const sup = field(n, 'superclass');
  if (sup) c.bases.push(...kids(sup).map(type));
  for (const h of kids(n)) if (h.type === 'super_interfaces' || h.type === 'extends_interfaces') for (const l of kids(h)) c.bases.push(...(l.type === 'type_list' || l.type === 'interface_type_list' ? kids(l).map(type) : [type(l)]));
  at.scope.classes.push(c);
  const own = { ...at, fn: c, scope: c, cls: c, q: c.q + '.' };
  annotations(n, own);
  if (c.kind === 'record') for (const p of kids(field(n, 'parameters'))) {
    const t = type(field(p, 'type')), id = field(p, 'name')?.text;
    if (!id) continue;
    c.fields.push({ n: id, t, e: null });
    c.fns.push(implied(id, c, p, t));
  }
  // the constructor a record has without a word: it takes each of its fields
  if (c.kind === 'record') { const f = implied('<init>', c, n, null); f.is.ctor = true; c.fns.push(f); }
  body(field(n, 'body'), own);
  const notes = marks(n).notes, all = notes.some((x) => ['Data', 'Value', 'Getter'].includes(x));
  for (const f of c.fields) if (f.t && (all || f.notes?.includes('Getter')) && !f.static) for (const g of [`get${f.n[0].toUpperCase()}${f.n.slice(1)}`, `is${f.n[0].toUpperCase()}${f.n.slice(1)}`]) if (!c.fns.some((x) => x.name === g)) c.fns.push(implied(g, c, n, f.t));
  return c;
}
/** A method the compiler or Lombok writes: it has a type but no code of its own to point at. */
const implied = (name, c, n, ret) => ({ ...blank(name, `${c.q}.${name}`, n), params: [], ret, returns: [], yields: [], is: { overload: true, implied: true } });

function body(n, at) {
  for (const m of n ? kids(n) : []) {
    if (TYPES.has(m.type)) classOf(m, at);
    else if (m.type === 'method_declaration' || m.type === 'constructor_declaration' || m.type === 'compact_constructor_declaration') method(m, at);
    else if (m.type === 'annotation_type_element_declaration') at.cls.fns.push({ ...blank(field(m, 'name').text, at.q + field(m, 'name').text, m), params: [], ret: type(field(m, 'type')), returns: [], yields: [], is: { abstract: true } });
    else if (m.type === 'field_declaration' || m.type === 'constant_declaration') {
      const t = type(field(m, 'type')), { text, notes } = marks(m);
      annotations(m, at);
      for (const d of kids(m)) if (d.type === 'variable_declarator') {
        const v = field(d, 'value'), e = v && expr(v, at, t);
        at.cls.fields.push({ n: field(d, 'name').text, t: field(d, 'dimensions') ? { k: 'seq', t } : t, e: e ? { k: 'expr', e } : null, static: /\bstatic\b/.test(text), notes, ...noted(notesOf(m)) });
      }
    } else if (m.type === 'enum_constant') {
      const name = field(m, 'name').text, args = field(m, 'arguments'), inner = field(m, 'body');
      const given = (args ? kids(args) : []).map((a) => expr(a, at));
      let cls = at.cls.name;
      if (inner) cls = anonymous(inner, at, { k: 't', n: at.cls.name });
      const f = { k: 'name', n: cls, line: lineOf(field(m, 'name')), call: true, args: given };
      at.cls.refs.push(f);
      at.cls.fields.push({ n: name, t: null, e: { k: 'expr', e: { k: 'call', f, a: given } }, static: true });
    } else if (m.type === 'enum_body_declarations') body(m, at);
    else if (m.type === 'static_initializer') walk(m, at);
    else if (m.type === 'block') walk(m, at);
  }
}

function annotations(n, at) {
  const m = kids(n).find((x) => x.type === 'modifiers');
  for (const a of m ? kids(m) : []) if (a.type === 'annotation') for (const x of kids(field(a, 'arguments'))) expr(x.type === 'element_value_pair' ? field(x, 'value') : x, at);
}

function method(m, at) {
  const ctor = m.type !== 'method_declaration', name = ctor ? '<init>' : field(m, 'name').text, { text } = marks(m);
  const f = { ...blank(name, at.q + (ctor ? at.cls.name : name), m), params: [], ret: ctor ? null : type(field(m, 'type')), returns: [], yields: [], is: {} };
  if (field(m, 'dimensions')) f.ret = { k: 'seq', t: f.ret };
  if (ctor) f.is.ctor = true;
  if (/\bstatic\b/.test(text)) f.is.static = true;
  typeParams(m, f);
  const own = { ...at, fn: f, scope: f, q: f.q + '.' };
  annotations(m, own);
  params(field(m, 'parameters'), f, own);
  const b = field(m, 'body');
  if (!b) f.is.abstract = true;
  at.cls.fns.push(f);
  if (b) walk(b, own);
}
function params(ps, f, at) {
  for (const p of ps ? kids(ps) : []) {
    if (p.type === 'identifier') { f.params.push({ n: p.text }); continue; }
    if (p.type === 'inferred_parameters') { params(p, f, at); continue; }
    if (p.type !== 'formal_parameter' && p.type !== 'spread_parameter') continue;
    annotations(p, at);
    const rest = p.type === 'spread_parameter', d = rest ? kids(p).find((x) => x.type === 'variable_declarator') : p, t = type(rest ? kids(p).find((x) => x.type !== 'modifiers' && x.type !== 'variable_declarator') : field(p, 'type'));
    f.params.push({ n: (field(d, 'name') || kids(d)[0]).text, t: field(p, 'dimensions') ? { k: 'seq', t } : t, rest: rest ? 'seq' : null, ...noted(notesOf(p)) });
  }
}

function walk(n, at) { for (const c of kids(n)) visit(c, at); }

function visit(n, at) {
  if (TYPES.has(n.type)) { classOf(n, at); return; }
  switch (n.type) {
    case 'local_variable_declaration': {
      const t = type(field(n, 'type'));
      for (const d of kids(n)) if (d.type === 'variable_declarator') {
        const v = field(d, 'value'), e = v && expr(v, at, t), dim = field(d, 'dimensions') ? { k: 'seq', t } : t;
        at.fn.binds.push({ to: field(d, 'name').text, v: { k: 'join', of: [...(dim ? [{ k: 'type', t: dim }] : []), ...(e ? [{ k: 'fallback', e }] : [])] } });
      }
      return;
    }
    case 'enhanced_for_statement': {
      const t = type(field(n, 'type')), e = expr(field(n, 'value'), at);
      at.fn.binds.push({ to: field(n, 'name').text, v: { k: 'join', of: [...(t ? [{ k: 'type', t }] : []), { k: 'elem', e }] } });
      visit(field(n, 'body'), at);
      return;
    }
    case 'resource': {
      const name = field(n, 'name'), v = field(n, 'value'), t = type(field(n, 'type')), e = v && expr(v, at, t);
      if (name) at.fn.binds.push({ to: name.text, v: { k: 'join', of: [...(t ? [{ k: 'type', t }] : []), ...(e ? [{ k: 'fallback', e }] : [])] } }); else walk(n, at);
      return;
    }
    case 'catch_formal_parameter': at.fn.binds.push({ to: field(n, 'name').text, v: { k: 'type', t: type(kids(n).find((x) => x.type === 'catch_type')) } }); return;
    case 'return_statement': { const e = kids(n)[0] && expr(kids(n)[0], at, at.fn.ret); if (e) at.fn.returns?.push(e); return; }
    case 'explicit_constructor_invocation': {
      const which = field(n, 'constructor')?.type || 'super', a = [];
      at.fn.refs.push({ k: 'attr', o: { k: which === 'this' ? 'this' : 'super' }, n: '<init>', line: lineOf(n), call: true, args: a });
      for (const x of kids(field(n, 'arguments'))) a.push(expr(x, at));
      return;
    }
    case 'labeled_statement': case 'break_statement': case 'continue_statement': if (n.type === 'labeled_statement') visit(kids(n).at(-1), at); return;
    case 'block': case 'expression_statement': case 'if_statement': case 'condition': case 'while_statement': case 'do_statement': case 'for_statement': case 'try_statement':
    case 'try_with_resources_statement': case 'resource_specification': case 'catch_clause': case 'finally_clause': case 'synchronized_statement': case 'throw_statement':
    case 'assert_statement': case 'yield_statement': case 'constructor_body': case 'switch_block': case 'switch_block_statement_group': case 'switch_rule': case 'switch_label': case 'ERROR': walk(n, at); return;
    default: expr(n, at);
  }
}

function anonymous(n, at, base) {
  const c = { ...blank(`$${++anon}`, `${at.q}$`, n), bases: [base], fields: [], tps: [], bounds: [], kind: 'class' };
  (at.fn.fns && at.fn !== at.cls ? at.fn : at.cls || at.mod).classes.push(c);
  body(n, { ...at, fn: c, scope: c, cls: c, q: at.q });
  return c.name;
}

function expr(n, at, want) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at)).filter(Boolean);
  const args = (list) => (list ? kids(list) : []).map((x) => expr(x, at));
  switch (n.type) {
    case 'identifier': { const e = { k: 'name', n: n.text, line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'scoped_identifier': case 'field_access': {
      const parts = n.type === 'field_access' ? [field(n, 'object'), field(n, 'field')] : kids(n), p = parts.at(-1);
      if (p.type === 'this') return { k: 'name', n: parts[0].text, self: true };
      const e = { k: 'attr', o: expr(parts[0], at), n: p.text, line: lineOf(p) };
      at.fn.refs.push(e);
      return e;
    }
    case 'this': return { k: 'this' };
    case 'super': return { k: 'super' };
    case 'method_invocation': {
      const o = field(n, 'object'), name = field(n, 'name'), a = [];
      const f = o ? { k: 'attr', o: o.type === 'class_literal' ? { k: 'lit', t: 'Class' } : expr(o, at), n: name.text, line: lineOf(name), call: true, args: a } : { k: 'name', n: name.text, line: lineOf(name), call: true, args: a };
      at.fn.refs.push(f);
      const e = { k: 'call', f, a, line: lineOf(n) };
      a.push(...args(field(n, 'arguments')));
      a.forEach((x, i) => { if (x?.k === 'fn') x.fn.arg = { call: e, i }; });
      return e;
    }
    case 'object_creation_expression': {
      const t = type(field(n, 'type')), inner = kids(n).find((x) => x.type === 'class_body'), a = args(field(n, 'arguments')), path = (t?.as?.n || t?.n || '').split('.');
      if (!t) return null;
      const bare = t.as || t, diamond = /<\s*>/.test(field(n, 'type').text) && want ? want.as || want : null;
      if (inner) { const name = anonymous(inner, at, bare); const f = { k: 'name', n: name, line: lineOf(n), call: true, args: a }; at.fn.refs.push(f); return { k: 'call', f, a, line: lineOf(n) }; }
      let f = { k: 'name', n: path[0] };
      for (const p of path.slice(1)) f = { k: 'attr', o: f, n: p };
      f.line = lineOf(n); f.call = true; f.args = a;
      at.fn.refs.push(f);
      if (t.as) return { k: 'cast', t: diamond ? want : t, e: null };
      return { k: 'call', f, a, made: true, line: lineOf(n), targs: (bare.a?.length ? bare : diamond)?.a };
    }
    case 'method_reference': {
      const [o, m] = kids(n), a = { line: lineOf(n), args: null };
      const c = TYPES.has(o.type) || /type/.test(o.type) ? type(o) : null;
      const base = c ? { k: 'name', n: (c.as?.n || c.n || '').split('.').pop() } : o.type === 'identifier' ? { k: 'name', n: o.text } : expr(o, at);
      if (!m) { const f = { ...base, ...a, call: true }; at.fn.refs.push(f); return { k: 'ctor', f }; }
      const f = { k: 'attr', o: base, n: m.text, ...a };
      at.fn.refs.push(f);
      return f;
    }
    case 'lambda_expression': {
      const f = { ...blank('', at.q + '<lambda>', n), params: [], returns: [], yields: [], is: { lambda: true } }, ps = field(n, 'parameters');
      at.fn.lambdas.push(f);
      const own = { ...at, fn: f, scope: f, q: at.q };
      if (ps.type === 'identifier') f.params.push({ n: ps.text }); else params(ps, f, own);
      const b = field(n, 'body');
      if (b.type === 'block') walk(b, own); else f.returns.push(expr(b, own));
      if (want) f.want = want;
      return { k: 'fn', fn: f };
    }
    case 'array_access': { const e = { k: 'sub', o: expr(field(n, 'array'), at), i: null }; expr(field(n, 'index'), at); return e; }
    case 'assignment_expression': {
      const left = field(n, 'left'), e = expr(field(n, 'right'), at);
      if (left.type === 'identifier') { const f = { k: 'name', n: left.text, line: lineOf(left), store: true }; at.fn.refs.push(f); at.fn.binds.push({ to: left.text, v: { k: 'expr', e, set: true } }); } else { const v = expr(left, at); if (v?.k === 'attr' && e) (at.fn.stores ||= []).push({ to: v, e }); }
      return e;
    }
    case 'binary_expression': { const l = expr(field(n, 'left'), at), r = expr(field(n, 'right'), at), op = field(n, 'operator')?.text; compared(at, op, l, r, n); const t = /^(&&|\|\||[<>]=?|[=!]=)$/.test(op) ? 'boolean' : /"/.test(n.text) ? 'String' : 'number'; return op === '+' ? { ...joined(l, r) || { k: 'lit', p: [l, r] }, t } : { k: 'lit', t }; }
    case 'ternary_expression': expr(field(n, 'condition'), at); return { k: 'any', e: many([field(n, 'consequence'), field(n, 'alternative')]) };
    case 'cast_expression': { const v = expr(kids(n).at(-1), at), t = type(field(n, 'type')); return t ? { k: 'cast', t, e: v } : { k: 'lit', t: field(n, 'type').text }; }
    case 'instanceof_expression': {
      expr(field(n, 'left'), at);
      const name = field(n, 'name'), right = field(n, 'right');
      if (name && right) at.fn.binds.push({ to: name.text, v: { k: 'type', t: type(right) } });
      for (const p of kids(n)) if (/pattern$/.test(p.type)) pattern(p, at);
      return { k: 'lit', t: 'boolean' };
    }
    case 'type_pattern': case 'record_pattern': pattern(n, at); return null;
    case 'parenthesized_expression': return expr(kids(n)[0], at, want);
    case 'array_creation_expression': { const v = field(n, 'value'); for (const d of kids(n)) if (d.type === 'dimensions_expr') many(kids(d)); const t = type(field(n, 'type')); if (v) expr(v, at); return { k: 'cast', t: { k: 'seq', t }, e: null }; }
    case 'array_initializer': return { k: 'seq', e: many(kids(n)) };
    case 'class_literal': return { k: 'cast', t: { k: 'class', t: type(kids(n)[0]) }, e: null };
    case 'switch_expression': { expr(field(n, 'condition'), at); walk(field(n, 'body'), at); const out = []; for (const r of kids(field(n, 'body'))) if (r.type === 'switch_rule') { const x = kids(r).at(-1); if (x.type === 'expression_statement') out.push(quiet(kids(x)[0], at)); } return { k: 'any', e: out.filter(Boolean) }; }
    case 'string_literal': case 'text_block': return text('String', kids(n).map((x) => x.text));
    case 'character_literal': return { k: 'lit', t: 'char' };
    case 'true': case 'false': return { k: 'lit', t: 'boolean' };
    case 'null_literal': return { k: 'lit', t: 'null' };
    case 'decimal_integer_literal': case 'hex_integer_literal': return { k: 'lit', t: /l$/i.test(n.text) ? 'long' : 'int' };
    case 'decimal_floating_point_literal': return { k: 'lit', t: /f$/i.test(n.text) ? 'float' : 'double' };
    case 'unary_expression': many(kids(n)); return { k: 'lit', t: n.text[0] === '!' ? 'boolean' : 'number' };
    case 'update_expression': many(kids(n)); return { k: 'lit', t: 'number' };
    case 'modifiers': case 'line_comment': case 'block_comment': return null;
    default: if (/_statement$|^block$|_declaration$/.test(n.type)) visit(n, at); else many(kids(n)); return null;
  }
}
/** The value of something already read, without noting its references twice. */
const quiet = (n, at) => expr(n, { ...at, fn: { ...at.fn, refs: [], binds: [], lambdas: [], classes: [] } });
function pattern(p, at) {
  if (p.type === 'type_pattern') { const [t, name] = kids(p).filter((x) => x.type !== 'modifiers'); if (name) at.fn.binds.push({ to: name.text, v: { k: 'type', t: type(t) } }); return; }
  for (const c of kids(p)) if (/pattern/.test(c.type)) pattern(c, at); else if (c.type === 'record_pattern_component') { const l = kids(c); if (l.length > 1) at.fn.binds.push({ to: l.at(-1).text, v: { k: 'type', t: type(l[0]) } }); }
}

// ---- what Java means by these facts

const none = () => new Set();
const BASIC = new Set(['int', 'long', 'short', 'byte', 'char', 'boolean', 'float', 'double', 'String', 'Integer', 'Long', 'Boolean', 'Double', 'Float', 'Object', 'Number', 'CharSequence', 'BigDecimal']);
const ONE = new Set(['get', 'getFirst', 'getLast', 'next', 'orElse', 'orElseGet', 'orElseThrow', 'poll', 'peek', 'peekFirst', 'peekLast', 'pop', 'pollFirst', 'pollLast', 'remove', 'removeFirst', 'removeLast', 'first', 'last', 'element', 'nextElement', 'getOrDefault', 'put', 'putIfAbsent', 'computeIfAbsent', 'computeIfPresent', 'compute', 'merge', 'join', 'block', 'getBody', 'getIfAvailable', 'getIfUnique', 'getObject', 'getNow', 'call', 'elementAt', 'set', 'getAndSet', 'floor', 'ceiling', 'higher', 'lower', 'getSingleResult', 'blockFirst', 'blockLast']);
const KEEP = new Set(['stream', 'parallelStream', 'filter', 'sorted', 'distinct', 'limit', 'skip', 'peek', 'iterator', 'listIterator', 'findFirst', 'findAny', 'min', 'max', 'reduce', 'toList', 'collect', 'subList', 'or', 'elements', 'getContent', 'reversed', 'descendingSet', 'takeWhile', 'dropWhile', 'boxed', 'unordered', 'switchIfEmpty', 'defaultIfEmpty', 'doOnNext', 'doOnSuccess', 'doOnError', 'doFinally', 'onErrorResume', 'subscribeOn', 'publishOn', 'collectList', 'timeout', 'retry', 'toArray', 'clone']);
const FIRST = new Set(['map', 'filter', 'forEach', 'forEachOrdered', 'flatMap', 'anyMatch', 'allMatch', 'noneMatch', 'mapToInt', 'mapToLong', 'mapToDouble', 'mapToObj', 'ifPresent', 'ifPresentOrElse', 'removeIf', 'peek', 'takeWhile', 'dropWhile', 'thenApply', 'thenAccept', 'thenCompose', 'thenApplyAsync', 'thenAcceptAsync', 'thenComposeAsync', 'doOnNext', 'doOnSuccess', 'concatMap', 'flatMapMany', 'subscribe', 'filterWhen', 'onItem', 'transform', 'invoke', 'mapMulti', 'flatMapSequential', 'thenMany', 'handle', 'whenComplete']);
const BOTH = new Set(['sort', 'sorted', 'reduce', 'min', 'max', 'replaceAll']);

export const policy = {
  ctor: '<init>', implicitThis: true, declares: true, methodsApart: true, overloads: true, shadow: true, iterate: [['iterator', 'next']],
  literal(a, t) { if (a.t === 'null') return !['int', 'long', 'short', 'byte', 'char', 'boolean', 'float', 'double'].includes(t.n); if (t.k !== 't') return false; if (t.n === 'Object' || t.n === 'T') return true; if (a.t === 'String') return t.n === 'String' || t.n === 'CharSequence'; if (a.t === 'boolean') return /^boolean$/i.test(t.n); if (a.t === 'number' || a.t === 'int') return BASIC.has(t.n) && !/^(String|CharSequence|Boolean|boolean)$/.test(t.n); if (a.t === 'long') return /^(long|float|double|Long|Number)$/.test(t.n); return BASIC.has(t.n) ? t.n.toLowerCase().startsWith(a.t.slice(0, 3).toLowerCase()) : false; },
  basic: (t) => t.k === 't' && BASIC.has(t.n) && t.n !== 'Object',

  open(r, mods) {
    r.types ||= new Map(); r.pkgs ||= new Map();   // shared with Kotlin
    const add = (c, pre, m) => { r.types.set(pre + c.name, c); for (const k of c.classes) if (!k.name.startsWith('$')) add(k, `${pre}${c.name}.`, m); };
    for (const m of mods) { const pre = m.pkg ? `${m.pkg}.` : ''; if (!r.pkgs.has(m.pkg)) r.pkgs.set(m.pkg, new Map()); for (const c of m.classes) { add(c, pre, m); r.pkgs.get(m.pkg).set(c.name, c); } }
  },
  module: () => [],
  importValue(r, i) {
    if (i.name === 'class') { const c = r.types.get(i.from); return c ? new Set([r.klass(c)]) : none(); }
    const cut = i.from.lastIndexOf('.'), c = r.types.get(i.from.slice(0, cut)), n = i.from.slice(cut + 1);
    if (!c) return none();
    const inner = r.types.get(i.from);
    return inner ? new Set([r.klass(inner)]) : new Set(r.member(r.klass(c), n));
  },
  /** Same package, then `import a.b.*`, then a full name written in place. */
  global(r, n, env) {
    const m = env.mod, near = r.pkgs.get(m.pkg)?.get(n);
    if (near) return new Set([r.klass(near)]);
    const out = none();
    for (const w of m.wide) {
      if (w.fixed) { const c = r.types.get(w.from); if (c && r.has(r.klass(c), n)) for (const v of r.member(r.klass(c), n)) out.add(v); continue; }
      const c = r.pkgs.get(w.from)?.get(n) || r.types.get(`${w.from}.${n}`);
      if (c) out.add(r.klass(c));
    }
    return out;
  },
  type(r, t, env) {
    if (t.n.includes('.')) { const c = r.types.get(t.n); return c ? new Set([r.inst(c, t.a?.map((x) => r.type(x, env)))]) : null; }
    return null;
  },

  callback(r, v, name, i, arg, env) {
    if (v.k === 'inst') return null;
    if (v.k !== 'of') return null;
    if (v.kind === 'map') { if (name === 'forEach' || name === 'computeIfPresent' || name === 'compute' || name === 'replaceAll' || name === 'merge') return i === 1 || name === 'merge' ? v.s : null; return null; }
    if (FIRST.has(name)) return i === 0 ? v.s : null;
    if (BOTH.has(name)) return v.s;
    if (name === 'collect') { const f = arg.call.f; return null; }
    return null;
  },

  call(r, e, env) {
    const f = e.f, a = e.a;
    if (f?.k !== 'attr') return null;
    const n = f.n, seq = (s) => new Set([r.of('seq', s)]);
    const back = () => { const s = none(); for (const x of a) for (const v of r.expr(x, env)) for (const y of r.call(v)) s.add(y); return s; };
    if (f.o?.k === 'name' && !r.lookup(f.o.n, env).size) {
      if (/^(List|Set|Stream|Arrays|Optional|ImmutableList|ImmutableSet|Lists|Sets|Flux|Collections)$/.test(f.o.n) && /^(of|asList|copyOf|ofNullable|newArrayList|newHashSet|just|stream|singletonList|singleton|unmodifiableList|unmodifiableSet|fromIterable|concat)$/.test(n)) { const s = none(); for (const x of a) for (const v of r.expr(x, env)) if (v.k === 'of' && !/^(of|ofNullable|just)$/.test(n)) for (const y of v.s) s.add(y); else if (!(v.k === 'of' && a.length === 1 && n === 'copyOf')) s.add(v); return seq(s); }
      if (/^(Mono|CompletableFuture|Uni|ResponseEntity)$/.test(f.o.n)) { const s = none(); for (const x of a) for (const v of r.expr(x, env)) if (v.k === 'fn') for (const y of r.call(v)) s.add(y); else s.add(v); return new Set([r.of('wait', s)]); }
      if (f.o.n === 'Objects' && /^requireNonNull/.test(n)) return a[0] ? new Set(r.expr(a[0], env)) : null;
    }
    const out = none();
    let hit = false;
    for (const v of r.expr(f.o, env)) {
      if (v.k === 'tup' && (n === 'getValue' || n === 'getKey')) { hit = true; for (const x of v.l[n === 'getValue' ? 1 : 0] || []) out.add(x); continue; }
      if (v.k === 'inst') {
        if (n === 'getClass' && !a.length) { hit = true; out.add(r.klass(v.c)); continue; }
        // an outside generic base (`extends JpaRepository<User, Long>`): its finders give back what it holds
        if (!r.has(v, n)) for (const b of r.line(v)) for (const t of b.c.bases) if (t?.a?.length && /(Repository|Dao|Mapper|Service|Manager|Facade)\w*$/.test(t.n) && /^(find|get|save|load|select|create|merge|read|query|persist|insert|update|page|list|fetch|stream)/.test(n)) { const s = r.type(t.a[0], r.classEnv(b.c, b)); if (s.size) { hit = true; for (const x of s) out.add(x); out.add(r.of('seq', s)); } }
        if (r.has(v, n)) { const own = [...r.member(v, n)]; if (own.length && !own.some((x) => x.k === 'fn')) { hit = true; for (const x of own) out.add(x); } }
        continue;
      }
      if (v.k === 'class' && v.c.kind === 'enum') { if (n === 'values') { hit = true; out.add(r.of('seq', new Set([r.inst(v.c)]))); } else if (n === 'valueOf') { hit = true; out.add(r.inst(v.c)); } continue; }
      if (v.k === 'class' && /^(newInstance|cast)$/.test(n)) { hit = true; out.add(r.inst(v.c)); continue; }
      if (v.k === 'ret') { hit = true; for (const x of v.s) out.add(x); continue; }
      if (v.k !== 'of') continue;
      hit = true;
      if (v.kind === 'map' && n === 'values') out.add(r.of('seq', v.s));
      else if (v.kind === 'map' && n === 'entrySet') out.add(r.of('seq', new Set([r.tup([none(), v.s])])));
      else if (n === 'map' || n === 'mapToObj' || n === 'thenApply' || n === 'thenApplyAsync' || n === 'transform') out.add(r.of(v.kind, back()));
      else if (/^(flatMap|concatMap|flatMapMany|thenCompose|thenComposeAsync|flatMapSequential)$/.test(n)) { const s = none(); for (const x of back()) if (x.k === 'of') for (const y of x.s) s.add(y); else s.add(x); out.add(r.of(v.kind, s)); }
      else if (KEEP.has(n) && !(n === 'collect' && a[0]?.k === 'call' && /^(groupingBy|toMap|partitioningBy|joining|counting)/.test(a[0].f?.n || ''))) out.add(v);
      else if (n === 'collect') out.add(r.of('map', a[0].f.n === 'toMap' ? v.s : new Set([v])));
      if (ONE.has(n)) for (const x of v.s) out.add(x);
    }
    return hit ? out : null;
  },
};
