// Ruby files to facts, and what Ruby (and Rails) needs from the resolver.
//
// Ruby writes no types. What a value is comes from where it was made (`User.new`, `User.find`), from the declarations
// Rails reads (`has_many :posts`), and from what callers pass in.
import { endOf, field, grammar, joined, keyed, kids, lineOf, text } from './parse.mjs';

export const extensions = ['.rb', '.rake'];

export async function read(path, text) { return (await grammar('ruby'))(text, (root) => moduleOf(root, path)); }

const blank = (name, q, n) => ({ name, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });
const THIS = { k: 'this' };

function moduleOf(root, path) {
  const mod = { path, lang: 'ruby', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], consts: [], wide: [] };
  expr(root, { mod, fn: mod, scope: mod, cls: null, nest: [], vars: new Set(), body: false, name: null });
  return mod;
}

const camel = (s) => s.replace(/^:/, '').split('/').map((p) => p.split('_').map((w) => w && w[0].toUpperCase() + w.slice(1)).join('')).join('::');
const single = (s) => (/(ss|us|is)$/.test(s) ? s : s.replace(/ies$/, 'y').replace(/(x|ch|sh|ss)es$/, '$1').replace(/([^s])s$/, '$1'));
const symbol = (n) => (n?.type === 'simple_symbol' ? n.text.slice(1).replace(/^"|"$/g, '') : n?.type === 'string' && kids(n).length === 1 && kids(n)[0].type === 'string_content' ? n.text.slice(1, -1) : null);
const constant = (text, at) => { const parts = text.split('::'); let e = parts[0] === '' ? { k: 'const', n: parts[1], nest: [], line: 0 } : { k: 'const', n: parts[0], nest: at.nest, line: 0 }; for (const p of parts.slice(parts[0] === '' ? 2 : 1)) e = { k: 'const', n: p, o: e, line: 0 }; return e; };
const made = (e) => ({ k: 'made', t: { k: 'of', e } });

/** `class A::B < C` and `module M`; the same class may be opened again anywhere. */
function classOf(n, at) {
  const name = field(n, 'name').text, q = [...(name.startsWith('::') ? [] : at.nest.slice(0, 1)), name.replace(/^::/, '')].join('::');
  const c = open(q, n, at, n.type === 'module' ? 'module' : 'class');
  const sup = field(n, 'superclass'), own = inside(c, at), s = sup && kids(sup)[0];
  if (s) { const e = expr(s, { ...at, body: false }); if (s.type === 'call') struct(s, c, own); else c.bases.push(made(e)); }
  if (field(n, 'body')) expr(field(n, 'body'), own);
}
function open(q, n, at, kind) {
  const c = { ...blank(q.split('::').pop(), q, n), bases: [], mixed: [], before: [], extends: [], fields: [], tps: [], bounds: [], kind };
  at.scope.classes.push(c);
  return c;
}
const inside = (c, at) => ({ ...at, fn: c, scope: c, cls: c, nest: [c.q, ...at.nest], vars: new Set(), body: true, fixed: false, name: null });
/** `Struct.new(:a, :b)`: a class with those fields. */
function struct(n, c, at) {
  for (const a of kids(field(n, 'arguments') || n)) { const s = symbol(a); if (s) { c.fns.push(implied(s, c, a, { k: 'attr', o: THIS, n: `@${s}` })); c.fields.push({ n: `@${s}`, t: null, e: null }); } }
  if (field(n, 'block')) expr(field(field(n, 'block'), 'body'), at);
}
/** A method a declaration makes (`attr_reader :user`): it has a value, but no code of its own to point at. */
const implied = (name, c, n, e, fixed) => ({ ...blank(name, `${c.q}${fixed ? '.' : '#'}${name}`, n), params: [], ret: null, returns: e ? [e] : [], yields: [], is: { implied: true, overload: true, static: !!fixed } });

function method(n, at) {
  const name = field(n, 'name').text, obj = field(n, 'object'), fixed = !!obj || at.fixed, c = obj && obj.type === 'constant' && obj.text !== at.cls?.name ? null : at.cls;
  const f = { ...blank(name, c ? `${c.q}${fixed ? '.' : '#'}${name}` : name, n), params: [], ret: null, returns: [], yields: [], is: {} };
  if (fixed && c) f.is.static = true;
  if (at.maybe) f.maybe = true;
  if (name === 'initialize' && c && !fixed) f.is.ctor = true;
  const own = { ...at, fn: f, scope: f, vars: new Set(), body: false, name, meth: f };
  params(field(n, 'parameters'), f, own);
  const v = field(n, 'body') && expr(field(n, 'body'), own);
  if (v) f.returns.push(v);
  (c && at.scope === c ? c : at.scope).fns.push(f);
  return { k: 'lit', t: 'symbol' };
}
function params(ps, f, at) {
  for (const p of ps ? kids(ps) : []) {
    if (p.type === 'destructured_parameter') { f.params.push({ n: kids(p).map((x) => (x.type === 'identifier' ? declare(x.text, at) : null)) }); continue; }
    const id = p.type === 'identifier' ? p : field(p, 'name');
    if (!id) continue;
    const name = declare(id.text, at), d = field(p, 'value') && expr(field(p, 'value'), at);
    f.params.push({ n: name, d, opt: !!field(p, 'value'), key: p.type === 'keyword_parameter' ? id.text : null, rest: p.type === 'splat_parameter' ? 'seq' : p.type === 'hash_splat_parameter' ? 'map' : null, block: p.type === 'block_parameter', bare: id.text });
  }
}

// ---- a local variable and a method may share a name: `user = user.reload`
const declare = (name, at) => { at.vars.add(name); return `${name}'`; };
function store(l, value, at) {
  if (!l) return;
  const v = value || { k: 'none' };
  switch (l.type) {
    case 'identifier': at.fn.binds.push({ to: declare(l.text, at), v }); return;
    case 'instance_variable': case 'class_variable': if (at.cls) at.cls.fields.push({ n: l.text, t: null, e: v, fn: at.meth || null }); else (at.group || at.mod).binds.push({ to: l.text, v }); return;
    case 'constant': case 'scope_resolution': at.mod.consts.push({ q: [...at.nest.slice(0, 1), l.text].join('::'), v, fn: at.meth || null, nest: at.nest }); return;
    case 'left_assignment_list': case 'destructured_left_assignment': kids(l).forEach((x, i) => store(x.type === 'rest_assignment' ? kids(x)[0] : x, x.type === 'rest_assignment' ? null : { k: 'item', i, of: v }, at)); return;
    case 'call': { const f = { k: 'attr', o: expr(field(l, 'receiver'), at), n: `${field(l, 'method').text}=`, line: lineOf(l), call: true, args: null }; at.fn.refs.push(f); return; }
    default: expr(l, at);
  }
}

function call(at, o, name, line, a = [], kw = null) {
  const f = o ? { k: 'attr', o, n: name, line, call: true, args: a } : { k: 'name', n: name, line, call: true, args: a };
  if (kw) f.kw = kw;
  at.fn.refs.push(f);
  return { k: 'call', f, a, line };
}

function block(n, at, given) {
  const f = { ...blank('', `${at.meth?.q || at.cls?.q || ''}<block>`, n), params: [], returns: [], yields: [], is: { lambda: true } };
  at.fn.lambdas.push(f);
  if (given?.object) f.is.object = true;
  const own = { ...at, fn: f, scope: f, vars: new Set(at.vars), body: at.body && !given, ...given, ...(given?.described !== undefined ? { group: f } : {}) };
  if (own.group === f) f.is.group = true;
  params(field(n, 'parameters'), f, own);
  const v = field(n, 'body') && expr(field(n, 'body'), own);
  if (v) f.returns.push(v);
  return { k: 'fn', fn: f };
}

function args(list, at) {
  const a = [], kw = {}; let last = null;
  for (const x of list ? kids(list) : []) {
    if (x.type === 'pair') { const k = field(x, 'key'), v = field(x, 'value'), name = k.type === 'hash_key_symbol' ? k.text : symbol(k); if (k.type !== 'hash_key_symbol' && !name) { expr(k, at); a.rest = true; } const e = v ? expr(v, at) : name ? expr1(name, x, at) : null; if (name) kw[name] = e; }
    else if (x.type === 'block_argument') { const b = kids(x)[0], s = symbol(b); last = s ? { k: 'sym', n: s, line: lineOf(x) } : b ? expr(b, at) : null; }
    else if (x.type === 'splat_argument' || x.type === 'hash_splat_argument') { expr(kids(x)[0], at); a.push(null); a.rest = true; }
    else a.push(expr(x, at));
  }
  return { a, kw: Object.keys(kw).length ? kw : null, last };
}
const expr1 = (name, n, at) => (at.vars.has(name) ? { k: 'name', n: `${name}'` } : call(at, null, name, lineOf(n)));

const HOOK = /^(before|after|around|skip|prepend|append)_\w+$|^(validate|helper_method|rescue_from|set_callback|on|attribute|attributes)$/;

/** Declarations in a class body: what Ruby or Rails makes of them. Returns true when the call was one. */
function declaration(n, name, at) {
  const c = at.cls, list = field(n, 'arguments') ? kids(field(n, 'arguments')) : [], syms = list.map(symbol).filter(Boolean), line = lineOf(n), fixed = at.fixed;
  const opt = (k) => { const p = list.find((x) => x.type === 'pair' && field(x, 'key').text.replace(/^:|:$/g, '') === k); return p && field(p, 'value'); };
  const add = (m, e, st = fixed) => c.fns.push(implied(m, c, n, e, st));
  switch (name) {
    case 'include': case 'prepend': case 'extend': for (const x of list) if (x.type === 'constant' || x.type === 'scope_resolution') (name === 'extend' ? c.extends : name === 'prepend' ? c.before : c.mixed).push(made(expr(x, at))); else if (x.type === 'self') c.selfish = true; else expr(x, at); return true;
    case 'module_function': if (!list.length) c.selfish = true; else c.selfish = true; return !list.some((x) => x.type === 'method');
    case 'attr_accessor': case 'attr_reader': case 'attr_writer': case 'cattr_accessor': case 'mattr_accessor': case 'class_attribute': case 'thread_mattr_accessor': { const st = /^(cattr|mattr|class_|thread)/.test(name) || fixed; for (const s of syms) { add(s, { k: 'attr', o: THIS, n: st ? `@@${s}` : `@${s}` }, st); } return true; }
    case 'has_many': case 'has_and_belongs_to_many': case 'has_one': case 'belongs_to': {
      if (!syms[0]) return false;
      const many = /many/.test(name), given = opt('class_name'), cn = given ? symbol(given) || given.text : camel(many ? single(syms[0]) : syms[0]), src = opt('through') && opt('source') ? symbol(opt('source')) : null;
      const e = constant(!given && src ? camel(single(src)) : cn, at);
      add(syms[0], { k: 'cast', t: many ? { k: 'seq', t: made(e) } : made(e), e: null });
      if (!many) for (const p of ['build_', 'create_', 'reload_']) add(p + syms[0], { k: 'cast', t: made(e), e: null });
      for (const x of list) if (x.type === 'lambda' || x.type === 'pair') expr(x, at);
      hooks(list.filter((x) => x.type === 'pair' && /^(if|unless|before_add|after_add|before_remove|after_remove)/.test(field(x, 'key').text)), at);
      return true;
    }
    case 'scope': case 'named_scope': {
      if (!syms[0] || !list[1]) return false;
      const f = { ...blank(syms[0], `${c.q}.${syms[0]}`, n), params: [], ret: { k: 'seq', t: { k: 'self' } }, returns: [], yields: [], is: { static: true, wrapped: true } };
      c.fns.push(f);
      expr(list[1], { ...at, fn: f, scope: f, vars: new Set(), body: false, meth: f, fixed: true });
      return true;
    }
    case 'delegate': { const to = opt('to'), t = to && symbol(to); if (!t) return false; const pre = opt('prefix'), p = !pre ? '' : pre.text === 'true' ? `${t}_` : `${symbol(pre) || ''}_`; for (const s of syms) { const f = { ...blank(p + s, `${c.q}#${p}${s}`, n), params: [], ret: null, returns: [], yields: [], is: { static: fixed, implied: true, overload: true } }; c.fns.push(f); f.returns.push(call({ ...at, fn: f }, t === 'class' ? { k: 'mine' } : call({ ...at, fn: f }, null, t, line), s, line)); } return true; }
    case 'alias_method': case 'alias_attribute': case 'def_delegator': case 'def_instance_delegator': if (syms.length >= 2) { if (/^def_/.test(name)) add(syms[2] || syms[1], call(at, call(at, null, syms[0], line), syms[1], line)); else { const e = call(at, null, syms[1], line); at.fn.refs.at(-1).own = true; e.f.args.rest = true; add(syms[0], e); } return true; } return false;
    case 'define_method': case 'define_singleton_method': {
      const b = field(n, 'block');
      if (!syms[0] || !b) return false;
      const st = name === 'define_singleton_method' || fixed, f = { ...blank(syms[0], `${c.q}${st ? '.' : '#'}${syms[0]}`, n), params: [], ret: null, returns: [], yields: [], is: { static: st, wrapped: true } }, own = { ...at, fn: f, scope: f, vars: new Set(at.vars), body: false, meth: f, name: syms[0] };
      params(field(b, 'parameters'), f, own);
      const v = field(b, 'body') && expr(field(b, 'body'), own);
      if (v) f.returns.push(v);
      c.fns.push(f);
      return true;
    }
    case 'class_methods': case 'included': case 'prepended': { const b = field(n, 'block'); if (!b) return false; if (field(b, 'body')) expr(field(b, 'body'), { ...at, fixed: name === 'class_methods', vars: new Set(at.vars) }); return true; }
    default: if (HOOK.test(name) || list.some((x) => x.type === 'pair' && /^(if|unless)\b/.test(field(x, 'key').text))) hooks(list, at); return false;
  }
}
/** `before_save :clean`: a symbol that names a method of this class. */
function hooks(list, at) {
  const see = (x) => { const s = x.type === 'simple_symbol' ? symbol(x) : null; if (s && /^\w+[?!]?$/.test(s)) at.fn.refs.push({ k: 'attr', o: { k: 'made', o: THIS }, n: s, line: lineOf(x), call: true, args: null, quiet: true }); else if (x.type === 'array') kids(x).forEach(see); else if (x.type === 'pair' && /^(if|unless|with|before|after)/.test(field(x, 'key').text) && field(x, 'value')) see(field(x, 'value')); };
  list.forEach(see);
}

const LET = /^(let|let!|let_it_be|subject|subject!|fab!|fab)$/;

function expr(n, at) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at));
  const last = (l) => many(l).at(-1) || null;
  const any = (l) => { const e = l.filter(Boolean); return e.length > 1 ? { k: 'any', e } : e[0] || null; };
  switch (n.type) {
    case 'program': case 'block_body': case 'then': case 'else': case 'do': case 'ensure': case 'parenthesized_statements': case 'begin_block': case 'end_block': return last(kids(n));
    case 'body_statement': case 'begin': { const l = kids(n), main = l.filter((x) => !/^(rescue|else|ensure)$/.test(x.type)), rest = l.filter((x) => /^(rescue|else|ensure)$/.test(x.type)); const v = last(main); return any([v, ...rest.map((x) => (x.type === 'ensure' ? (expr(x, at), null) : expr(x, at)))]); }
    case 'rescue': { const ex = field(n, 'exceptions'), v = field(n, 'variable'), e = ex ? many(kids(ex)) : []; if (v) store(kids(v)[0], { k: 'raise', e: { k: 'tup', e: e.filter(Boolean) } }, at); return expr(field(n, 'body'), at); }
    case 'class': case 'module': classOf(n, at); return null;
    case 'singleton_class': if (at.cls && field(n, 'value')?.text === 'self') expr(field(n, 'body'), { ...at, fixed: true, vars: new Set() }); else many(kids(n)); return null;
    case 'method': case 'singleton_method': return method(n, at);
    case 'identifier': return n.text === 'described_class' && at.described ? at.described : expr1(n.text, n, at);
    case 'constant': { const e = { k: 'const', n: n.text, nest: at.nest, line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'scope_resolution': { const s = field(n, 'scope'), e = { k: 'const', n: field(n, 'name').text, o: s ? expr(s, at) : null, nest: [], line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'instance_variable': case 'class_variable': return at.cls ? { k: 'attr', o: at.fixed || n.text.startsWith('@@') ? { k: 'mine' } : THIS, n: n.text } : { k: 'name', n: n.text };
    case 'self': return THIS;
    case 'super': { if (!at.name) return null; const e = call(at, { k: 'super' }, at.name, lineOf(n)); e.f.args.rest = true; return e; }   // on its own it passes on what it was given
    case 'assignment': {
      const l = field(n, 'left'), r = field(n, 'right');
      if (l.type === 'constant' && r.type === 'call' && /^(Struct|Class|Data|ImmutableStruct)$/.test(field(r, 'receiver')?.text || '')) {
        const c = open([...at.nest.slice(0, 1), l.text].join('::'), n, at, 'class'), own = inside(c, at), a = field(r, 'arguments');
        if (/^Class$/.test(field(r, 'receiver').text)) { if (a && kids(a)[0]) c.bases.push(made(expr(kids(a)[0], at))); if (field(r, 'block')) expr(field(field(r, 'block'), 'body'), own); } else struct(r, c, own);
        return null;
      }
      const e = r.type === 'right_assignment_list' ? { k: 'tup', e: many(kids(r)) } : expr(r, at);
      store(l, e && { k: 'expr', e }, at);
      return e;
    }
    case 'operator_assignment': { const l = field(n, 'left'), e = expr(field(n, 'right'), at); const was = l.type === 'identifier' && !at.vars.has(l.text) ? null : expr(l, at); if (/^\W*(\|\||&&)=/.test(n.text.slice(l.text.length).trim()) || true) store(l.type === 'element_reference' || l.type === 'call' ? null : l, e && { k: 'expr', e }, at); return any([was, e]); }
    case 'call': return callOf(n, at);
    case 'element_reference': { const o = expr(field(n, 'object'), at), i = kids(n).slice(1), [key] = many(i); return keyed({ k: 'sub', o, i: i[0]?.type === 'integer' ? +i[0].text : null }, key, lineOf(n), at); }
    case 'if': case 'unless': case 'elsif': case 'conditional': { expr(field(n, 'condition'), at); const own = at.body ? { ...at, maybe: true } : at; return any([expr(field(n, 'consequence'), own), expr(field(n, 'alternative'), own)]); }
    case 'if_modifier': case 'unless_modifier': case 'while_modifier': case 'until_modifier': { expr(field(n, 'condition'), at); return expr(field(n, 'body'), at); }
    case 'rescue_modifier': return any(many(kids(n)));
    case 'while': case 'until': expr(field(n, 'condition'), at); expr(field(n, 'body'), at); return null;
    case 'for': { const e = expr(kids(field(n, 'value'))[0], at); store(field(n, 'pattern'), { k: 'elem', e }, at); expr(field(n, 'body'), at); return e; }
    case 'case': { expr(field(n, 'value'), at); return any(kids(n).filter((x) => x.type === 'when' || x.type === 'else').map((x) => (x.type === 'when' ? (kids(x).filter((y) => y.type === 'pattern').forEach((y) => many(kids(y))), expr(field(x, 'body'), at)) : expr(x, at)))); }
    case 'return': { const a = kids(n)[0], l = a ? kids(a) : [], v = l.length > 1 ? { k: 'tup', e: many(l) } : l[0] ? expr(l[0], at) : null; if (v) (at.meth || at.fn).returns?.push(v); return null; }
    case 'next': case 'break': { const a = kids(n)[0], v = a ? last(kids(a)) : null; if (v) at.fn.returns?.push(v); return null; }
    case 'yield': { const a = kids(n)[0], { a: l } = args(a, at); at.meth?.yields.push(l); return { k: 'yielded' }; }
    case 'array': return { k: 'seq', e: many(kids(n)).filter(Boolean) };
    case 'hash': { const l = [], keys = []; for (const p of kids(n)) if (p.type === 'pair') { const k = field(p, 'key'), v = field(p, 'value'); keys.push(k.type === 'hash_key_symbol' ? k.text : expr(k, at)?.v ?? null); l.push(v ? expr(v, at) : expr1(k.text, p, at)); } else { keys.push(null); expr(p, at); l.push(null); } return { k: 'map', e: l, keys }; }
    case 'lambda': return block({ childForFieldName: (f) => (f === 'parameters' ? field(n, 'parameters') : f === 'body' ? field(field(n, 'body'), 'body') || field(n, 'body') : null), startPosition: n.startPosition, endPosition: n.endPosition }, at);
    case 'string': case 'subshell': case 'heredoc_body': case 'delimited_symbol': case 'regex': return text('string', kids(n).map((x) => (x.type === 'interpolation' ? last(kids(x)) : x.text)));
    case 'chained_string': return kids(n).map((x) => expr(x, at)).reduce((l, r) => joined(l, r));
    case 'simple_symbol': return { k: 'lit', t: n.type, v: n.text.slice(1) };
    case 'heredoc_beginning': case 'integer': case 'float': case 'true': case 'false': case 'nil': case 'symbol_array': case 'string_array': case 'character': return n.type === 'nil' ? null : { k: 'lit', t: n.type };
    case 'binary': { const l = expr(field(n, 'left'), at), r = expr(field(n, 'right'), at), op = field(n, 'operator')?.text; return op === '||' || op === 'or' ? any([l, r]) : op === '&&' || op === 'and' ? r : op === '+' && joined(l, r) ? joined(l, r) : op === '+' && joined(l, r) ? joined(l, r) : op === '+' || op === '-' || op === '|' || op === '&' || op === '<<' ? l : { k: 'lit', t: 'boolean' }; }
    case 'alias': { const [to, from] = [field(n, 'name'), field(n, 'alias')].map((x) => x.text.replace(/^:/, '')); if (at.cls) { const e = call(at, null, from, lineOf(n)); e.f.own = true; e.f.args.rest = true; at.cls.fns.push(implied(to, at.cls, n, e, at.fixed)); } return null; }
    case 'undef': return null;
    default: return last(kids(n));
  }
}

function callOf(n, at) {
  const o = field(n, 'receiver'), m = field(n, 'method'), name = m ? m.text : 'call', line = lineOf(m || n), b = field(n, 'block');
  if (!o && m?.type === 'super') { const { a, kw } = args(field(n, 'arguments'), at), e = at.name ? call(at, { k: 'super' }, at.name, line, a, kw) : null; if (b) block(b, at); return e; }
  if (!o && at.body && at.cls && declaration(n, name, at)) return null;
  // `let(:user) { ... }` in a test is a variable of the block around it
  if (!o && LET.test(name)) {
    const list = field(n, 'arguments') ? kids(field(n, 'arguments')) : [], s = list[0] ? symbol(list[0]) : 'subject';
    if (s) {
      const v = b ? { k: 'call', f: block(b, at), a: [] } : /^fab/.test(name) ? { k: 'make', n: symbol(list[0]) } : null;
      if (v) at.fn.binds.push({ to: s, v: { k: 'expr', e: v } });
      return null;
    }
  }
  // `User.class_eval do ... end` opens the class again
  if (o && b && /^(class_eval|class_exec|module_eval)$/.test(name) && /^(constant|scope_resolution)$/.test(o.type)) { const c = open(o.text.replace(/^::/, ''), n, at, 'again'); expr(o, at); if (field(b, 'body')) expr(field(b, 'body'), inside(c, at)); return null; }
  // `config.include Helpers` in a test set-up, `include Helpers` at the top of a script: every test has these methods
  if (/^(include|extend)$/.test(name) && field(n, 'arguments') && !at.cls && (!o || o.type === 'identifier')) { for (const x of kids(field(n, 'arguments'))) { const e = expr(x, at); if (e?.k === 'const') at.mod.wide.push(e); } return null; }
  const owner = o ? expr(o, at) : null;
  const { a, kw, last } = args(field(n, 'arguments'), at);
  if (/^(send|public_send|__send__|try|try!|method|instance_method|respond_to\?)$/.test(name) && field(n, 'arguments')) {
    const s = symbol(kids(field(n, 'arguments'))[0]);
    if (s && name !== 'respond_to?') { const e = call(at, owner, s, line, a.slice(1), kw); if (/method$/.test(name)) { e.f.args = null; return { k: 'made', f: e.f }; } if (a.rest) e.f.args.rest = true; return e; }
  }
  if (!o && /^(create|build|build_stubbed|Fabricate)$/.test(name) && field(n, 'arguments')) { const s = symbol(kids(field(n, 'arguments'))[0]); if (s) { if (b) block(b, at); return { k: 'make', n: s, or: call(at, null, name, line, a, kw) }; } }
  if (!o && /^(raise|puts|p|require|require_relative|require_dependency|load|loop|lambda|proc|freeze|catch|throw)$/.test(name)) { if (b) { const f = block(b, at); return /^(lambda|proc)$/.test(name) ? f : null; } return null; }
  const e = call(at, owner, name, line, a, kw);
  // what the block's `self` is, and for a group of tests what it describes
  const given = /^(describe|context|feature|shared_examples|shared_context|shared_examples_for)$/.test(name) && !at.cls ? { described: a[0]?.k === 'const' ? a[0] : at.described || null } : at.cls && !at.meth && !o && (HOOK.test(name) || name === 'define_method') ? { object: true } : undefined;
  if (b) { const f = block(b, at, given); f.fn.arg = { call: e, i: 'block' }; e.b = f; }
  else if (last?.k === 'sym') { const f = { k: 'attr', o: { k: 'each', o: owner, call: e }, n: last.n, line: last.line, call: true, args: null, quiet: true }; at.fn.refs.push(f); e.b = { k: 'back', e: { k: 'call', f, a: [] } }; }
  else if (last) e.b = last;
  return e;
}

// ---- what Ruby means by these facts

const none = () => new Set();
/** `Admin::Users` as written: Rails needs no `module Admin` for a folder of that name. */
const written = (e) => (!e.o ? e.n : e.o.k === 'const' ? `${written(e.o)}::${e.n}` : null);
const ONE = new Set(['first', 'last', 'find', 'find_by', 'find_by!', 'detect', 'take', 'sample', 'pop', 'shift', 'min_by', 'max_by', 'min', 'max', 'fetch', 'dig', 'first!', 'last!', 'take!', 'find_or_create_by', 'find_or_create_by!', 'find_or_initialize_by', 'create', 'create!', 'new', 'build', 'second', 'third', 'sole', 'first_or_create', 'first_or_create!', 'first_or_initialize', 'delete', 'delete_at', 'inject', 'reduce', 'create_or_find_by', 'create_or_find_by!', 'insert', 'insert!', 'next']);
const MANY = new Set(['where', 'order', 'includes', 'joins', 'left_joins', 'left_outer_joins', 'preload', 'eager_load', 'references', 'limit', 'offset', 'group', 'having', 'select', 'distinct', 'all', 'not', 'or', 'merge', 'unscoped', 'reorder', 'reverse_order', 'none', 'lock', 'readonly', 'with_deleted', 'rewhere', 'from', 'extending', 'unscope', 'find_each', 'find_in_batches', 'in_batches', 'find_by_sql', 'uniq', 'reject', 'sort', 'sort_by', 'compact', 'flatten', 'reverse', 'to_a', 'to_ary', 'dup', 'filter', 'take_while', 'drop', 'drop_while', 'each', 'each_with_index', 'lazy', 'shuffle', 'partition', 'concat', 'push', 'append', 'unshift', 'presence', 'freeze', 'load', 'reload', 'records', 'values', 'to_set', 'slice', 'each_slice', 'grep', 'rotate', 'unscoped', 'where!', 'tap', 'then', 'with_index', 'each_entry', 'delete_if', 'select!', 'reject!', 'sort_by!', 'uniq!', 'compact!', 'keep_if', 'find_all', 'exclude', 'excluding', 'without']);
const MAPS = new Set(['map', 'flat_map', 'collect', 'filter_map', 'map!', 'collect_concat', 'pluck_map', 'transform_values', 'index_with']);
const ITER = new Set(['each', 'map', 'flat_map', 'collect', 'filter_map', 'map!', 'select', 'reject', 'filter', 'find', 'detect', 'any?', 'all?', 'none?', 'one?', 'count', 'sum', 'sort_by', 'min_by', 'max_by', 'group_by', 'partition', 'each_with_index', 'each_with_object', 'index_by', 'find_each', 'delete_if', 'reject!', 'select!', 'uniq', 'to_h', 'each_entry', 'reverse_each', 'take_while', 'drop_while', 'find_index', 'index', 'find_all', 'each_cons', 'zip', 'keep_if', 'sort_by!', 'times', 'cycle', 'tally_by', 'index_with', 'chunk_while', 'in_batches', 'find_in_batches', 'each_slice', 'with_index', 'max', 'min', 'filter!']);
const KEEPS = new Set(['tap', 'presence', 'dup', 'clone', 'freeze', 'reload', 'itself', 'deep_dup', 'becomes', 'lock!', 'unscoped', 'object', 'with_lock']);

export const policy = {
  ctor: 'initialize', makes: 'new', implicitThis: true, apart: true, untyped: true,

  open(r, mods) {
    r.consts = new Map();    // full name -> { c } or { v, fn, m }
    r.tops = new Map();      // methods written outside any class: every object has them
    const again = [];
    const add = (c, m) => {
      const had = r.consts.get(c.q);
      if (had?.c) again.push([had.c, c, m]);
      else if (c.kind === 'again') again.push([null, c, m]);
      else r.consts.set(c.q, { c });
      for (const k of c.classes) add(k, m);
      nested(c, m);
    };
    // a method written in a set-up block (not in a group of tests) belongs to every object too
    const loose = (x) => { for (const l of x.lambdas) if (!l.is.group) { for (const f of l.fns) top(f); loose(l); } };
    const top = (f) => { if (!r.tops.has(f.name)) r.tops.set(f.name, []); r.tops.get(f.name).push(f); };
    const nested = (x, m) => { for (const f of [...(x.fns || []), ...(x.lambdas || [])]) { for (const c of f.classes) add(c, m); nested(f, m); } };
    for (const m of mods) { for (const c of m.classes) add(c, m); nested(m, m); m.fns.forEach(top); loose(m); }
    for (const m of mods) for (const x of m.consts) if (!r.consts.has(x.q)) r.consts.set(x.q, { ...x, m });
    // a class opened in several places is one class
    for (const [first, c] of again) {
      const to = first || r.consts.get(c.q)?.c;
      if (!to || to === c) { if (!to) r.consts.set(c.q, { c }); continue; }
      for (const f of c.fns) { to.fns.push(f); Object.assign(r.owners.get(f), { cls: to }); }
      c.fns = [];
      for (const k of ['fields', 'bases', 'mixed', 'before', 'extends']) to[k].push(...c[k]);
      if (c.selfish) to.selfish = true;
      c.same = to;
      r.owners.get(c).same = to;
    }
    for (const { c } of r.consts.values()) if (c) {
      c.bases = [...c.before, ...[...c.mixed].reverse(), ...c.bases];
      // `include Greeting` brings along the class methods the module keeps in ClassMethods
      const extra = r.consts.get(`${c.q}::ClassMethods`)?.c;
      if (extra) c.given = extra;
    }
  },

  /** What a constant names, looked for as Ruby does: in the modules around the code, then in what the class extends, then at the top. */
  constant(r, e, env) {
    const get = (q) => { const x = r.consts.get(q); if (!x) return null; if (x.c) return new Set([r.klass(x.c)]); return x.v ? r.source(x.v, x.fn ? r.env(x.fn) : r.env(x.m)) : none(); };
    if (e.o) { for (const v of r.expr(e.o, env)) if (v.k === 'class') { for (const b of r.line(v)) { const x = get(`${b.c.q}::${e.n}`); if (x) return x; } } const full = written(e), x = full && get(full); return x || none(); }
    for (const q of e.nest) { const x = get(`${q}::${e.n}`); if (x) return x; }
    const own = e.nest[0] && r.consts.get(e.nest[0])?.c;
    if (own) for (const b of r.line(r.inst(own)).slice(1)) { const x = get(`${b.c.q}::${e.n}`); if (x) return x; }
    return get(e.n) || none();
  },

  value(r, e, env) {
    switch (e.k) {
      case 'const': { const found = policy.constant(r, e, env); if (!found?.size) for (const n of String(e.n).split('::')) r.seek(n, env.mod); return found; }
      case 'mine': { const v = r.me(env); return v ? new Set([v.k === 'inst' ? r.klass(v.c) : v]) : none(); }
      case 'made': if (e.f) return r.expr(e.f, env); { const v = r.me(env); return v ? new Set([r.inst(v.c)]) : none(); }
      // `Fabricate(:admin)`, `create(:user)`: a test factory, named after the class it makes
      case 'make': { const c = r.consts.get(camel(e.n))?.c; if (!c) r.seek(camel(e.n), env.mod); return c ? new Set([r.inst(c)]) : e.or ? r.expr(e.or, env) : none(); }
      case 'each': { const s = none(); for (const v of e.o ? r.expr(e.o, env) : []) for (const x of policy.callback(r, v, e.call.f.n, 0) || []) s.add(x); return s; }
      case 'back': return none();
      default: return none();
    }
  },

  module: () => [],
  global(r, n, env) {
    r.wide ||= [...r.mods.values()].flatMap((m) => (m.wide || []).flatMap((e) => [...r.expr(e, r.env(m))])).filter((v) => v.k === 'class').map((v) => r.inst(v.c));
    const l = r.tops.get(n);
    // only what those modules hold themselves, and only for tests or the script that includes them
    if (!l && /(^|\/)(spec|test|features)\//.test(env.mod.path)) for (const v of r.wide) if (r.line(v).some((b) => r.own1(b.c, n))) return r.member(v, n);
    return l ? new Set(l.map((f) => r.func(f, null))) : none();
  },

  callback(r, v, name, i) {
    if (v.k === 'inst') return i === 0 && /^(tap|then|yield_self|with_lock)$/.test(name) ? new Set([v]) : null;
    if (v.k === 'class') return i === 0 && /^(find_each|each|all|map)$/.test(name) ? new Set([r.inst(v.c)]) : i === 0 && /^(new|create|create!|find_or_create_by|find_or_create_by!|find_or_initialize_by)$/.test(name) ? new Set([r.inst(v.c)]) : null;
    if (v.k !== 'of' || !ITER.has(name) && !/^(inject|reduce|tap)$/.test(name)) return null;
    if (name === 'inject' || name === 'reduce') return i === 1 ? v.s : null;
    if (name === 'tap') return i === 0 ? new Set([v]) : null;
    if (/^(in_batches|find_in_batches|each_slice|each_cons)$/.test(name)) return i === 0 ? new Set([v]) : null;
    return v.kind === 'map' ? (i === 1 ? v.s : null) : i === 0 ? v.s : null;
  },

  call(r, e, env) {
    const f = e.f;
    if (!f) return null;
    if (f.k === 'fn') { const s = none(); for (const v of r.expr(f, env)) for (const x of r.call(v)) s.add(x); return s; }
    if (f.k === 'name' && f.n === 'new') { const v = r.me(env); if (v?.k === 'class' && !r.has(v, 'new')) return new Set([r.inst(v.c)]); }
    if (f.k === 'name') { const s = none(); let hit = false; for (const v of r.expr(f, env)) if (v.k === 'fn') for (const x of r.call(v, e, env)) s.add(x); else { hit = true; s.add(v); } return hit || s.size ? s : none(); }
    if (f.k !== 'attr') return null;
    const n = f.n, out = none();
    const back = () => { const s = none(); if (e.b?.k === 'back') return r.expr(e.b.e, env); for (const v of e.b ? r.expr(e.b, env) : []) for (const x of r.call(v)) s.add(x); return s; };
    for (const v of r.expr(f.o, env)) {
      if (v.k === 'fn') { if (n === 'call' || n === '()' || n === 'yield') for (const x of r.call(v)) out.add(x); else out.add(v); continue; }
      if (v.k === 'class' || v.k === 'inst') {
        if (r.has(v, n)) { for (const x of r.member(v, n)) if (x.k === 'fn') for (const y of r.call(x, e, env)) out.add(y); else out.add(x); continue; }
        if (v.k === 'class') { if (n === 'new' || ONE.has(n) && !/^(delete|insert)/.test(n)) out.add(r.inst(v.c)); else if (MANY.has(n)) out.add(r.of('seq', new Set([r.inst(v.c)]))); else if (/^find_by_\w+$/.test(n)) out.add(r.inst(v.c)); else if (n === 'instance') out.add(r.inst(v.c)); continue; }
        if (n === 'class') out.add(r.klass(v.c)); else if (KEEPS.has(n)) out.add(v); else if (n === 'then' || n === 'yield_self') for (const x of back()) out.add(x);
        continue;
      }
      if (v.k === 'tup') { if (n === 'first') for (const x of v.l[0] || []) out.add(x); else if (n === 'last') for (const x of v.l.at(-1) || []) out.add(x); continue; }
      if (v.k !== 'of') continue;
      if (MAPS.has(n)) { const s = none(); for (const x of back()) if (n === 'flat_map' && x.k === 'of') for (const y of x.s) s.add(y); else s.add(x); out.add(r.of('seq', s)); } else if (n === 'group_by' || n === 'index_by') out.add(r.of('map', n === 'index_by' ? v.s : new Set([v])));
      else if (ONE.has(n) || n === '[]') for (const x of v.s) out.add(x);
      else if (MANY.has(n)) out.add(v.kind === 'map' && n === 'values' ? r.of('seq', v.s) : v);
      else for (const x of policy.chained(r, v, n)) for (const y of r.call(x, e, env)) out.add(y);
    }
    return out;
  },
  /** `topic.posts.visible`: a class method of Post, called on a set of them. */
  chained(r, v, n) {
    const s = none();
    // `UserMailer.welcome(user)` runs the method of an instance
    if (v.k === 'class' && /Mailer$|Notifications$/.test(v.c.name) && !r.has(v, n)) { for (const y of r.member(r.inst(v.c), n)) if (y.k === 'fn') s.add(y); return s; }
    if (v.k === 'of' && v.kind === 'seq') for (const x of v.s) if (x.k === 'inst') for (const y of r.member(r.klass(x.c), n)) if (y.k === 'fn') s.add(y);
    return s;
  },
  extension(r, e, env) { if (e.k !== 'attr' || MANY.has(e.n)) return []; return [...r.expr(e.o, env)].flatMap((v) => [...policy.chained(r, v, e.n)].map((x) => x.f)); },
  /** With nothing else to go on: `topic.reload_posts` is Topic's when there is a class Topic and it has that method. */
  likely(r, e, env) {
    const o = e.o?.k === 'call' ? e.o.f : e.o, n = o?.n;
    if (!n || typeof n !== 'string' || o.k === 'const') return null;
    const as = camel(n.replace(/^@+|'$/g, '')), c = r.consts.get(as)?.c;
    if (!c) r.seek(as, env.mod);
    return c ? r.inst(c) : null;
  },
};
