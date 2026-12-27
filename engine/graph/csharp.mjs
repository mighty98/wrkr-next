// C# files to facts, and what C# needs from the resolver.
import { compared, endOf, errors, field, grammar, hasError, joined, kids, lineOf, noted, text } from './parse.mjs';

export const extensions = ['.cs'];

/** What the grammar does not know, said in a way it does. Nothing moves to another line. */
export const OLDER = [
  [/\$*("{3,})([^]*?)\1/g, (_, q, t) => `@"${t.replace(/"/g, "'")}"`],                        // `\"\"\"raw text\"\"\"`
  [/\b(?:record\s+)?(?:class|struct)(\s+\w+\s*(?:<[^>{(]*>\s*)?\()/g, 'record$1'],            // `class Service(Repo repo)`
  [/(\brecord\s+(?:class\s+)?\w+\s*(?:<[^>{(]*>\s*)?\((?:[^()]|\([^()]*\))*\)\s*:\s*)([^{;]*)/g, (_, head, bases) => head + bases.replace(/<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>/g, '').replace(/\b\w+\.(?=\w)/g, '')],
  [/(\b(?:class|struct|interface|record)\s+\w+(?:<[^>{(;]*>)?(?:\s*:\s*[\w<>,. ]+)?)\s*;/g, '$1{}'],   // `class Marker;`
  [/,(\s*)\]/g, '$1]'], [/([[,]\s*)\.\.(?=[\w(])/g, '$1'],                                    // `[a, ..rest,]`
  [/^(\s*)#(?!region|endregion)[^\n]*/gm, '$1'],                                          // `#if` in the middle of a declaration
];
/** A file with errors is read once more in older C#, and the better reading is kept. */
export async function read(path, text) {
  const parse = await grammar('c_sharp'), go = (t) => parse(t, (root) => ({ bad: hasError(root) ? errors(root).length + 1 : 0, mod: moduleOf(root, path) }));
  const plain = text.replace(/^\uFEFF/, ''), first = go(plain);
  if (!first.bad) return first.mod;
  const again = go(OLDER.reduce((t, [from, to]) => t.replace(from, to), plain));
  return again.bad < first.bad ? again.mod : first.mod;
}

const SEQ = new Set(['List', 'IList', 'IEnumerable', 'IQueryable', 'ICollection', 'IReadOnlyList', 'IReadOnlyCollection', 'HashSet', 'ISet', 'IReadOnlySet', 'SortedSet', 'Queue', 'Stack', 'LinkedList', 'Collection', 'ObservableCollection', 'ImmutableArray', 'ImmutableList', 'ImmutableHashSet', 'IImmutableList', 'IEnumerator', 'IAsyncEnumerable', 'ConcurrentBag', 'ConcurrentQueue', 'ConcurrentStack', 'BlockingCollection', 'DbSet', 'Span', 'ReadOnlySpan', 'Memory', 'ReadOnlyMemory', 'ArraySegment', 'IOrderedEnumerable', 'IOrderedQueryable', 'PriorityQueue', 'IObservable', 'Channel', 'SyntaxList', 'SeparatedSyntaxList']);
const MAP = new Set(['Dictionary', 'IDictionary', 'IReadOnlyDictionary', 'ConcurrentDictionary', 'SortedDictionary', 'SortedList', 'ImmutableDictionary', 'IImmutableDictionary', 'FrozenDictionary', 'ILookup']);
const WAIT = new Set(['Task', 'ValueTask', 'Lazy', 'Nullable', 'IOptions', 'IOptionsMonitor', 'IOptionsSnapshot', 'ThreadLocal', 'AsyncLocal', 'WeakReference', 'ActionResult', 'TaskCompletionSource', 'Mock', 'StrongBox']);
const NAMES = new Set(['identifier', 'generic_name', 'qualified_name', 'alias_qualified_name']);
const isType = (n) => !!n && (NAMES.has(n.type) || /_type$/.test(n.type));

function type(n) {
  if (!n) return null;
  switch (n.type) {
    case 'identifier': return n.text === 'var' ? null : { k: 't', n: n.text, l: lineOf(n) };
    case 'qualified_name': case 'alias_qualified_name': { const last = kids(n).at(-1); const g = last.type === 'generic_name' ? type(last) : null; const full = n.text.replace(/^global::/, '').replace(/<[^]*>/g, '').replace(/\s/g, ''); return g?.as || (g && g.k !== 't') ? g : { k: 't', n: full, l: lineOf(n), ...(g?.a ? { a: g.a } : {}) }; }
    case 'generic_name': {
      const [h, list] = kids(n), a = kids(list).map(type), last = h.text, own = { k: 't', n: last, a, l: lineOf(n) };
      const known = SEQ.has(last) ? { k: 'seq', t: a[0] } : MAP.has(last) ? { k: 'map', t: a.at(-1) } : WAIT.has(last) ? { k: 'wait', t: a[0] } : null;
      if (known) return { ...known, as: own };
      if (last === 'Func' || last === 'Expression') return last === 'Func' ? { k: 'fn', p: a.slice(0, -1), r: a.at(-1) } : a[0];
      if (last === 'Action' || last === 'Predicate') return { k: 'fn', p: a, r: null };
      if (last === 'KeyValuePair' || last === 'ValueTuple' || last === 'Tuple') return { k: 'tup', t: a };
      return own;
    }
    case 'nullable_type': case 'ref_type': case 'scoped_type': case 'pointer_type': return type(kids(n).at(-1));
    case 'array_type': return { k: 'seq', t: type(field(n, 'type')) };
    case 'tuple_type': return { k: 'tup', t: kids(n).map((e) => type(field(e, 'type') || kids(e)[0])) };
    case 'predefined_type': return { k: 't', n: n.text };
    default: return null;
  }
}

const blank = (name, q, n) => ({ name, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });
const mods = (n) => new Set(kids(n).filter((x) => x.type === 'modifier').map((x) => x.text));
const implied = (name, c, n, ret) => ({ ...blank(name, `${c.q}.${name}`, n), params: [], ret, returns: [], yields: [], is: { overload: true, implied: true } });
const DECLARES = new Set(['class_declaration', 'interface_declaration', 'struct_declaration', 'record_declaration', 'record_struct_declaration', 'enum_declaration', 'delegate_declaration']);
let anon = 0;

function moduleOf(root, path) {
  const mod = { path, lang: 'csharp', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], wide: [], ns: '' };
  const at = { mod, fn: mod, scope: mod, cls: null, q: '', ns: '' };
  const top = (n, here) => {
    let inside = here;
    for (const x of kids(n)) {
      if (x.type === 'using_directive') {
        const l = kids(x), as = l.find((y) => y.type === 'name_equals'), from = l.filter((y) => y !== as).at(-1)?.text.replace(/\s/g, ''), text = x.text;
        if (!from) continue;
        if (as) mod.imports.push({ as: kids(as)[0].text, from: from.replace(/^global::/, '').replace(/<[^]*>/, ''), name: 'alias', all: /^global\s/.test(text) }); else mod.wide.push({ from: from.replace(/^global::/, ''), fixed: /\bstatic\b/.test(text.split(from)[0]), all: /^global\s/.test(text) });
      } else if (x.type === 'file_scoped_namespace_declaration' || x.type === 'namespace_declaration') {
        const ns = [here.ns, field(x, 'name').text.replace(/\s/g, '')].filter(Boolean).join('.'), next = { ...here, ns };
        mod.ns ||= ns;
        if (x.type === 'namespace_declaration') top(field(x, 'body'), next); else { inside = next; top(x, next); }
      } else if (!/^(identifier|qualified_name|extern_alias_directive)$/.test(x.type)) visit(x, inside);
    }
  };
  top(root, at);
  return mod;
}

function classOf(n, at) {
  const name = field(n, 'name').text, c = { ...blank(name, at.q + name, n), bases: [], fields: [], tps: [], bounds: [], kind: n.type.replace(/_declaration$/, '').replace('record_struct', 'record'), ns: at.ns, partial: mods(n).has('partial') };
  for (const p of field(n, 'type_parameters') ? kids(field(n, 'type_parameters')) : []) { c.tps.push(field(p, 'name')?.text || p.text); c.bounds.push(null); }
  for (const w of kids(n)) if (w.type === 'type_parameter_constraints_clause') { const i = c.tps.indexOf(field(w, 'target')?.text), t = kids(w).filter((x) => x.type === 'type_parameter_constraint').map((x) => type(field(kids(x)[0] || x, 'type') || kids(kids(x)[0] || x)[0])).filter(Boolean); if (i >= 0 && t.length) c.bounds[i] = { k: 'or', t }; }
  at.scope.classes.push(c);
  if (n.type === 'delegate_declaration') { c.under = { k: 'fn', p: params(field(n, 'parameters')).map((x) => x.t), r: type(field(n, 'type')) }; return; }
  const own = { ...at, fn: c, scope: c, cls: c, q: `${c.q}.`, meth: null };
  attributes(n, own);
  // the constructor in the header: `record Point(int X)`, `class Service(Repo repo)`
  const head = field(n, 'parameters') || kids(n).find((x) => x.type === 'parameter_list');
  let ctor = null;
  if (head) { ctor = { ...blank('<init>', c.q, head), params: params(head, own), ret: null, returns: [], yields: [], is: { ctor: true } }; c.fns.push(ctor); for (const p of ctor.params) c.fields.push({ n: p.n, t: p.t, e: null }); }
  for (const b of field(n, 'bases') ? kids(field(n, 'bases')) : []) {
    const pb = b.type === 'primary_constructor_base_type', t = type(pb ? kids(b)[0] : b);
    if (t) c.bases.push(t.as || t);
    if (pb && ctor) ctor.refs.push({ k: 'attr', o: { k: 'super' }, n: '<init>', line: lineOf(b), call: true, args: args(kids(b).find((x) => x.type === 'argument_list'), { ...own, fn: ctor }).a });
  }
  const body = field(n, 'body');
  if (n.type === 'enum_declaration') { for (const m of body ? kids(body) : []) if (field(m, 'name')) c.fields.push({ n: field(m, 'name').text, t: null, e: null, static: true }); return; }
  for (const m of body ? kids(body) : []) member(m, own);
}
function attributes(n, at) { for (const l of kids(n)) if (l.type === 'attribute_list') for (const a of kids(l)) if (a.type === 'attribute') { const list = kids(a).find((x) => x.type === 'attribute_argument_list'); for (const x of list ? kids(list) : []) expr(kids(x).at(-1), at); } }

function member(m, at) {
  const c = at.cls;
  attributes(m, at);
  switch (m.type) {
    case 'method_declaration': case 'operator_declaration': case 'conversion_operator_declaration': case 'destructor_declaration': case 'constructor_declaration': method(m, at); return;
    case 'field_declaration': case 'event_field_declaration': {
      const v = kids(m).find((x) => x.type === 'variable_declaration'), t = type(field(v, 'type')), st = mods(m).has('static') || mods(m).has('const');
      for (const d of kids(v)) if (d.type === 'variable_declarator') { const e = given(d, at, t); c.fields.push({ n: nameOf(d), t, e: e ? { k: 'expr', e } : null, static: st, ...(m.type === 'event_field_declaration' ? { event: true } : {}) }); }
      return;
    }
    case 'property_declaration': case 'indexer_declaration': case 'event_declaration': {
      const id = m.type === 'indexer_declaration' ? 'this[]' : field(m, 'name').text, t = type(field(m, 'type')), acc = field(m, 'accessors'), value = field(m, 'value'), st = mods(m).has('static');
      const code = (node, body, setter) => { const f = { ...blank(id, at.q + id, node), params: setter ? [{ n: 'value', t }] : m.type === 'indexer_declaration' ? params(field(m, 'parameters'), at) : [], ret: setter ? null : t, returns: [], yields: [], is: { prop: !setter && id !== 'this[]', setter: !!setter, static: st } }; c.fns.push(f); if (body) block(body, { ...at, fn: f, scope: f, q: `${f.q}.`, meth: f }); return f; };
      if (value?.type === 'arrow_expression_clause') { code(m, value); return; }
      let any = false;
      for (const a of acc ? kids(acc) : []) if (a.type === 'accessor_declaration' && field(a, 'body')) { any = true; code(a, field(a, 'body'), /^\s*(set|init|add|remove)\b/.test(a.text.replace(/^((public|private|protected|internal)\s+)+/, ''))); }
      if (any && id === 'this[]') return;
      const e = value && expr(value, at, t);
      if (!any) { if (c.kind === 'interface') c.fns.push({ ...blank(id, at.q + id, m), params: [], ret: t, returns: [], yields: [], is: { prop: true, abstract: true } }); else c.fields.push({ n: id, t, e: e ? { k: 'expr', e } : null, static: st }); }
      return;
    }
    default: if (DECLARES.has(m.type)) classOf(m, at); else visit(m, at);
  }
}
const nameOf = (d) => (field(d, 'name') || kids(d).find((x) => x.type === 'identifier'))?.text;
const given = (d, at, t) => { const v = kids(d).find((x) => x.type === 'equals_value_clause'); return v ? expr(kids(v)[0], at, t) : null; };

function method(m, at) {
  const kind = m.type, ctor = kind === 'constructor_declaration', id = ctor ? '<init>' : kind === 'destructor_declaration' ? 'Finalize' : field(m, 'name')?.text || `operator ${field(m, 'operator')?.text || field(m, 'type')?.text || ''}`, w = mods(m);
  const f = { ...blank(id, ctor ? at.cls.q : at.q + id, m), params: params(field(m, 'parameters'), at), ret: ctor ? null : type(field(m, 'type')), returns: [], yields: [], is: {}, tps: [], bounds: [] };
  if (ctor) f.is.ctor = true;
  if (w.has('static')) f.is.static = true;
  if (w.has('async')) f.is.async = true;
  if (w.has('override')) f.is.override = true;
  typeParams(m, f);
  const own = { ...at, fn: f, scope: f, q: `${f.q}.`, meth: f }, init = kids(m).find((x) => x.type === 'constructor_initializer');
  if (init) f.refs.push({ k: 'attr', o: { k: /^:\s*this/.test(init.text) ? 'this' : 'super' }, n: '<init>', line: lineOf(init), call: true, args: args(kids(init).find((x) => x.type === 'argument_list'), own).a });
  if (f.params[0]?.self === 'ext') { delete f.params[0].self; f.on = f.params[0].t; f.is.ext = true; at.mod.ext = [...(at.mod.ext || []), f]; }
  at.cls.fns.push(f);
  const b = field(m, 'body');
  if (b) block(b, own); else f.is.abstract = true;
}
function typeParams(m, f) {
  for (const p of field(m, 'type_parameters') ? kids(field(m, 'type_parameters')) : []) { f.tps.push(field(p, 'name')?.text || p.text); f.bounds.push(null); }
  for (const w of kids(m)) if (w.type === 'type_parameter_constraints_clause') { const i = f.tps.indexOf(field(w, 'target')?.text), t = kids(w).filter((x) => x.type === 'type_parameter_constraint').map((x) => type(field(kids(x)[0] || x, 'type'))).filter(Boolean); if (i >= 0 && t.length) f.bounds[i] = { k: 'or', t }; }
}
function params(ps, at) {
  const out = [], l = ps ? kids(ps) : [];
  for (let i = 0; i < l.length; i++) {
    const p = l[i];
    // `params string[] xs` is written as a bare type and name
    if (p.type === 'array_type' && l[i + 1]?.type === 'identifier') { out.push({ n: l[i + 1].text, t: type(field(p, 'type')), rest: 'seq' }); i++; continue; }
    if (p.type === 'identifier') { out.push({ n: p.text }); continue; }
    if (p.type !== 'parameter') continue;
    const d = kids(p).find((x) => x.type === 'equals_value_clause'), w = kids(p).filter((x) => x.type === 'parameter_modifier' || x.type === 'modifier').map((x) => x.text);
    out.push({ n: field(p, 'name')?.text, t: type(field(p, 'type')), d: d && at ? expr(kids(d)[0], at) : null, opt: !!d, ...(w.includes('this') ? { self: 'ext' } : {}), ...noted(kids(p).filter((x) => x.type === 'attribute_list').flatMap((x) => kids(x))) });
  }
  return out;
}

/** `{ ... }` or `=> expression`. */
function block(b, at) { if (b.type === 'arrow_expression_clause') { const e = expr(kids(b)[0], at, at.fn.ret); if (e) at.fn.returns.push(e); } else walk(b, at); }
function walk(n, at) { for (const c of kids(n)) visit(c, at); }

function declare(v, at) {
  const t = type(field(v, 'type'));
  for (const d of kids(v)) if (d.type === 'variable_declarator') {
    const e = given(d, at, t), tup = kids(d).find((x) => x.type === 'tuple_pattern');
    at.fn.binds.push({ to: tup ? kids(tup).map((x) => (x.type === 'identifier' ? x.text : null)) : nameOf(d), v: { k: 'join', of: [...(t ? [{ k: 'type', t }] : []), ...(e ? [{ k: 'fallback', e }] : [])] } });
  }
}

function visit(n, at) {
  if (DECLARES.has(n.type)) { classOf(n, at); return; }
  switch (n.type) {
    case 'local_declaration_statement': for (const v of kids(n)) if (v.type === 'variable_declaration') declare(v, at); return;
    case 'variable_declaration': declare(n, at); return;
    case 'local_function_statement': {
      const f = { ...blank(field(n, 'name').text, at.q + field(n, 'name').text, n), params: params(field(n, 'parameters'), at), ret: type(field(n, 'type')), returns: [], yields: [], is: mods(n).has('async') ? { async: true } : {}, tps: [], bounds: [] };
      typeParams(n, f); at.scope.fns.push(f);
      if (field(n, 'body')) block(field(n, 'body'), { ...at, fn: f, scope: f, q: `${f.q}.` });
      return;
    }
    case 'for_each_statement': {
      const t = type(field(n, 'type')), l = field(n, 'left'), e = expr(field(n, 'right'), at), to = l?.type === 'identifier' ? l.text : l ? kids(l).map((x) => (x.type === 'identifier' ? x.text : field(x, 'name')?.text || null)) : null;
      if (to) at.fn.binds.push({ to, v: { k: 'join', of: [...(t ? [{ k: 'type', t }] : []), { k: 'elem', e }] } });
      if (field(n, 'body')) visit(field(n, 'body'), at);
      return;
    }
    case 'catch_declaration': if (field(n, 'name')) at.fn.binds.push({ to: field(n, 'name').text, v: { k: 'type', t: type(field(n, 'type')) } }); return;
    case 'return_statement': { const e = kids(n)[0] && expr(kids(n)[0], at, at.fn.ret); if (e) at.fn.returns?.push(e); return; }
    case 'yield_statement': { const e = kids(n)[0] && expr(kids(n)[0], at); if (e) { at.fn.yields?.push(e); if (at.fn.is) at.fn.is.gen = true; } return; }
    case 'labeled_statement': visit(kids(n).at(-1), at); return;
    case 'break_statement': case 'continue_statement': case 'goto_statement': case 'attribute_list': case 'modifier': case 'empty_statement': return;
    default: if (/_statement$|_clause$|^block$|^switch_body$|^switch_section$|_label$|_declaration$|^ERROR$|^declaration_list$|^preproc/.test(n.type)) walk(n, at); else expr(n, at);
  }
}

function pattern(p, at, e) {
  if (!p) return;
  if (p.type === 'declaration_pattern' || p.type === 'recursive_pattern') {
    const t = type(field(p, 'type')), id = field(p, 'name');
    if (id?.type === 'identifier') at.fn.binds.push({ to: id.text, v: t ? { k: 'type', t } : { k: 'expr', e } });
    for (const c of kids(p)) if (c.type === 'property_pattern_clause' || c.type === 'positional_pattern_clause') for (const s of kids(c)) pattern(kids(s).at(-1), at, null);
  } else if (p.type === 'var_pattern') { const id = field(p, 'name') || kids(p)[0]; if (id?.type === 'identifier') at.fn.binds.push({ to: id.text, v: { k: 'expr', e } }); }
  else if (p.type === 'constant_pattern') { const x = kids(p)[0]; if (x && x.type !== 'identifier') expr(x, at); else if (x) at.fn.refs.push({ k: 'name', n: x.text, line: lineOf(x) }); }
  else for (const c of kids(p)) if (/pattern$/.test(c.type)) pattern(c, at, e);
}

function args(list, at) {
  const a = [], kw = {};
  for (const x of list ? kids(list) : []) { const l = kids(x), nm = l.find((y) => y.type === 'name_colon'), e = expr(l.filter((y) => y !== nm && !/modifier$/.test(y.type)).at(-1), at); if (nm) kw[kids(nm)[0].text] = e; else (a.free ||= []).push(a.length); a.push(e); }   // (`free`: an unnamed one stands for the parameter at its place, also behind named ones)
  return { a, kw: Object.keys(kw).length ? kw : null };
}
function lambda(n, at, want) {
  const f = { ...blank('', `${at.q}<lambda>`, n), params: [], returns: [], yields: [], is: { lambda: true, ...(/^\s*(static\s+)?async\b/.test(n.text) ? { async: true } : {}) } }, b = field(n, 'body') || kids(n).at(-1);
  at.fn.lambdas.push(f);
  for (const p of kids(n)) { if (p.id === b.id) break; if (p.type === 'identifier') f.params.push({ n: p.text }); else if (p.type === 'parameter_list' || p.type === 'implicit_parameter_list') f.params.push(...params(p, at)); }
  if (want?.k === 'fn') f.want = want;
  const own = { ...at, fn: f, scope: f, q: at.q };
  if (b.type === 'block') walk(b, own); else { const e = expr(b, own); if (e) f.returns.push(e); }
  return { k: 'fn', fn: f };
}
const any = (l) => { const e = l.filter(Boolean); return e.length > 1 ? { k: 'any', e } : e[0] || null; };

/** A name in an expression, with what is written between its angle brackets. */
function named(n, o, at) {
  const id = n.type === 'generic_name' ? kids(n)[0] : n, e = o !== undefined ? { k: 'attr', o, n: id.text, line: lineOf(id) } : { k: 'name', n: id.text, line: lineOf(id) };
  if (n.type === 'generic_name') e.targs = kids(kids(n)[1]).map(type);
  at.fn.refs.push(e);
  return e;
}

function expr(n, at, want) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at));
  switch (n.type) {
    case 'identifier': case 'generic_name': return n.text === '_' ? null : named(n, undefined, at);
    case 'qualified_name': { const l = kids(n); return named(l.at(-1), expr(l[0], at), at); }
    case 'member_access_expression': return named(field(n, 'name'), expr(field(n, 'expression'), at), at);
    case 'conditional_access_expression': { const o = expr(field(n, 'condition'), at); return expr(kids(n).at(-1), { ...at, bind: o }); }
    case 'member_binding_expression': return named(field(n, 'name'), at.bind, at);
    case 'element_binding_expression': case 'collection_expression': { const l = kids(n)[0]?.type === 'bracketed_argument_list' ? kids(kids(n)[0]) : kids(n), e = l.map((x) => expr(kids(x).at(-1) || x, at)); return at.bind && n.type === 'element_binding_expression' ? { k: 'sub', o: at.bind, i: null } : want?.k === 'seq' || !want ? { k: 'seq', e: e.filter(Boolean) } : { k: 'cast', t: want, e: null }; }
    case 'invocation_expression': {
      const fn = field(n, 'function'), list = field(n, 'arguments');
      if (fn.type === 'identifier' && fn.text === 'nameof') { args(list, at); return { k: 'lit', t: 'string' }; }
      const f = expr(fn, at), a = [], e = { k: 'call', f, a, line: lineOf(n), ...(f?.targs ? { targs: f.targs } : {}) }, hold = { ...at, bind: null };
      if (f?.k === 'name' || f?.k === 'attr') { f.call = true; f.args = a; }
      const got = args(list, hold);
      a.push(...got.a); if (got.kw && f) f.kw = got.kw; if (got.a.free) a.free = got.a.free;
      a.forEach((x, i) => { if (x?.k === 'fn') x.fn.arg = { call: e, i }; });
      return e;
    }
    case 'object_creation_expression': case 'implicit_object_creation_expression': {
      const tn = field(n, 'type'), t = tn ? type(tn) : want?.as || want, list = field(n, 'arguments') || kids(n).find((x) => x.type === 'argument_list'), got = args(list, at), init = field(n, 'initializer') || kids(n).find((x) => x.type === 'initializer_expression');
      if (init) initial(init, at);
      if (!t) return null;
      const bare = t.as || t;
      if (bare.k !== 't') return { k: 'cast', t, e: null };
      const path = bare.n.split('.');
      let f = { k: 'name', n: path[0] };
      for (const p of path.slice(1)) f = { k: 'attr', o: f, n: p };
      Object.assign(f, { line: lineOf(n), call: true, made: true, args: got.a, full: bare.n }); if (got.kw) f.kw = got.kw;
      at.fn.refs.push(f);
      if (t.as) return { k: 'cast', t, e: null };
      return { k: 'call', f, a: got.a, made: true, line: lineOf(n), targs: bare.a };
    }
    case 'anonymous_object_creation_expression': many(kids(n).map((x) => (x.type === 'anonymous_object_member_declarator' ? kids(x).at(-1) : x)).filter((x) => x.type !== 'name_equals')); return null;
    case 'array_creation_expression': case 'implicit_array_creation_expression': case 'stackalloc_expression': { const t = field(n, 'type') && type(field(n, 'type')), i = kids(n).find((x) => x.type === 'initializer_expression'), e = i ? many(kids(i)).filter(Boolean) : []; return t ? { k: 'cast', t, e: null } : { k: 'seq', e }; }
    case 'initializer_expression': initial(n, at); return null;
    case 'lambda_expression': case 'anonymous_method_expression': return lambda(n, at, want);
    case 'this_expression': case 'this': return { k: 'this' };
    case 'base_expression': case 'base': return { k: 'super' };
    case 'element_access_expression': { const o = expr(field(n, 'expression'), at); many(kids(field(n, 'subscript')).map((x) => kids(x).at(-1) || x)); return { k: 'sub', o, i: null }; }
    case 'assignment_expression': {
      const left = field(n, 'left'), e = expr(field(n, 'right'), at);
      if (left.type === 'identifier') { const f = { k: 'name', n: left.text, line: lineOf(left), store: true }; at.fn.refs.push(f); at.fn.binds.push({ to: left.text, v: { k: 'expr', e, set: true } }); }
      else if (left.type === 'tuple_expression') { const to = kids(left).map((x) => { const y = kids(x).at(-1); if (y?.type === 'declaration_expression') { const t = type(field(y, 'type')); if (t) { at.fn.binds.push({ to: field(y, 'name').text, v: { k: 'type', t } }); return null; } return field(y, 'name')?.text; } return y?.type === 'identifier' ? y.text : (y && expr(y, at), null); }); at.fn.binds.push({ to, v: { k: 'expr', e } }); }
      else { const v = expr(left, at); if (v?.k === 'attr') v.store = true; if (v?.k === 'attr' && e) (at.fn.stores ||= []).push({ to: v, e }); }
      return e;
    }
    case 'await_expression': return { k: 'wait', e: expr(kids(n)[0], at) };
    case 'declaration_expression': { const t = type(field(n, 'type')), id = field(n, 'name'); if (id?.type === 'identifier') at.fn.binds.push({ to: id.text, v: t ? { k: 'type', t } : { k: 'none' } }); return null; }
    case 'is_pattern_expression': { const e = expr(field(n, 'expression'), at); pattern(field(n, 'pattern'), at, e); return { k: 'lit', t: 'bool' }; }
    case 'is_expression': expr(field(n, 'left') || kids(n)[0], at); return { k: 'lit', t: 'bool' };
    case 'declaration_pattern': case 'recursive_pattern': case 'constant_pattern': case 'var_pattern': pattern(n, at, at.subject); return null;
    case 'case_pattern_switch_label': case 'switch_expression_arm': { for (const x of kids(n)) if (/pattern$|^discard$/.test(x.type)) pattern(x, at, at.subject); else if (x.type === 'when_clause') many(kids(x)); return n.type === 'switch_expression_arm' ? expr(kids(n).at(-1), at) : null; }
    case 'switch_expression': { const l = kids(n), e = expr(l[0], at), arms = l.flatMap((x) => (x.type === 'switch_expression_arm' ? [x] : x.type === 'switch_expression_body' ? kids(x) : [])); return any(arms.map((x) => expr(x, { ...at, subject: e }))); }
    case 'conditional_expression': { expr(field(n, 'condition'), at); return any([expr(field(n, 'consequence'), at, want), expr(field(n, 'alternative'), at, want)]); }
    case 'binary_expression': { const op = n.text.slice(field(n, 'left').text.length).trim().slice(0, 2), l = expr(field(n, 'left'), at), r = field(n, 'right'), e = expr(r, at); compared(at, op, l, e, n); return op === '??' ? any([l, e]) : /^[+\-*/%&|^](?![&|])/.test(op) ? (op[0] === '+' && joined(l, e)) || { k: 'any', e: [l, e].filter(Boolean) } : { k: 'lit', t: 'bool' }; }
    case 'cast_expression': { const e = expr(field(n, 'value'), at); return { k: 'cast', t: type(field(n, 'type')), e }; }
    case 'as_expression': { const e = expr(field(n, 'left'), at); return { k: 'cast', t: type(field(n, 'right')), e }; }
    case 'default_expression': return { k: 'cast', t: type(field(n, 'type') || kids(n)[0]), e: null };
    case 'type_of_expression': case 'sizeof_expression': return { k: 'lit', t: 'Type' };
    case 'parenthesized_expression': case 'checked_expression': case 'ref_expression': case 'postfix_unary_expression': return expr(kids(n)[0], at, want);
    case 'prefix_unary_expression': { const e = expr(kids(n)[0], at); return /^!/.test(n.text) ? { k: 'lit', t: 'bool' } : e; }
    case 'tuple_expression': return { k: 'tup', e: kids(n).map((x) => expr(kids(x).at(-1), at)).map((x) => x || { k: 'none' }) };
    case 'query_expression': {
      const f = { ...blank('', `${at.q}<query>`, n), params: [], returns: [], yields: [], is: { lambda: true } }, own = { ...at, fn: f, scope: f };
      at.fn.lambdas.push(f);
      let out = null;
      for (const c of kids(n)) {
        if (c.type === 'from_clause' || c.type === 'join_clause') { const l = kids(c), i = l.findIndex((x) => x.type === 'identifier' && !isTypeBefore(l, x)), t = i > 0 ? type(l[i - 1]) : null, e = expr(l[i + 1], own); f.binds.push({ to: l[i].text, v: t ? { k: 'type', t } : { k: 'elem', e } }); for (const x of l.slice(i + 2)) expr(x, own); }
        else if (c.type === 'let_clause') { const l = kids(c); f.binds.push({ to: l[0].text, v: { k: 'expr', e: expr(l[1], own) } }); }
        else if (c.type === 'select_clause') out = expr(kids(c)[0], own); else many2(kids(c), own);
      }
      if (out) f.returns.push(out);
      return { k: 'seq', e: [{ k: 'call', f: { k: 'fn', fn: f }, a: [] }] };
    }
    case 'interpolated_string_expression': return text('string', kids(n).map((x) => (x.type === 'interpolation' ? expr(kids(x)[0], at) : x.text)));
    case 'string_literal': case 'verbatim_string_literal': case 'raw_string_literal': return text('string', [n.text.replace(/^@?"+|"+$/g, '')]);
    case 'character_literal': return { k: 'lit', t: 'char' };
    case 'integer_literal': return { k: 'lit', t: 'int' };
    case 'real_literal': return { k: 'lit', t: /f$/i.test(n.text) ? 'float' : /m$/i.test(n.text) ? 'decimal' : 'double' };
    case 'boolean_literal': return { k: 'lit', t: 'bool' };
    case 'null_literal': return { k: 'lit', t: 'null' };
    case 'throw_expression': many(kids(n)); return null;
    case 'with_expression': { const l = kids(n), e = expr(l[0], at); for (const x of l.slice(1)) initial(x, at); return e; }
    case 'predefined_type': case 'name_colon': case 'argument_list': case 'array_type': case 'nullable_type': return null;
    default: if (/_statement$|_declaration$|^block$/.test(n.type)) visit(n, at); else many(kids(n)); return null;
  }
}
const isTypeBefore = (l, x) => { const y = l[l.indexOf(x) + 1]; return y?.type === 'identifier' && l.length > 2; };
const many2 = (l, at) => l.forEach((x) => expr(x, at));
/** `{ Name = x, [k] = y, z }`: the names belong to what is being made. */
function initial(n, at) { for (const x of kids(n)) if (x.type === 'assignment_expression') { const r = field(x, 'right'); if (r.type === 'initializer_expression') initial(r, at); else expr(r, at); if (field(x, 'left').type !== 'identifier') expr(field(x, 'left'), at); } else if (x.type === 'initializer_expression') initial(x, at); else expr(x, at); }

// ---- what C# means by these facts

const none = () => new Set();
const NUMBER = /^(int|long|short|byte|uint|ulong|ushort|sbyte|float|double|decimal|nint|nuint|Int32|Int64|Double|Decimal)$/;
const BASIC = new Set(['int', 'long', 'short', 'byte', 'uint', 'ulong', 'ushort', 'sbyte', 'float', 'double', 'decimal', 'string', 'String', 'bool', 'char', 'void', 'nint', 'nuint', 'Guid', 'DateTime', 'DateTimeOffset', 'TimeSpan']);
const ONE = new Set(['First', 'FirstOrDefault', 'Last', 'LastOrDefault', 'Single', 'SingleOrDefault', 'ElementAt', 'ElementAtOrDefault', 'Find', 'FindLast', 'MaxBy', 'MinBy', 'Max', 'Min', 'Aggregate', 'Dequeue', 'Peek', 'Pop', 'GetValueOrDefault', 'GetOrAdd', 'AddOrUpdate', 'Add', 'GetAwaiter', 'GetResult', 'Random']);
const KEEP = new Set(['Where', 'OrderBy', 'OrderByDescending', 'ThenBy', 'ThenByDescending', 'Order', 'Reverse', 'Distinct', 'DistinctBy', 'Take', 'TakeWhile', 'TakeLast', 'Skip', 'SkipWhile', 'SkipLast', 'ToList', 'ToArray', 'ToHashSet', 'ToImmutableArray', 'ToImmutableList', 'ToImmutableHashSet', 'AsEnumerable', 'AsQueryable', 'AsNoTracking', 'AsTracking', 'Include', 'ThenInclude', 'Concat', 'Union', 'UnionBy', 'Intersect', 'Except', 'ExceptBy', 'Append', 'Prepend', 'DefaultIfEmpty', 'FindAll', 'AsReadOnly', 'ToQueue', 'AsSpan', 'Shuffle', 'ConfigureAwait', 'WithCancellation', 'IgnoreQueryFilters', 'AsSplitQuery', 'Clone', 'GetRange', 'Slice', 'AsParallel', 'ToListAsync', 'ToArrayAsync', 'GetEnumerator', 'AsMemory']);

export const policy = {
  ctor: '<init>', implicitThis: true, declares: true, overloads: true, shadow: true, entries: true, filesApart: true, index: ['this[]'], iterate: [['GetEnumerator', 'Current']],
  literal(a, t) { if (a.t === 'null') return !NUMBER.test(t.n || '') && t.n !== 'bool' && t.n !== 'char'; if (t.k !== 't') return false; if (/^(object|T\w*|dynamic)$/.test(t.n)) return true; if (a.t === 'int' || a.t === 'double' || a.t === 'float' || a.t === 'decimal') return NUMBER.test(t.n); if (a.t === 'string') return /^(string|String|IEnumerable|ReadOnlySpan)$/.test(t.n); return a.t === t.n; },
  basic: (t) => t.k === 't' && BASIC.has(t.n),

  open(r, mods2, config = []) {
    // `Outcome` and `Outcome<T>` are two types: a generic one is kept as Outcome`1, and under its bare name if that is free
    r.csTypes = new Map();  // full name -> class
    r.csSpaces = new Map(); // namespace -> { name -> class }
    r.csExt = new Map();    // name -> extension methods
    r.csTwins = new Map();  // a class -> others of the same full name, in other projects of the repository
    r.csEvery = { wide: [], imports: [] };
    const add = (c, pre, m, space) => {
      const n = c.tps.length ? `${c.name}\`${c.tps.length}` : c.name, full = pre + n, had = r.csTypes.get(full);
      if (had && had !== c && !(had.partial && c.partial)) { if (!r.csTwins.has(had)) r.csTwins.set(had, [had]); r.csTwins.get(had).push(c); }
      else if (had && had !== c) {
        for (const f of c.fns) { had.fns.push(f); Object.assign(r.owners.get(f), { cls: had }); }
        for (const k of c.classes) had.classes.includes(k) || had.classes.push(k);
        had.fields.push(...c.fields); had.bases.push(...c.bases); c.fns = []; c.same = had;
      } else if (!had) { r.csTypes.set(full, c); if (space) space.set(n, c); }
      for (const k of c.classes) add(k, `${pre}${c.name}.`, m, null);
    };
    for (const m of mods2) {
      for (const c of m.classes) { const ns = c.ns || ''; if (!r.csSpaces.has(ns)) r.csSpaces.set(ns, new Map()); add(c, ns ? `${ns}.` : '', m, r.csSpaces.get(ns)); }
      for (const f of m.ext || []) { if (!r.csExt.has(f.name)) r.csExt.set(f.name, []); r.csExt.get(f.name).push(f); }
      for (const w of m.wide) if (w.all) r.csEvery.wide.push(w);
      for (const i of m.imports) if (i.all) r.csEvery.imports.push(i);
    }
    for (const t of [r.csTypes, ...r.csSpaces.values()]) for (const [n, c] of [...t]) { const plain = n.replace(/`\d+$/, ''); if (!t.has(plain)) t.set(plain, c); }
    // `<Using Include="App.Models" />` in a project file: a using in every file under it
    r.csProjects = config.filter((c) => /\.(csproj|props|targets)$/.test(c.path)).map((c) => ({ dir: c.path.includes('/') ? c.path.slice(0, c.path.lastIndexOf('/') + 1) : '', wide: [...c.text.matchAll(/<Using\s+Include="([\w.]+)"(\s+Static="true")?/g)].map((x) => ({ from: x[1], fixed: !!x[2] })) })).filter((p) => p.wide.length);
    this.admit(r, mods2);
  },
  /** The namespaces a file uses, also those that others name for it. */
  admit(r, mods) { for (const m of mods) m.reach = [...m.wide, ...r.csEvery.wide, ...r.csProjects.filter((p) => m.path.startsWith(p.dir)).flatMap((p) => p.wide)]; },
  module: () => [],
  /** Of classes with one full name in several projects, the one nearest to this file. */
  pick(r, c, env) {
    const l = c && r.csTwins.get(c);
    if (!l) return c;
    const mine = env.mod.path.split('/'), near = (x) => { const p = r.owners.get(x).mod.path.split('/'); let k = 0; while (k < p.length && p[k] === mine[k]) k++; return k; };
    return [...l].sort((a, b) => near(b) - near(a))[0];
  },
  space: (env) => { for (let s = env.self; s;) { if (s.c.ns !== undefined) return s.c.ns; break; } return env.mod.ns || ''; },
  importValue(r, i) { const c = r.csTypes.get(i.from); return c ? new Set([r.klass(c)]) : none(); },
  /** The namespaces around the code from the inside out, then the ones it uses. */
  global(r, n, env) {
    const ns = policy.space(env), parts = ns ? ns.split('.') : [], get = (s) => r.csSpaces.get(s)?.get(n);
    for (let i = parts.length; i >= 0; i--) { const c = get(parts.slice(0, i).join('.')); if (c) return new Set([r.klass(policy.pick(r, c, env))]); }
    const alias = r.csEvery.imports.find((i) => i.as === n);
    if (alias) return policy.importValue(r, alias);
    const out = none();
    for (const w of env.mod.reach) {
      if (w.fixed) { const c = r.csTypes.get(w.from); if (c && r.has(r.klass(c), n)) for (const v of r.member(r.klass(c), n)) out.add(v); continue; }
      const c = get(w.from) || parts.map((_, i) => get([...parts.slice(0, parts.length - i), w.from].join('.'))).find(Boolean);
      if (c) out.add(r.klass(policy.pick(r, c, env)));
    }
    return out;
  },
  /** `Models.User`, `App.Models.User`: a name with its namespace, or part of it. */
  type(r, t, env) {
    if (BASIC.has(t.n)) return none();
    const n = t.a?.length ? `${t.n}\`${t.a.length}` : t.n;
    if (!t.n.includes('.')) {
      const c = policy.near(r, t.n, t.a?.length || 0, env) || [...policy.global(r, n, env)][0]?.c;
      return c && c.tps.length === (t.a?.length || 0) ? new Set([r.inst(c, t.a?.map((x) => r.type(x, env)))]) : null;
    }
    const c = policy.pick(r, policy.full(r, n, env) || policy.full(r, t.n, env), env);
    return c ? new Set([r.inst(c, t.a?.map((x) => r.type(x, env)))]) : null;
  },
  /** A type written inside the class around the code, or inside one it extends. */
  near(r, n, k, env) { for (let s = env.self; s;) { for (const b of r.line(s)) { const c = b.c.classes.find((x) => x.name === n && x.tps.length === k); if (c) return c; } const o = r.owners.get(s.c); s = o?.cls ? r.inst(o.cls) : null; } return null; },
  full(r, n, env) { const ns = policy.space(env), parts = ns ? ns.split('.') : []; for (let i = parts.length; i >= 0; i--) { const c = r.csTypes.get([...parts.slice(0, i), n].join('.')); if (c) return c; } for (const w of env.mod.reach) { const c = r.csTypes.get(`${w.from}.${n}`); if (c) return c; } return null; },

  /** `Models.User` in an expression, when `Models` is a namespace. */
  path(r, e, env) {
    // `pair.Value`, `tuple.Item2`
    const at = e.n === 'Key' ? 0 : e.n === 'Value' ? 1 : /^Item\d$/.test(e.n) ? +e.n.slice(4) - 1 : -1;
    if (at >= 0) { const out = none(); for (const v of r.expr(e.o, env)) if (v.k === 'tup') for (const x of v.l[at] || []) out.add(x); else if (v.k === 'of' && v.kind === 'wait' && at === 1) for (const x of v.s) out.add(x); if (out.size) return out; }
    if (e.n === 'Result') { const out = none(); for (const v of r.expr(e.o, env)) if (v.k === 'of' && v.kind === 'wait') for (const x of v.s) out.add(x); if (out.size) return out; }
    let n = e.n;
    for (let o = e.o; o; o = o.o) { if ((o.k !== 'attr' && o.k !== 'name') || !/^[A-Z]/.test(o.n)) return none(); n = `${o.n}.${n}`; }
    const c = policy.pick(r, policy.full(r, n, env), env);
    return c ? new Set([r.klass(c)]) : none();
  },

  callback(r, v, name, i) {
    if (v.k !== 'of') return null;
    if (/^(Aggregate|Zip|SelectMany|GroupJoin|Join)$/.test(name)) return name === 'Aggregate' ? (i === 1 ? v.s : null) : i === 0 ? v.s : null;
    if (/^(ContinueWith|Setup|SetupGet|Verify|Configure)$/.test(name)) return i === 0 ? (name === 'ContinueWith' ? new Set([v]) : v.s) : null;
    if (v.kind === 'map') return i === 0 ? new Set([r.tup([none(), v.s])]) : /^(AddOrUpdate|GetOrAdd)$/.test(name) ? v.s : null;
    return i === 0 || /^(Sort|OrderBy)$/.test(name) ? v.s : null;
  },

  /** Extension methods whose namespace is in reach and whose first parameter fits. */
  extension(r, e, env) {
    const l = e.k === 'attr' && r.csExt?.get(e.n);
    if (!l) return [];
    const on = r.expr(e.o, env), ns = policy.space(env), wide = env.mod.reach;
    const near = l.filter((f) => { const s = r.owners.get(f).cls?.ns ?? r.owners.get(f).mod.ns ?? ''; return ns === s || ns.startsWith(`${s}.`) || !s || wide.some((w) => w.from === s); });
    const fits = (f) => {
      const t = f.on;
      if (!t || f.tps?.includes(t.n) || /^(object|T)$/.test(t.n || '')) return true;
      if (!on.size) return e.o?.k === 'lit' ? t.n === e.o.t : near.length === 1 && l.length === 1;
      // `this Controller c`: a type from outside, which this class may well extend
      const outside = t.k === 't' && !r.type(t, r.env(f)).size;
      for (const v of on) {
        if (outside && v.k === 'inst') { if (r.line(v).some((b) => b.c.bases.some((x) => x?.n === t.n)) || near.length === 1 && r.line(v).some((b) => b.c.bases.some((x) => !r.type(x, r.classEnv(b.c)).size))) return true; continue; }
        if (v.k === 'of') { if (t.k === v.kind || t.k === 'seq' && v.kind === 'map') return true; continue; }
        if (v.k === 'inst') for (const w of r.type(t, r.env(f))) if (w.k === 'inst' && r.line(v).some((b) => b.c === w.c)) return true;
      }
      return false;
    };
    const ok = near.filter(fits), n = e.args?.length;
    const by = n === undefined ? ok : ok.filter((f) => { const p = f.params.slice(1); return n <= p.length && n >= p.filter((x) => !x.opt && !x.rest).length || p.some((x) => x.rest); });
    return by.length ? by : ok;
  },

  call(r, e, env) {
    const f = e.f, a = e.a;
    if (f?.k !== 'attr') return null;
    const n = f.n, out = none(); let hit = false;
    const back = () => { const s = none(); for (const x of a) if (x) for (const v of r.expr(x, env)) if (v.k === 'fn' || v.k === 'ret') for (const y of r.call(v)) s.add(y); return s; };
    for (const v of r.expr(f.o, env)) {
      if (v.k === 'fn' && (n === 'Invoke' || n === 'DynamicInvoke')) { hit = true; for (const x of r.call(v)) out.add(x); continue; }
      if (v.k === 'ret' && n === 'Invoke') { hit = true; for (const x of v.s) out.add(x); continue; }
      if (v.k === 'inst' && /^(ConfigureAwait|MemberwiseClone)$/.test(n)) { hit = true; out.add(v); continue; }
      if (v.k !== 'of') continue;
      hit = true;
      const base = n.replace(/Async$/, ''), wrap = (s) => (/Async$/.test(n) ? out.add(r.of('wait', s)) : s.forEach((x) => out.add(x)));
      if (n === 'Select' || n === 'ConvertAll' || n === 'SelectAwait') out.add(r.of('seq', back()));
      else if (n === 'SelectMany') { const s = none(); for (const x of back()) if (x.k === 'of') for (const y of x.s) s.add(y); out.add(r.of('seq', s)); }
      else if (n === 'OfType' || n === 'Cast') { const s = none(); for (const t of f.targs || []) for (const x of r.type(t, env)) s.add(x); out.add(r.of('seq', s)); }
      else if (n === 'GroupBy') out.add(r.of('seq', new Set([r.of('seq', v.s)]))); else if (n === 'ToLookup') out.add(r.of('map', new Set([r.of('seq', v.s)])));
      else if (/^(ToDictionary|ToImmutableDictionary|ToFrozenDictionary)/.test(n)) out.add(r.of('map', a.filter(Boolean).length > 1 ? new Set([...back()]) : v.s));
      else if (n === 'Chunk') out.add(r.of('seq', new Set([v])));
      else if (n === 'ContinueWith') out.add(r.of('wait', back()));
      else if (KEEP.has(base) || KEEP.has(n)) wrap(new Set([v]));
      if (ONE.has(base)) wrap(v.s);
    }
    if (hit) return out;
    const more = policy.extension(r, f, env);
    if (!more.length || [...r.expr(f, env)].length) return null;
    for (const x of more) for (const y of r.call(r.func(x, null), e, env)) out.add(y);
    return out;
  },
};
