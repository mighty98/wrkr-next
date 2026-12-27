// Go files to facts, and what Go needs from the resolver.
import path from 'node:path';
import { compared, endOf, field, grammar, joined, keyed, kids, lineOf, text } from './parse.mjs';

export const extensions = ['.go'];

export async function read(file, source) { return (await grammar('go'))(source, (root) => moduleOf(root, file)); }

const BASIC = new Set(['bool', 'string', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'byte', 'rune', 'float32', 'float64', 'complex64', 'complex128', 'any', 'comparable', 'error']);

function type(n) {
  if (!n) return null;
  switch (n.type) {
    case 'type_identifier': case 'identifier': return { k: 't', n: n.text, l: lineOf(n) };
    case 'qualified_type': return { k: 't', n: n.text.replace(/\s/g, ''), l: lineOf(n) };
    case 'generic_type': { const [h, args] = kids(n); return { k: 't', n: h.text.replace(/\s/g, ''), a: kids(args).map(type), l: lineOf(n) }; }
    case 'pointer_type': case 'parenthesized_type': case 'negated_type': case 'constraint_elem': case 'type_elem': return kids(n).length > 1 ? { k: 'or', t: kids(n).map(type) } : type(kids(n)[0]);
    case 'union_type': return { k: 'or', t: kids(n).map(type) };
    case 'slice_type': case 'array_type': case 'implicit_length_array_type': return { k: 'seq', t: type(field(n, 'element')) };
    case 'map_type': return { k: 'map', t: type(field(n, 'value')), key: type(field(n, 'key')) };
    case 'channel_type': return { k: 'wait', t: type(field(n, 'value')) };
    case 'function_type': return { k: 'fn', p: flat(field(n, 'parameters')).map((x) => x.t), r: result(field(n, 'result')) };
    case 'struct_type': case 'interface_type': return inline(n);
    default: return null;
  }
}

/** Parameters one by one: `a, b int` is two. */
function flat(list) {
  const out = [];
  for (const p of list ? kids(list) : []) {
    const rest = p.type === 'variadic_parameter_declaration', t = type(field(p, 'type')), names = kids(p).filter((x) => x.type === 'identifier'), own = names.length ? names : [null];
    for (const x of own) out.push({ n: x ? x.text : null, t, node: field(p, 'type'), rest: rest ? 'seq' : null });
  }
  return out;
}
function result(n) {
  if (!n) return null;
  if (n.type !== 'parameter_list') return type(n);
  const l = flat(n);
  return l.length === 1 ? l[0].t : { k: 'tup', t: l.map((x) => x.t) };
}
/** A signature as text without package names, to tell whether a type has the method an interface asks for. */
const plain = (n) => (n ? n.text.replace(/\b\w+\./g, '').replace(/\s+/g, '').replace(/interface\{\}/g, 'any') : '');
const shape = (n) => `(${flat(field(n, 'parameters')).map((p) => (p.rest ? '...' : '') + plain(p.node)).join(',')})${field(n, 'result')?.type === 'parameter_list' ? flat(field(n, 'result')).map((p) => plain(p.node)).join(',') : plain(field(n, 'result'))}`;

const blank = (name, q, n) => ({ name, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });

function moduleOf(root, file) {
  const mod = { path: file, lang: 'go', pkg: '', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], methods: [], dots: [], names: [] };
  const at = { mod, fn: mod, scope: mod, q: '', vars: null, made: { n: 1 } };
  around = at; unnamed = 0;
  // a program writes more of this package, perhaps into files that git does not have
  if (root.descendantsOfType('comment').some((c) => /^\/\/go:generate\s/.test(c.text))) mod.generates = true;
  for (const n of kids(root)) {
    if (n.type === 'package_clause') mod.pkg = kids(n)[0].text;
    else if (n.type === 'import_declaration') for (const i of n.descendantsOfType('import_spec')) {
      const from = field(i, 'path').text.slice(1, -1), as = field(i, 'name');
      if (as?.type === 'dot') mod.dots.push({ from }); else if (as?.type !== 'blank_identifier') mod.imports.push({ as: as?.text || from.split('/').pop(), from, name: '*', given: !!as });
    } else visit(n, at);
  }
  return mod;
}

function typeParams(n, x) {
  x.tps = []; x.bounds = [];
  const l = field(n, 'type_parameters');
  for (const p of l ? kids(l) : []) for (const name of kids(p).filter((c) => c.type === 'identifier')) { x.tps.push(name.text); x.bounds.push(type(field(p, 'type'))); }
}

/** `type Name ...`, at the top of a file or inside a function. */
function typeOf(n, at) {
  const name = field(n, 'name').text, t = field(n, 'type');
  if (n.type === 'type_alias') { if (at.fn === at.mod) at.mod.names.push({ name, q: name, start: lineOf(n), end: endOf(n), kind: 'type' }); at.fn.binds.push({ to: name, v: { k: 'type', t: type(t) } }); return; }
  const c = { ...blank(name, at.q + name, n), bases: [], fields: [], kind: 'named' };
  typeParams(n, c);
  at.scope.classes.push(c);
  if (t.type === 'struct_type' || t.type === 'interface_type') members(t, c); else c.under = type(t);
}
function members(t, c) {
  c.kind = t.type.split('_')[0];
  if (c.kind === 'struct') { fields(t, c); return; }
  for (const m of kids(t)) {
    if (m.type === 'method_spec' || m.type === 'method_elem') { const f = { ...blank(field(m, 'name').text, `${c.q}.${field(m, 'name').text}`, m), params: flat(field(m, 'parameters')).map(({ n: x, t: y, rest }) => ({ n: x, t: y, rest })), ret: result(field(m, 'result')), returns: [], yields: [], is: { abstract: true }, sig: shape(m) }; c.fns.push(f); }
    else { const base = type(m); if (base) c.bases.push(base); }
  }
}
function fields(t, c) {
  for (const list of kids(t)) for (const f of kids(list)) {
    if (f.type !== 'field_declaration') continue;
    const names = kids(f).filter((x) => x.type === 'field_identifier'), tn = field(f, 'type'), ft = type(tn);
    const tag = field(f, 'tag')?.text.slice(1, -1);
    for (const x of names) c.fields.push({ n: x.text, t: ft, e: null, line: lineOf(x), ...(tag ? { tag } : {}) });
    if (!names.length && ft?.n) { c.bases.push(ft); c.fields.push({ n: ft.n.split('.').pop(), t: ft, e: null }); }
  }
}
/** `struct { ... }` or `interface { ... }` written where a type is expected: a type of the code around it. */
let around = null, unnamed = 0;
function inline(n) {
  if (!kids(n).some((x) => kids(x).length)) return null;
  const c = { ...blank(`<type ${++unnamed}>`, `${around.q}<type>`, n), bases: [], fields: [], tps: [], bounds: [] };
  around.scope.classes.push(c);
  members(n, c);
  return { k: 't', n: c.name };
}
/** Work inside a function, whose unnamed types belong to it. */
function within(at, work) { const was = around; around = at; try { work(); } finally { around = was; } }

function func(n, at) {
  const name = field(n, 'name').text, recv = field(n, 'receiver'), f = { ...blank(name, at.q + name, n), params: [], ret: result(field(n, 'result')), returns: [], yields: [], is: {}, sig: shape(n) };
  typeParams(n, f);
  const own = { ...at, fn: f, scope: f, q: `${f.q}.`, vars: new Map(), made: { n: 1 } };
  if (recv) {
    const r = flat(recv)[0], t = r?.t;
    if (t?.n) { f.q = `${t.n}.${name}`; own.q = `${f.q}.`; f.tps = (t.a || []).map((x) => x?.n); f.params.push({ n: r.n, self: true }); own.vars.set(r.n, r.n); at.mod.methods.push({ of: t.n, f }); } else at.mod.fns.push(f);
  } else at.mod.fns.push(f);
  within(own, () => { params(n, f, own); if (field(n, 'body')) block(field(n, 'body'), own); });
}
function params(n, f, at) {
  for (const p of flat(field(n, 'parameters'))) { f.params.push({ n: p.n, t: p.t, rest: p.rest }); if (p.n) at.vars.set(p.n, p.n); }
  const r = field(n, 'result');
  if (r?.type === 'parameter_list') for (const p of flat(r)) if (p.n) { at.vars.set(p.n, p.n); f.binds.push({ to: p.n, v: { k: 'type', t: p.t } }); }
}

// ---- scopes: every variable gets a name of its own, so that one declared again further in, or named after a package
// (`bus := bus.New()`), is not taken for the other
const inner = (at) => ({ ...at, vars: at.vars && new Map(at.vars), here: new Set() });
function declare(name, at) {
  if (!at.vars || name === '_') return name === '_' ? null : name;
  if (at.here?.has(name)) return at.vars.get(name);
  const own = `${name}'${++at.made.n}`;
  at.vars.set(name, own);
  at.here?.add(name);
  return own;
}
const known = (name, at) => at.vars?.get(name) || name;
function block(n, at) { const own = inner(at); walk(n, own); }
function walk(n, at) { for (const c of kids(n)) visit(c, at); }

/** `a, b := f()` and `v, ok := m[k]`: which value each name gets. */
function assign(names, values, at, t) {
  const e = values.map((v) => expr(v, at));
  if (names.length > 1 && values.length === 1 && !t) {
    // a call gives a value for each name; a map, a channel or a type test gives one value and whether it was there
    if (values[0].type === 'call_expression') at.fn.binds.push({ to: names, v: { k: 'expr', e: e[0] } });
    else if (names[0]) at.fn.binds.push({ to: names[0], v: { k: 'expr', e: e[0] } });
    return;
  }
  names.forEach((x, i) => { if (x && (t || e[i])) at.fn.binds.push({ to: x, v: { k: 'join', of: [...(t ? [{ k: 'type', t }] : []), ...(e[i] || t?.k === 'seq' || t?.k === 'map' ? [{ k: 'fallback', e: e[i] || nothingOf(t) }] : [])] } }); });
}
/** `new(Order)`, `make(map[string]any)`: a value of a type, a list or a map with nothing in it. */
const nothingOf = (t) => ({ k: 'cast', t, e: null, ...(t.k === 'seq' ? { given: { k: 'seq', e: [] } } : t.k === 'map' ? { given: { k: 'map', e: [], keys: [] } } : {}) });

function visit(n, at) {
  switch (n.type) {
    case 'function_declaration': case 'method_declaration': func(n, at); return;
    case 'type_declaration': for (const s of kids(n)) typeOf(s, at); return;
    case 'var_declaration': case 'const_declaration': case 'var_spec_list': for (const s of kids(n)) visit(s, at); return;
    case 'var_spec': case 'const_spec': {
      const names = kids(n).filter((x) => x.type === 'identifier'), v = field(n, 'value'), tn = field(n, 'type'), t = type(tn), values = v ? kids(v) : [];
      if (at.fn === at.mod) for (const x of names) if (x.text !== '_') at.mod.names.push({ name: x.text, q: x.text, start: lineOf(n), end: endOf(n), kind: 'value' });
      late(names, values, at, t);
      return;
    }
    case 'short_var_declaration': late(kids(field(n, 'left')), kids(field(n, 'right')), at, null); return;
    case 'assignment_statement': {
      const left = kids(field(n, 'left')), right = kids(field(n, 'right'));
      // `body["x"] = 1`: put in, not taken out
      const names = left.map((l) => {
        if (l.type === 'identifier') return l.text !== '_' ? known(l.text, at) : null;
        const e = expr(l, at);
        if (l.type === 'index_expression' && e.e[0].key !== undefined) { e.e[0].set = true; return { put: e.e[0] }; }
        return l.type === 'selector_expression' && e?.k === 'attr' ? { field: e } : null;
      }), before = at.fn.binds.length;
      assign(names, right, at, null);
      // `s.router = mux.NewRouter()`: what a field is given
      const fresh = at.fn.binds.splice(before);
      for (const b of fresh) if (b.to?.put) b.to.put.gives = b.v.of[0].e; else if (b.to?.field) (at.fn.stores ||= []).push({ to: b.to.field, e: b.v.of[0].e }); else at.fn.binds.push({ ...b, v: { ...b.v, set: true } });
      return;
    }
    case 'block': block(n, at); return;
    case 'if_statement': { const own = inner(at); if (field(n, 'initializer')) visit(field(n, 'initializer'), own); expr(field(n, 'condition'), own); visit(field(n, 'consequence'), own); if (field(n, 'alternative')) visit(field(n, 'alternative'), own); return; }
    case 'for_statement': {
      const own = inner(at);
      for (const c of kids(n)) {
        if (c.type !== 'range_clause') { visit(c, own); continue; }
        const e = expr(field(c, 'right'), own), l = field(c, 'left') ? kids(field(c, 'left')) : [], fresh = /:=/.test(c.text.slice(0, (field(c, 'right').startIndex - c.startIndex) || undefined));
        const names = l.map((x) => (x.type !== 'identifier' || x.text === '_' ? null : fresh ? declare(x.text, own) : known(x.text, own)));
        if (names[0]) at.fn.binds.push({ to: names[0], v: { k: 'first', e } });
        if (names[1]) at.fn.binds.push({ to: names[1], v: { k: 'expr', e: { k: 'sub', o: e, i: null } } });
      }
      return;
    }
    case 'type_switch_statement': {
      const own = inner(at), as = field(n, 'alias') && kids(field(n, 'alias'))[0];
      if (field(n, 'initializer')) visit(field(n, 'initializer'), own);
      const e = expr(field(n, 'value'), own);
      for (const c of kids(n)) if (c.type === 'type_case' || c.type === 'default_case') {
        const mine = inner(own), ts = kids(c).filter((x) => /_type$|^type_identifier$|^nil$/.test(x.type));
        if (as) { const name = declare(as.text, mine), own2 = ts.length === 1 && type(ts[0]) && ts[0].text !== 'nil'; if (name) at.fn.binds.push({ to: name, v: own2 ? { k: 'type', t: type(ts[0]) } : { k: 'expr', e } }); }
        for (const x of kids(c)) if (!ts.some((y) => y.id === x.id)) visit(x, mine);
      }
      return;
    }
    case 'expression_switch_statement': case 'select_statement': case 'expression_case': case 'default_case': case 'communication_case': walk(n, inner(at)); return;
    case 'receive_statement': {
      const l = field(n, 'left') ? kids(field(n, 'left')) : [], fresh = /:=/.test(n.text), v = field(n, 'right');
      if (l.length) { if (fresh) late(l, [v], at, null); else assign(l.map((x) => (x.type === 'identifier' ? known(x.text, at) : null)), [v], at, null); } else expr(v, at);
      return;
    }
    case 'return_statement': { const l = kids(n)[0] ? kids(kids(n)[0]).map((x) => expr(x, at)) : []; if (l.length) at.fn.returns?.push(l.length === 1 ? l[0] : { k: 'tup', e: l }); return; }
    case 'labeled_statement': for (const c of kids(n)) if (c.type !== 'label_name') visit(c, at); return;
    case 'break_statement': case 'continue_statement': case 'goto_statement': case 'fallthrough_statement': return;
    case 'expression_statement': case 'go_statement': case 'defer_statement': case 'inc_statement': case 'dec_statement': case 'send_statement': case 'statement_list': case 'for_clause': case 'expression_list': case 'ERROR': walk(n, at); return;
    default: expr(n, at);
  }
}
/** Names come into being after their values are worked out: `x := x.next`. */
function late(names, values, at, t) {
  const slots = names.map(() => null), before = at.fn.binds.length;
  const marks = names.map((x, i) => `\u0000${i}`);
  assign(names.map((x, i) => (x.type === 'identifier' && x.text !== '_' ? marks[i] : null)), values, at, t);
  names.forEach((x, i) => { if (x.type === 'identifier' && x.text !== '_') slots[i] = declare(x.text, at); });
  const real = (to) => (Array.isArray(to) ? to.map(real) : typeof to === 'string' && to[0] === '\u0000' ? slots[+to.slice(1)] : to);
  for (const b of at.fn.binds.slice(before)) b.to = real(b.to);
}

function expr(n, at) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at)).filter(Boolean);
  switch (n.type) {
    case 'identifier': case 'type_identifier': case 'package_identifier': { if (n.text === '_') return null; const e = { k: 'name', n: known(n.text, at), line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'selector_expression': { const p = field(n, 'field'), e = { k: 'attr', o: expr(field(n, 'operand'), at), n: p.text, line: lineOf(p) }; at.fn.refs.push(e); return e; }
    case 'call_expression': {
      const fn = field(n, 'function'), list = kids(field(n, 'arguments')), a = [];
      if (fn.type === 'identifier' && !at.vars?.has(fn.text)) {
        const t = list[0] && type(/_type$|^type_identifier$|^identifier$/.test(list[0].type) ? list[0] : null);
        if ((fn.text === 'new' || fn.text === 'make') && t) { many(list.slice(1)); return nothingOf(t); }
        if (fn.text === 'append') { const l = list.map((x) => expr(x, at)); return { k: 'any', e: [l[0], { k: 'seq', e: list[1] && !/\.\.\.\s*\)$/.test(field(n, 'arguments').text) ? l.slice(1).filter(Boolean) : [] }].filter(Boolean) }; }
        if (/^(len|cap|copy|delete|close|panic|print|println|recover|min|max|clear|complex|real|imag)$/.test(fn.text)) { const l = list.map((x) => expr(x, at)); return fn.text === 'min' || fn.text === 'max' ? { k: 'any', e: l.filter(Boolean) } : { k: 'lit', t: 'int' }; }
        if (BASIC.has(fn.text)) { many(list); return { k: 'lit', t: fn.text }; }
      }
      // `[]Handler(x)`, `(*User)(p)`: a conversion
      const cast = /_type$/.test(fn.type) ? type(fn) : null;
      if (cast) { many(list); return { k: 'cast', t: cast, e: null }; }
      const f = expr(fn, at);
      if (f && (f.k === 'name' || f.k === 'attr')) { f.call = true; f.args = a; }
      a.push(...list.map((x) => expr(x, at)));
      if (/\.\.\.\s*,?\s*\)$/.test(field(n, 'arguments').text)) a.rest = true;
      const targs = field(n, 'type_arguments'), e = { k: 'call', f, a, line: lineOf(n), ...(targs ? { targs: kids(targs).map(type) } : {}) };
      a.forEach((x, i) => { if (x?.k === 'fn') x.fn.arg = { call: e, i }; });
      return e;
    }
    case 'type_instantiation_expression': case 'generic_type': return expr(kids(n)[0], at);
    case 'qualified_type': { const [o, p] = kids(n), e = { k: 'attr', o: expr(o, at), n: p.text, line: lineOf(p) }; at.fn.refs.push(e); return e; }
    case 'func_literal': {
      const f = { ...blank('', `${at.q}<func>`, n), params: [], ret: result(field(n, 'result')), returns: [], yields: [], is: { lambda: true } };
      at.fn.lambdas.push(f);
      const own = { ...at, fn: f, scope: f, vars: new Map(at.vars || []), here: new Set() };
      within(own, () => {
        for (const p of flat(field(n, 'parameters'))) { const name = p.n && declare(p.n, own); f.params.push({ n: name || null, t: p.t, rest: p.rest }); }
        const r = field(n, 'result');
        if (r?.type === 'parameter_list') for (const p of flat(r)) if (p.n) { const name = declare(p.n, own); if (name) f.binds.push({ to: name, v: { k: 'type', t: p.t } }); }
        block(field(n, 'body'), own);
      });
      return { k: 'fn', fn: f };
    }
    case 'composite_literal': {
      const t = type(field(n, 'type'));
      return { k: 'cast', t, e: null, given: literal(field(n, 'body'), at) };
    }
    case 'unary_expression': { const op = n.text[0], e = expr(field(n, 'operand'), at); return /^<-/.test(n.text) ? { k: 'wait', e } : op === '&' || op === '*' ? e : { k: 'lit', t: op === '!' ? 'bool' : 'int' }; }
    case 'binary_expression': { const l = expr(field(n, 'left'), at), r = expr(field(n, 'right'), at); compared(at, field(n, 'operator')?.text, l, r, n); return field(n, 'operator')?.text !== '+' ? { k: 'lit', t: 'bool' } : joined(l, r) || { k: 'lit', t: 'number', p: [l, r] }; }
    case 'parenthesized_expression': { const x = kids(n)[0]; return expr(x?.type === 'pointer_type' ? kids(x)[0] : x, at); }
    case 'pointer_type': return expr(kids(n)[0], at);
    case 'index_expression': { const e = { k: 'sub', o: expr(field(n, 'operand'), at), i: null }; keyed(e, expr(field(n, 'index'), at), lineOf(n), at); return { k: 'any', e: [e, { k: 'generic', o: e.o }] }; }
    case 'slice_expression': { const o = expr(field(n, 'operand'), at); many(kids(n).slice(1)); return { k: 'sub', o, i: 'slice' }; }
    case 'type_assertion_expression': expr(field(n, 'operand'), at); return { k: 'cast', t: type(field(n, 'type')), e: null };
    case 'interpreted_string_literal': case 'raw_string_literal': return text('string', [n.text.slice(1, -1)]);
    case 'int_literal': case 'float_literal': case 'imaginary_literal': case 'rune_literal': case 'iota': return { k: 'lit', t: 'int' };
    case 'true': case 'false': return { k: 'lit', t: 'bool' };
    case 'nil': return null;
    case 'variadic_argument': return expr(kids(n)[0], at);
    default: if (/_statement$|_declaration$|^block$/.test(n.type)) visit(n, at); else if (!/_type$/.test(n.type)) many(kids(n)); return null;
  }
}
/** `{Name: x, y}`: a field's name is not a use of anything, a value is. What it holds, as a map: { k: 'map', e, keys }. */
function literal(n, at) {
  const m = { k: 'map', e: [], keys: [] };
  for (const x of n ? kids(n) : []) {
    let key = null, v = x, also = null;
    if (x.type === 'keyed_element') { const k = kids(x)[0], name = kids(k)[0]; v = kids(x)[1]; key = name?.type === 'identifier' && !at.vars?.has(name.text) ? name.text : element(k, at)?.v ?? null; if (key === null && name?.type === 'identifier') also = name.text; }
    // `API{srv: srv}`: the field in a struct, the variable in a map; only the type can tell
    if (also) (m.fields ||= {})[also] = m.e.length;
    m.e.push(element(v, at)); m.keys.push(key);
  }
  return m;
}
function element(n, at) { const x = n?.type === 'literal_element' ? kids(n)[0] : n; return !x ? null : x.type === 'literal_value' ? literal(x, at) : expr(x, at); }

// ---- what Go means by these facts

const none = () => new Set();
const dir = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Every method a type has, its own before those of what is embedded in it. */
function methodsOf(r, c) { const out = new Map(); for (const b of r.line(r.inst(c))) for (const f of b.c.fns || []) if (!out.has(f.name)) out.set(f.name, f); return out; }
const fits = ([i, asks], [c, has]) => asks.size > 0 && [...asks].every(([n, f]) => { const g = has.get(n); return g && (g === f || i.tps.length > 0 || c.tps?.length || g.sig === f.sig); });
const under = (r, i, c) => { if (!r.subs.has(i)) r.subs.set(i, new Set()); r.subs.get(i).add(c); };

export const policy = {
  embeds: true,
  declares: true,

  /** A package is a folder: its files share one scope, and a method may be written in any of them. */
  open(r, mods, config) {
    r.goPackages = new Map();   // folder + package name -> { path, lang, names }
    r.folders = new Map();    // folder -> the package others import
    r.goNames = r.around?.folders || null;   // folder -> what its package is called, from an earlier look
    r.goShapes = { types: [], faces: [], having: new Map() };
    r.roots = config.filter((c) => /(^|\/)go\.mod$/.test(c.path)).map((c) => ({ at: dir(c.path), name: /^\s*module\s+"?([^\s"]+)/m.exec(c.text)?.[1] })).filter((x) => x.name);
    // `replace example.com/lib => ./lib`: a copy of a library kept in the project, under the library's name
    for (const c of config) if (/(^|\/)go\.mod$/.test(c.path)) for (const x of c.text.matchAll(/^\s*(?:replace\s+)?([^\s=>(]+)(?:\s+v\S+)?\s*=>\s*(\S+)/gm)) {
      const at = x[2][0] === '.' ? path.posix.join(dir(c.path), x[2]).replace(/^\.$|\/$/g, '') : r.roots.find((g) => g.name === x[2])?.at;
      if (at !== undefined) r.roots.push({ at, name: x[1] });
    }
    r.roots.sort((a, b) => b.name.length - a.name.length);
    this.admit(r, mods);
  },

  /** Puts files into their packages, and methods on their types. */
  admit(r, mods) {
    const touched = new Map();
    for (const m of mods) {
      const key = `${dir(m.path)}#${m.pkg}`;
      if (!r.goPackages.has(key)) r.goPackages.set(key, { path: key, lang: 'go', mods: [], pkg: m.pkg });
      const p = r.goPackages.get(key);
      p.mods.push(m);
      m.home = p;
      if (!touched.has(p)) touched.set(p, []);
      touched.get(p).push(m);
      if (!/_test$/.test(m.pkg) && !(r.folders.get(dir(m.path))?.pkg !== 'main' && m.pkg === 'main' && r.folders.has(dir(m.path)))) r.folders.set(dir(m.path), p);
    }
    for (const [p, fresh] of touched) {
      const t = r.tables.get(p) || new Map();
      for (const m of fresh) {
        const put = (n) => { if (!n) return; if (!t.has(n)) t.set(n, []); if (!t.get(n).some((x) => x.m === m)) t.get(n).push({ k: 'in', m, n }); };
        for (const f of m.fns) put(f.name);
        for (const c of m.classes) put(c.name);
        for (const b of m.binds) for (const n of [b.to].flat()) put(n);
      }
      r.tables.set(p, t);
      const classes = new Map();
      for (const m of p.mods) for (const c of m.classes) { if (!classes.has(c.name)) classes.set(c.name, []); classes.get(c.name).push([m, c]); }
      for (const m of fresh) for (const { of, f } of m.methods) {
        // a type can be written once for each platform. One file is for one build: a method belongs to the type beside it, and where
        // there is none beside it, to each of them
        const all = classes.get(of) || [], beside = all.filter(([x]) => x === m), [c, ...more] = (beside.length ? beside : all).map(([, x]) => x).toReversed();
        if (!c) { m.fns.push(f); r.owners.set(f, { kind: 'fn', mod: m, cls: null, up: null }); r.own(f, m, null, f); continue; }
        // a method names the type's parameters itself: `func (s *Set[E]) Has(e E)`
        if (f.tps?.length && c.tps?.length) { f.bounds = f.tps.map((_, i) => ({ k: 't', n: c.tps[i] })); if (f.tps.every((x, i) => x === c.tps[i])) { f.tps = []; f.bounds = []; } } else f.tps = [];
        for (const x of [c, ...more]) x.fns.push(f);
        r.owners.set(f, { kind: 'fn', mod: m, cls: c, up: null });
        r.own(f, m, null, f);
      }
    }
    for (const m of mods) for (const i of m.imports) if (!i.given) {
      // (what a package is called is known without opening it: opening all that every file imports would be the whole project)
      const pkg = r.goNames ? r.quiet(() => policy.package(r, i.from))?.pkg || r.goNames.get(policy.folder(r, i.from)) : policy.package(r, i.from)?.pkg;
      if (pkg) i.as = pkg; else i.as = i.as.replace(/^go-|\.v\d+$|-go$/g, '').replace(/^v\d+$/, i.from.split('/').at(-2) || i.as);
    }
  },
  /** The folder of the project an import names, or null. */
  folder(r, from) { for (const g of r.roots) if (from === g.name || from.startsWith(`${g.name}/`)) return [g.at, from.slice(g.name.length + 1)].filter(Boolean).join('/'); return null; },

  package(r, from) {
    for (const g of r.roots) if (from === g.name || from.startsWith(`${g.name}/`)) { const at = [g.at, from.slice(g.name.length + 1)].filter(Boolean).join('/'), p = r.folders.get(at); if (p) return p; if (r.known && !r.still) { r.folder(`${at}/`); const q = r.folders.get(at); if (q) return q; } }
    return null;
  },

  /** Which types have every method an interface asks for: Go decides that by the methods, not by a declaration. */
  close(r, mods) {
    const { types, faces, having } = r.goShapes, fresh = { types: [], faces: [] };
    const every = (x) => [...x.classes || [], ...[...x.fns || [], ...x.lambdas || []].flatMap(every)].flatMap((c) => [c, ...every({ classes: c.classes, fns: c.fns })]);
    for (const c of new Set(mods.flatMap(every))) fresh[c.kind === 'interface' ? 'faces' : 'types'].push([c, methodsOf(r, c)]);
    for (const x of fresh.types) { types.push(x); for (const n of x[1].keys()) { if (!having.has(n)) having.set(n, []); having.get(n).push(x); } }
    for (const face of faces) for (const x of fresh.types) if (fits(face, x)) under(r, face[0], x[0]);
    for (const face of fresh.faces) {
      faces.push(face);
      let few = null;
      for (const n of face[1].keys()) { const l = having.get(n) || []; if (!few || l.length < few.length) few = l; }
      for (const x of few || []) if (fits(face, x)) under(r, face[0], x[0]);
    }
  },
  /** Looks at the types of these files for those that stand behind an interface, with what they are made of opened as well. */
  fill(r, c, paths) {
    const face = c.kind === 'interface' ? [c, methodsOf(r, c)] : null;
    for (const p of paths) { const m = r.mods.get(p); for (const x of m?.lang === 'go' ? m.classes : []) { r.extend(x); if (face && x.kind !== 'interface' && fits(face, [x, methodsOf(r, x)])) under(r, c, x); } }
  },

  module(r, i) { const p = policy.package(r, i.from); return p ? [p] : []; },
  importValue(r, i) { const p = policy.package(r, i.from); return p ? new Set([r.mod(p)]) : none(); },

  /** The files whose top-level names this file has without importing them. */
  siblings: (r, m) => m.home?.mods || m.mods || [],

  /** A name from another file of the package, or from `import . "x"`. */
  global(r, n, env) {
    const m = env.mod, out = none();
    for (const p of [m.home, ...m.dots.map((d) => policy.package(r, d.from))]) if (p && r.tables.get(p)?.has(n)) for (const v of r.exported(p, n, true) || []) out.add(v);
    return out;
  },
  type(r, t, env) { return !t.n.includes('.') && BASIC.has(t.n) && !r.lookup(t.n, env).size ? none() : null; },

  callback: () => null,
  call: () => null,
};
