// PHP files to facts, and what PHP (and Laravel) needs from the resolver.
//
// Types are written in the code, in the comment above it (`@return User[]`), or nowhere: then a parameter is what
// callers pass. A property and a method may share a name, so a property is kept as `$name`.
import { endOf, field, grammar, joined, keyed, kids, lineOf, text } from './parse.mjs';

export const extensions = ['.php'];

export async function read(path, text) { return (await grammar('php'))(text, (root) => moduleOf(root, path)); }

const NOT = new Set(['int', 'integer', 'float', 'double', 'string', 'bool', 'boolean', 'void', 'null', 'mixed', 'never', 'false', 'true', 'callable', 'iterable', 'object', 'array', 'resource', 'scalar', 'numeric', 'list', 'closure', 'class-string', 'non-empty-string', 'positive-int', 'array-key']);
const last = (s) => s.split('\\').pop();
const or = (l) => { const t = l.filter(Boolean); return t.length > 1 ? { k: 'or', t } : t[0] || null; };

function type(n) {
  if (!n) return null;
  switch (n.type) {
    case 'named_type': case 'name': case 'qualified_name': return written(n.text, lineOf(n));
    case 'optional_type': return type(kids(n)[0]);
    case 'union_type': case 'intersection_type': case 'type_list': case 'disjunctive_normal_form_type': return or(kids(n).map(type));
    default: return null;
  }
}
const written = (s, l) => (/^(self|static|\$this)$/i.test(s) ? { k: 'self' } : /^parent$/i.test(s) ? null : NOT.has(s.toLowerCase()) ? null : { k: 't', n: s, l });

/** A type as comments write it: `User[]|null`, `Collection<int, User>`, `array<string, User>`. */
function docType(s, l) {
  const parts = []; let depth = 0, cur = '';
  for (const c of s) { if ('<({['.includes(c)) depth++; else if ('>)}]'.includes(c)) depth--; if ((c === '|' || c === '&') && !depth) { parts.push(cur); cur = ''; } else cur += c; }
  parts.push(cur);
  return or(parts.map((p) => {
    const t = p.trim().replace(/^\?/, '').replace(/^\((.*)\)$/, '$1');
    if (/\[\]$/.test(t)) return { k: 'seq', t: docType(t.slice(0, -2), l) };
    const g = /^([\w\\-]+)<(.*)>$/.exec(t);
    if (!g) return /^[\\\w$]+$/.test(t) ? written(t, l) : null;
    const a = []; let d = 0, x = ''; for (const c of g[2]) { if ('<({'.includes(c)) d++; else if ('>)}'.includes(c)) d--; if (c === ',' && !d) { a.push(x); x = ''; } else x += c; } a.push(x);
    if (/^class-string$/i.test(g[1])) return { k: 'class', t: docType(a[0], l) };
    if (/^(BelongsTo|HasOne|MorphOne|MorphTo|HasOneThrough)$/.test(last(g[1]))) return { k: 'wait', t: docType(a[0], l) };
    const own = NOT.has(g[1].toLowerCase()) ? null : written(g[1], l);
    return { k: 'seq', t: docType(/^(HasMany|BelongsToMany|MorphMany|MorphToMany|HasManyThrough)$/.test(last(g[1])) ? a[0] : a.at(-1), l), ...(own ? { as: own } : {}) };
  }));
}
/** The comment right above. */
function doc(n) {
  let p = n.previousSibling;
  while (p && /^(attribute_list|visibility_modifier|abstract_modifier)$/.test(p.type)) p = p.previousSibling;
  if (p?.type !== 'comment' || !p.text.startsWith('/**')) return null;
  const l = lineOf(n), out = { params: {}, props: [], methods: [] };
  for (const raw of p.text.split('\n')) {
    const m = /@(?:phpstan-|psalm-)?(return|param|var|property(?:-read|-write)?|method|mixin)\s+(.*)/.exec(raw.replace(/\*\/\s*$/, ''));
    if (!m) continue;
    let d = 0, i = 0; const s = m[2].trim(); for (; i < s.length; i++) { if ('<({'.includes(s[i])) d++; else if ('>)}'.includes(s[i])) d--; else if (/\s/.test(s[i]) && !d) break; }
    const t = docType(s.slice(0, i), l), rest = s.slice(i).trim(), v = /^&?(?:\.\.\.)?(\$\w+)/.exec(rest)?.[1];
    if (m[1] === 'return') out.ret ||= t; else if (m[1] === 'param') { if (v) out.params[v] = t; } else if (m[1] === 'var') { out.var = t; out.of = v; } else if (m[1].startsWith('property')) { if (v) out.props.push([v, t]); }
    else if (m[1] === 'method') { const x = /^(?:static\s+)?(?:([\w\\|<>\[\],?$]+)\s+)?(\w+)\s*\(/.exec(s); if (x) out.methods.push([x[2], x[1] ? docType(x[1], l) : null]); }
  }
  return out;
}

const blank = (name, q, n) => ({ name, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });
const implied = (name, c, n, ret) => ({ ...blank(name, `${c.q}.${name}`, n), params: [], ret, returns: [], yields: [], is: { overload: true, implied: true } });
const mods = (n) => new Set(kids(n).filter((x) => /_modifier$/.test(x.type)).map((x) => x.text));
let anon = 0;

function moduleOf(root, path) {
  const mod = { path, lang: 'php', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], ns: '', names: [] }, at = { mod, fn: mod, scope: mod, cls: null, q: '' };
  walk(root, at);
  return mod;
}

function uses(n, at) {
  const kind = /^use\s+(function|const)\b/.exec(n.text)?.[1] || 'class', group = kids(n).find((x) => x.type === 'namespace_use_group'), pre = group ? `${kids(n).find((x) => x.type === 'namespace_name').text}\\` : '';
  for (const c of group ? kids(group) : kids(n)) {
    if (!/clause$/.test(c.type)) continue;
    const l = kids(c), as = l.find((x) => x.type === 'namespace_aliasing_clause'), full = (pre + l.find((x) => x !== as && /name$/.test(x.type)).text).replace(/^\\/, '');
    at.mod.imports.push({ as: as ? kids(as)[0].text : last(full), from: full, name: last(full), kind });
  }
}

const KINDS = { class_declaration: 'class', interface_declaration: 'interface', trait_declaration: 'trait', enum_declaration: 'enum' };
function classOf(n, at, name = field(n, 'name')?.text) {
  const c = { ...blank(name, at.q + name, n), bases: [], fields: [], tps: [], bounds: [], kind: KINDS[n.type] || 'class', ns: at.mod.ns }, d = doc(n);
  at.scope.classes.push(c);
  const own = { ...at, fn: c, scope: c, cls: c, q: `${c.q}.` };
  const mixed = [];
  for (const h of kids(n)) if (h.type === 'base_clause' || h.type === 'class_interface_clause') for (const x of kids(h)) c.bases.push(type(x));
  for (const m of kids(field(n, 'body') || kids(n).find((x) => x.type === 'declaration_list') || { namedChildren: [] })) {
    switch (m.type) {
      case 'use_declaration': for (const x of kids(m)) if (/name$/.test(x.type)) mixed.push(type(x)); break;
      case 'method_declaration': c.fns.push(func(m, own)); break;
      case 'property_declaration': {
        const w = doc(m), t = or([type(field(m, 'type')), w?.var]);
        for (const p of kids(m)) if (p.type === 'property_element') { const v = kids(p).find((x) => x.type === 'property_initializer'), e = v && kids(v)[0] && expr(kids(v)[0], own); c.fields.push({ n: kids(p)[0].text, t, e: e ? { k: 'expr', e } : null, static: mods(m).has('static') }); }
        break;
      }
      case 'const_declaration': for (const e of kids(m)) if (e.type === 'const_element') { c.fields.push({ n: kids(e)[0].text, t: null, e: null, static: true }); expr(kids(e)[1], own); } break;
      case 'enum_case': c.fields.push({ n: field(m, 'name').text, t: { k: 'self' }, e: null, static: true }); break;
      default:
    }
  }
  c.bases = [...mixed.reverse(), ...c.bases].filter(Boolean);
  for (const [v, t] of d?.props || []) if (!c.fields.some((f) => f.n === v)) c.fields.push({ n: v, t, e: null });
  for (const [m, t] of d?.methods || []) if (!c.fns.some((f) => f.name === m)) c.fns.push(implied(m, c, n, t));
  return c;
}

function func(n, at, lambda) {
  const name = lambda ? '' : field(n, 'name').text, d = doc(n), ctor = name.toLowerCase() === '__construct', f = { ...blank(name, at.q + (name || '<function>'), n), params: [], ret: or([type(field(n, 'return_type')), d?.ret]), returns: [], yields: [], is: {}, tps: [], bounds: [] };
  if (ctor) { f.name = '__construct'; f.is.ctor = true; f.q = at.cls.q; }
  if (lambda) f.is.lambda = true;
  if (mods(n).has('static')) f.is.static = true;
  const own = { ...at, fn: f, scope: f, q: `${f.q}.` };
  for (const p of kids(field(n, 'parameters') || { namedChildren: [] })) {
    const id = field(p, 'name');
    if (!id) continue;
    const t = or([type(field(p, 'type')), d?.params[id.text]]), dv = field(p, 'default_value'), e = dv && expr(dv, own);
    f.params.push({ n: id.text, t, d: e, opt: !!dv, rest: p.type === 'variadic_parameter' ? 'seq' : null, bare: id.text.slice(1) });
    if (p.type === 'property_promotion_parameter' && at.cls) at.cls.fields.push({ n: id.text, t, e: t ? null : { k: 'expr', e: { k: 'name', n: id.text } }, fn: f });
  }
  const b = field(n, 'body');
  if (!b) f.is.abstract = true; else if (b.type === 'compound_statement') walk(b, own); else { const e = expr(b, own); if (e) f.returns.push(e); }
  return f;
}

function walk(n, at) { for (const c of kids(n)) visit(c, at); }
function visit(n, at) {
  if (KINDS[n.type]) { classOf(n, at); return; }
  switch (n.type) {
    case 'namespace_definition': { const nm = kids(n).find((x) => x.type === 'namespace_name'); at.mod.ns = nm ? nm.text : ''; const b = field(n, 'body'); if (b) walk(b, at); return; }
    case 'namespace_use_declaration': uses(n, at); return;
    case 'function_definition': at.scope.fns.push(func(n, at)); return;
    case 'const_declaration': for (const e of kids(n)) if (e.type === 'const_element') { at.mod.names.push({ name: kids(e)[0].text, q: kids(e)[0].text, start: lineOf(e), end: endOf(e), kind: 'value' }); expr(kids(e)[1], at); } return;
    case 'expression_statement': { const d = doc(n); if (d?.var && d.of) at.fn.binds.push({ to: d.of, v: { k: 'type', t: d.var } }); else if (d?.var && kids(n)[0]?.type === 'assignment_expression' && field(kids(n)[0], 'left')?.type === 'variable_name') at.fn.binds.push({ to: field(kids(n)[0], 'left').text, v: { k: 'type', t: d.var } }); walk(n, at); return; }
    case 'foreach_statement': {
      const l = kids(n), body = field(n, 'body'), e = expr(l[0], at), v = l[1]?.type === 'pair' ? kids(l[1])[1] : l[1], d = doc(n);
      store(v?.type === 'by_ref' ? kids(v)[0] : v, d?.var ? { k: 'type', t: d.var } : { k: 'expr', e: { k: 'each', o: e } }, at);
      if (body) visit(body, at);
      return;
    }
    case 'catch_clause': if (field(n, 'name')) at.fn.binds.push({ to: field(n, 'name').text, v: { k: 'type', t: type(field(n, 'type')) } }); visit(field(n, 'body'), at); return;
    case 'return_statement': { const e = kids(n)[0] && expr(kids(n)[0], at); if (e) at.fn.returns?.push(e); return; }
    case 'static_variable_declaration': if (field(n, 'value')) at.fn.binds.push({ to: field(n, 'name').text, v: { k: 'expr', e: expr(field(n, 'value'), at) } }); return;
    case 'global_declaration': case 'text_interpolation': case 'php_tag': case 'declare_statement': case 'goto_statement': case 'break_statement': case 'continue_statement': return;
    default: if (/_statement$|_clause$|^compound_statement$|^function_static_declaration$|^case_statement$|^switch_block$|^ERROR$|^colon_block$/.test(n.type)) walk(n, at); else expr(n, at);
  }
}

function store(l, v, at) {
  if (!l) return;
  switch (l.type) {
    case 'variable_name': if (l.text !== '$this') at.fn.binds.push({ to: l.text, v }); return;
    case 'list_literal': case 'array_creation_expression': kids(l).forEach((x, i) => { const y = x.type === 'array_element_initializer' || x.type === 'pair' ? kids(x).at(-1) : x; store(y, { k: 'item', i, of: v }, at); }); return;
    case 'member_access_expression': {
      const o = field(l, 'object'), p = field(l, 'name');
      if (o?.text === '$this' && at.cls && p?.type === 'name') at.cls.fields.push({ n: `$${p.text}`, t: null, e: v, fn: at.fn.is?.lambda ? null : at.fn, set: true });
      const e = expr(l, at); if (e) e.store = true;
      return;
    }
    case 'scoped_property_access_expression': if (/^(self|static)$/.test(field(l, 'scope')?.text) && at.cls) at.cls.fields.push({ n: field(l, 'name').text, t: null, e: v, fn: at.fn }); expr(l, at); return;
    case 'subscript_expression': { const o = kids(l)[0]; if (o.type === 'variable_name') at.fn.binds.push({ to: o.text, v: { k: 'expr', e: { k: 'seq', e: v.k === 'expr' && v.e ? [v.e] : [] }, set: true } }); else if (o.type === 'member_access_expression' && field(o, 'object')?.text === '$this' && at.cls && v.k === 'expr' && v.e) at.cls.fields.push({ n: `$${field(o, 'name').text}`, t: null, e: { k: 'expr', e: { k: 'seq', e: [v.e] } }, fn: at.fn }); expr(l, at); return; }
    default: expr(l, at);
  }
}

function args(list, at) {
  const a = [], kw = {};
  for (const x of list ? kids(list) : []) {
    if (x.type === 'variadic_placeholder') { a.first = true; continue; }
    const l = kids(x), nm = field(x, 'name'), v = l.at(-1), e = v?.type === 'variadic_unpacking' ? (a.rest = true, expr(kids(v)[0], at), null) : expr(v, at);
    if (nm && nm.id !== v?.id) kw[`$${nm.text}`] = e;
    a.push(e);
  }
  return { a, kw: Object.keys(kw).length ? kw : null };
}
const cls = (n, at) => { const s = n.text; if (n.type === 'relative_scope' || /^(self|static|parent)$/i.test(s)) return /^parent$/i.test(s) ? { k: 'super' } : { k: 'mine' }; const e = { k: 'const', n: last(s), full: s, line: lineOf(n) }; at.fn.refs.push(e); return e; };
const scope = (n, at) => (/name$/.test(n.type) && n.type !== 'variable_name' || n.type === 'relative_scope' ? cls(n, at) : { k: 'klass', o: expr(n, at) });
const any = (l) => { const e = l.filter(Boolean); return e.length > 1 ? { k: 'any', e } : e[0] || null; };

function call(f, list, at, n) {
  const a = [], e = { k: 'call', f, a, line: lineOf(n) };
  if (f && f.n && f.k !== 'const') { f.call = true; f.args = a; }
  const got = args(list, at);
  a.push(...got.a); if (got.kw && f) f.kw = got.kw;
  a.forEach((x, i) => { if (x?.k === 'fn') x.fn.arg = { call: e, i }; });
  return got.a.first ? f : e;
}

function expr(n, at) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at));
  switch (n.type) {
    case 'variable_name': return n.text === '$this' ? { k: 'this' } : { k: 'name', n: n.text };
    case 'member_access_expression': case 'nullsafe_member_access_expression': { const p = field(n, 'name'), o = expr(field(n, 'object'), at); if (p?.type !== 'name') { expr(p, at); return null; } const e = { k: 'attr', o, n: `$${p.text}`, line: lineOf(p) }; at.fn.refs.push(e); return e; }
    case 'member_call_expression': case 'nullsafe_member_call_expression': {
      const p = field(n, 'name'), o = expr(field(n, 'object'), at);
      if (p?.type !== 'name') { expr(p, at); args(field(n, 'arguments'), at); return null; }
      const f = { k: 'attr', o, n: p.text, line: lineOf(p) }; at.fn.refs.push(f);
      return call(f, field(n, 'arguments'), at, n);
    }
    case 'scoped_call_expression': { const p = field(n, 'name'), o = scope(field(n, 'scope'), at); if (p?.type !== 'name') { args(field(n, 'arguments'), at); return null; } const f = { k: 'attr', o, n: p.text, line: lineOf(p) }; at.fn.refs.push(f); return call(f, field(n, 'arguments'), at, n); }
    case 'scoped_property_access_expression': { const p = field(n, 'name'), f = { k: 'attr', o: scope(field(n, 'scope'), at), n: p.text, line: lineOf(p) }; at.fn.refs.push(f); return f; }
    case 'class_constant_access_expression': { const [o, p] = kids(n), c = scope(o, at); if (p.text === 'class') return { k: 'classof', o: c }; const f = { k: 'attr', o: c, n: p.text, line: lineOf(p) }; at.fn.refs.push(f); return f; }
    case 'function_call_expression': {
      const fn = field(n, 'function');
      if (/name$/.test(fn.type) && fn.type !== 'variable_name') { const f = { k: 'fname', n: last(fn.text), full: fn.text, line: lineOf(fn) }; at.fn.refs.push(f); return call(f, field(n, 'arguments'), at, n); }
      return call(expr(fn, at), field(n, 'arguments'), at, n);
    }
    case 'object_creation_expression': {
      const l = kids(n), body = l.find((x) => x.type === 'declaration_list'), list = l.find((x) => x.type === 'arguments'), what = l[0];
      if (body) { const got = args(list, at), c = classOf(n, { ...at, scope: at.fn.classes ? at.fn : at.mod }, `$${++anon}`); return { k: 'call', f: { k: 'name', n: c.name }, a: got.a, line: lineOf(n) }; }
      if (/^(relative_scope|name|qualified_name)$/.test(what?.type) && !/^(self|static|parent)$/i.test(what.text)) { cls(what, at); const f = { k: 'make', n: last(what.text), full: what.text, line: lineOf(n) }; at.fn.refs.push(f); return call(f, list, at, n); }
      const f = { k: 'make', n: '', of: scope(what, at), line: lineOf(n) }; if (/^(self|static)$/i.test(what?.text) && at.cls) f.n = at.cls.name;
      at.fn.refs.push(f);
      return call(f, list, at, n);
    }
    case 'anonymous_function_creation_expression': case 'arrow_function': { const f = func(n, at, true); at.fn.lambdas.push(f); return { k: 'fn', fn: f }; }
    case 'assignment_expression': case 'reference_assignment_expression': { const r = field(n, 'right'), e = expr(r, at); store(field(n, 'left'), { k: 'expr', e }, at); return e; }
    case 'augmented_assignment_expression': { const e = expr(field(n, 'right'), at), l = field(n, 'left'); if (/\?\?=/.test(n.text)) { store(l, { k: 'expr', e }, at); return any([expr(l, at), e]); } expr(l, at); return null; }
    case 'conditional_expression': { const c = expr(field(n, 'condition'), at), b = field(n, 'body'); return any([b ? expr(b, at) : c, expr(field(n, 'alternative'), at)]); }
    case 'binary_expression': { const l = expr(field(n, 'left'), at), r = field(n, 'right'), op = n.text.slice(field(n, 'left').text.length).trim(); if (/^instanceof\b/i.test(op)) { if (/name$/.test(r.type) && r.type !== 'variable_name') cls(r, at); return { k: 'lit', t: 'bool' }; } const e = expr(r, at); return op.startsWith('??') ? any([l, e]) : (op[0] === '.' && joined(l, e)) || { k: 'lit', t: 'mixed' }; }
    case 'match_expression': { expr(field(n, 'condition'), at); const out = []; for (const m of kids(field(n, 'body'))) { const c = field(m, 'conditional_expressions'); if (c) many(kids(c)); out.push(expr(field(m, 'return_expression'), at)); } return any(out); }
    case 'array_creation_expression': {
      const l = kids(n), e = l.map((x) => { const y = kids(x); const key = y.length > 1 ? expr(y[0], at) : null; return y.length ? { key: y.length > 1, name: key?.v ?? null, e: y.at(-1).type === 'variadic_unpacking' ? { k: 'each', o: expr(kids(y.at(-1))[0], at) } : expr(y.at(-1), at), n: y.at(-1) } : null; }).filter(Boolean);
      // `[$this, 'show']`, `[UserController::class, 'index']`: a method by name
      if (e.length === 2 && !e[0].key && !e[1].key && /^(string|encapsed_string)$/.test(e[1].n.type) && /^['"]\w+['"]$/.test(e[1].n.text) && e[0].e && /^(this|name|classof|mine|attr)$/.test(e[0].e.k)) { const f = { k: 'attr', o: e[0].e.k === 'classof' ? e[0].e.o : e[0].e, n: e[1].n.text.slice(1, -1), line: lineOf(e[1].n), quiet: true }; at.fn.refs.push(f); return f; }
      return { k: 'seq', e: e.map((x) => x.e), ...(e.some((x) => x.key) ? { keys: e.map((x) => x.name) } : {}) };
    }
    case 'subscript_expression': { const l = kids(n), o = expr(l[0], at), [key] = many(l.slice(1)); return keyed({ k: 'sub', o, i: null }, key, lineOf(n), at); }
    case 'clone_expression': case 'parenthesized_expression': case 'error_suppression_expression': case 'by_ref': return any(many(kids(n)));
    case 'cast_expression': many(kids(n)); return { k: 'lit', t: 'mixed' };
    case 'yield_expression': { const x = kids(n)[0], v = x?.type === 'array_element_initializer' ? kids(x).at(-1) : x; if (v) { at.fn.yields?.push(expr(v, at)); if (at.fn.is) at.fn.is.gen = true; } return null; }
    case 'throw_expression': case 'print_intrinsic': case 'exit_statement': many(kids(n)); return null;
    case 'heredoc': return expr(kids(n).find((x) => x.type === 'heredoc_body'), at);
    case 'encapsed_string': case 'heredoc_body': case 'string': return text('string', kids(n).map((x) => (/^(string_content|escape_sequence)$/.test(x.type) ? x.text : expr(x, at))));
    case 'integer': return { k: 'lit', t: 'int' };
    case 'float': return { k: 'lit', t: 'float' };
    case 'boolean': return { k: 'lit', t: 'bool' };
    case 'null': case 'string_content': case 'escape_sequence': return null;
    case 'name': case 'qualified_name': { const e = { k: 'name', n: last(n.text), line: lineOf(n) }; at.fn.refs.push(e); return e; }
    default: if (KINDS[n.type] || n.type === 'function_definition' || /_statement$/.test(n.type)) visit(n, at); else many(kids(n)); return null;
  }
}

// ---- what PHP means by these facts

const none = () => new Set();
const ONE = new Set(['first', 'last', 'find', 'findOrFail', 'firstOrFail', 'findOr', 'firstOr', 'sole', 'firstWhere', 'firstOrCreate', 'firstOrNew', 'updateOrCreate', 'create', 'make', 'forceCreate', 'pop', 'shift', 'random', 'get', 'pull', 'current', 'next', 'reset', 'offsetGet', 'findOneBy', 'findOne', 'getSingleResult', 'getOneOrNullResult', 'value', 'createQuietly', 'save', 'reduce', 'max', 'min']);
const MANY = new Set(['where', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'whereHas', 'whereDoesntHave', 'whereBetween', 'whereDate', 'whereRaw', 'whereKey', 'orWhere', 'with', 'without', 'withCount', 'withTrashed', 'onlyTrashed', 'withoutGlobalScopes', 'orderBy', 'orderByDesc', 'latest', 'oldest', 'limit', 'take', 'skip', 'offset', 'select', 'join', 'leftJoin', 'groupBy', 'having', 'has', 'doesntHave', 'query', 'newQuery', 'all', 'get', 'paginate', 'simplePaginate', 'cursor', 'cursorPaginate', 'lazy', 'chunk', 'filter', 'reject', 'sort', 'sortBy', 'sortByDesc', 'values', 'unique', 'reverse', 'slice', 'merge', 'push', 'concat', 'each', 'tap', 'when', 'unless', 'lockForUpdate', 'load', 'fresh', 'findMany', 'findBy', 'findAll', 'getResult', 'execute', 'toBase', 'distinct', 'shuffle', 'keyBy', 'only', 'except', 'prepend', 'add', 'collect', 'getIterator', 'toArray', 'matching', 'inRandomOrder', 'forPage', 'addSelect', 'factory', 'count', 'state', 'for']);
const MAPS = new Set(['map', 'flatMap', 'mapWithKeys', 'transform', 'mapInto', 'pipe']);
const HOLD = /^(app|resolve|make|get|mock|createMock|createStub|spy|partialMock|getMock|createPartialMock|getMockForAbstractClass|getRepository|newInstance|create|prophesize|instance|createConfiguredMock|getMockBuilder|getService|makeWith)$/;
const RELATE = { hasMany: 'seq', belongsToMany: 'seq', morphMany: 'seq', morphToMany: 'seq', morphedByMany: 'seq', hasManyThrough: 'seq', hasOne: 'wait', belongsTo: 'wait', morphOne: 'wait', hasOneThrough: 'wait' };
const SAME = new Set(['refresh', 'fresh', 'load', 'loadMissing', 'loadCount', 'replicate', 'fill', 'forceFill', 'tap', 'setRelation', 'makeVisible', 'makeHidden', 'append', 'setAttribute', 'withoutRelations', 'onlyMethods', 'addMethods', 'setMethods', 'setConstructorArgs', 'disableOriginalConstructor', 'enableOriginalConstructor', 'disableOriginalClone', 'enableProxyingToOriginalMethods', 'setMockClassName', 'getMock', 'getMockForAbstractClass', 'reveal', 'makePartial', 'shouldIgnoreMissing', 'shouldAllowMockingProtectedMethods', 'withoutOverlapping', 'clone']);
const cap = (s) => s[0].toUpperCase() + s.slice(1);

export const policy = {
  ctor: '__construct', untyped: true, mixins: true, iterate: [['getIterator', 'current'], ['current', 'x']],

  open(r, mods2) {
    r.phpTypes = new Map(); r.phpFns = new Map();   // full names, in lower case as PHP compares them
    r.phpLast = new Map();   // the last part of the name -> classes
    for (const m of mods2) {
      const pre = (ns) => (ns ? `${ns}\\` : '');
      for (const c of m.classes) { const k = (pre(c.ns) + c.name).toLowerCase(); if (!r.phpTypes.has(k)) r.phpTypes.set(k, c); if (!r.phpLast.has(c.name)) r.phpLast.set(c.name, []); r.phpLast.get(c.name).push(c); }
      for (const f of m.fns) { const k = (pre(m.ns) + f.name).toLowerCase(); if (!r.phpFns.has(k)) r.phpFns.set(k, []); r.phpFns.get(k).push(f); }
    }
  },
  module: () => [],
  importValue(r, i) { const k = i.from.toLowerCase(); if (i.kind === 'function') return new Set((r.phpFns.get(k) || []).map((f) => r.func(f, null))); const c = r.phpTypes.get(k); return c ? new Set([r.klass(c)]) : none(); },
  /** A class by the name written: from the root, through a `use`, or in this namespace. */
  find(r, s, m) {
    if (s[0] === '\\') return r.phpTypes.get(s.slice(1).toLowerCase());
    const [head, ...rest] = s.split('\\'), i = m.imports.find((x) => x.kind === 'class' && x.as.toLowerCase() === head.toLowerCase());
    if (i) return r.phpTypes.get([i.from, ...rest].join('\\').toLowerCase());
    return r.phpTypes.get((m.ns ? `${m.ns}\\${s}` : s).toLowerCase());
  },
  type(r, t, env) { const c = policy.find(r, t.n, env.mod); return c ? new Set([r.inst(c)]) : none(); },
  global(r, n, env) { const c = policy.find(r, n, env.mod); return c ? new Set([r.klass(c)]) : none(); },

  value(r, e, env) {
    switch (e.k) {
      case 'const': { const c = policy.find(r, e.full, env.mod); return c ? new Set([r.klass(c)]) : none(); }
      case 'mine': return env.self ? new Set([r.klass(env.self.c)]) : none();
      case 'make': if (e.full) { const c = policy.find(r, e.full, env.mod); return c ? new Set([r.klass(c)]) : none(); } return e.of ? new Set([...r.expr(e.of, env)].map((v) => (v.k === 'inst' ? r.klass(v.c) : v)).filter((v) => v.k === 'class')) : none();
      case 'klass': return new Set([...r.expr(e.o, env)].map((v) => (v.k === 'inst' ? r.klass(v.c) : v)));
      case 'classof': return new Set([...r.expr(e.o, env)].map((v) => (v.k === 'inst' ? r.klass(v.c) : v)));
      case 'fname': {
        const own = e.full[0] === '\\' ? null : env.mod.imports.find((i) => i.kind === 'function' && i.as.toLowerCase() === e.full.toLowerCase());
        const l = own ? r.phpFns.get(own.from.toLowerCase()) : r.phpFns.get((e.full[0] === '\\' ? e.full.slice(1) : env.mod.ns ? `${env.mod.ns}\\${e.full}` : e.full).toLowerCase()) || r.phpFns.get(e.n.toLowerCase());
        if (!l) return none();
        const near = l.filter((f) => r.owners.get(f).mod === env.mod);
        return new Set((near.length ? near : l).map((f) => r.func(f, null)));
      }
      case 'each': { const s = none(); for (const v of r.expr(e.o, env)) if (v.k === 'of') for (const x of v.s) s.add(x); else if (v.k === 'inst' || v.k === 'tup') for (const x of r.elem([v])) s.add(x); return s; }
      default: return none();
    }
  },

  /** `$user->posts` for `function posts() { return $this->hasMany(Post::class); }`. */
  path(r, e, env) {
    const out = none();
    if (e.n[0] !== '$' || e.call) return out;
    for (const v of r.expr(e.o, env)) if (v.k === 'inst') for (const x of r.member(v, e.n.slice(1))) if (x.k === 'fn') for (const y of r.call(x)) if (y.k === 'of' && y.kind === 'wait') for (const z of y.s) out.add(z); else if (y.k === 'of') out.add(y);
    return out;
  },
  /** A relation read as a property, a scope called without its prefix. */
  extension(r, e, env) {
    if (e.k !== 'attr') return [];
    const out = [], on = r.expr(e.o, env);
    if (e.n[0] === '$') { if (!e.store) for (const v of on) if (v.k === 'inst' && !r.has(v, e.n)) for (const x of r.member(v, e.n.slice(1))) if (x.k === 'fn' && [...r.call(x)].some((y) => y.k === 'of')) out.push(x.f); return out; }
    for (const v of on) for (const x of v.k === 'of' ? [...v.s] : [v]) if (x.k === 'inst' || x.k === 'class') for (const y of r.member(x, `scope${cap(e.n)}`)) if (y.k === 'fn') out.push(y.f);
    return out;
  },
  /** Other ways the name of this method is written. */
  spoken: (d) => [`$${d.name}`, ...(/^scope[A-Z]/.test(d.name) ? [d.name[5].toLowerCase() + d.name.slice(6)] : [])],

  callback(r, v, name, i) { return v.k === 'of' ? (/^(reduce|sort|usort)$/.test(name) ? v.s : i === 0 ? (/^(chunk|tap|when|pipe)$/.test(name) ? new Set([v]) : v.s) : null) : v.k === 'inst' && name === 'tap' ? new Set([v]) : null; },
  /** `array_map($f, $users)`, `usort($users, $f)`: the function gets what the array holds. */
  given(r, name, arg, i, env) {
    if (!/^(array_map|array_filter|array_walk|usort|uasort|array_reduce|array_find|array_any|array_all|iterator_apply|tap|collect)$/.test(name)) return none();
    const s = none(); arg.call.a.forEach((x, k) => { if (k !== arg.i && x) for (const v of r.expr(x, env)) if (v.k === 'of') for (const y of v.s) s.add(y); else if (name === 'tap') s.add(v); }); return name === 'array_reduce' && i === 0 ? none() : s;
  },

  call(r, e, env) {
    const f = e.f, a = e.a, out = none();
    const held = () => { const s = none(); for (const x of a) if (x?.k === 'classof') for (const v of r.expr(x, env)) if (v.k === 'class') s.add(r.inst(v.c)); return s; };
    const back = () => { const s = none(); for (const x of a) if (x) for (const v of r.expr(x, env)) if (v.k === 'fn') for (const y of r.call(v)) s.add(y); return s; };
    if (f?.k === 'fname') {
      if (r.expr(f, env).size) return null;
      if (HOLD.test(f.n)) return held();
      const arr = () => { const s = none(); for (const x of a) if (x) for (const v of r.expr(x, env)) if (v.k === 'of') s.add(v); return s; };
      if (f.n === 'array_map') return new Set([r.of('seq', back())]);
      if (/^(array_(filter|values|merge|slice|unique|reverse|intersect_key|diff|splice|replace|pad)|collect|iterator_to_array)$/.test(f.n)) return arr();
      if (/^(array_(pop|shift|find)|end|reset|current|next|max|min)$/.test(f.n)) { for (const v of arr()) for (const x of v.s) out.add(x); return out; }
      if (f.n === 'tap' && a[0]) return new Set(r.expr(a[0], env));
      return null;
    }
    if (f?.k !== 'attr') return null;
    const n = f.n; let hit = false;
    if (RELATE[n] && f.o?.k === 'this') { const s = held(); if (s.size) return new Set([r.of(RELATE[n], s)]); }
    for (const v of r.expr(f.o, env)) {
      if (v.k === 'fn' && /^(call|bindTo|__invoke)$/.test(n)) { hit = true; for (const x of r.call(v)) out.add(x); continue; }
      if (v.k === 'inst' || v.k === 'class') {
        if (r.has(v, n)) continue;
        // `User::factory()->suspended()->create()`: a factory is named after the model it makes
        if (n === 'factory') { const l = r.phpLast.get(`${v.c.name}Factory`); if (l) { hit = true; out.add(r.inst(l[0])); continue; } }
        if (v.k === 'inst' && /.Factory$/.test(v.c.name)) { const m = r.phpLast.get(v.c.name.slice(0, -7))?.[0]; if (m && /^(create|make|createOne|makeOne|createQuietly)$/.test(n)) { hit = true; out.add(r.inst(m)); out.add(r.of('seq', new Set([r.inst(m)]))); continue; } if (/^(count|for|has|state|sequence|times|recycle|afterCreating|afterMaking|connection|trashed|hasAttached|new|configure|for[A-Z]\w*|has[A-Z]\w*)$/.test(n)) { hit = true; out.add(v); continue; } }
        if (v.k === 'inst' && SAME.has(n)) { hit = true; out.add(v); continue; }
        const scoped = [...r.member(v, `scope${cap(n)}`)].some((x) => x.k === 'fn'), one = r.inst(v.c), model = r.line(one).some((b) => b.c.bases.some((t) => t.n && /(^|\\)(Model|Authenticatable|Pivot|User|Entity|Document)$/.test(t.n) && !r.type(t, r.classEnv(b.c)).size));
        if (scoped) { hit = true; out.add(r.of('seq', new Set([one]))); continue; }
        if (model) { if (n === 'get' || n === 'all') { hit = true; out.add(r.of('seq', new Set([one]))); } else if (ONE.has(n)) { hit = true; out.add(one); } else if (MANY.has(n)) { hit = true; out.add(r.of('seq', new Set([one]))); } if (hit) continue; }
        if (HOLD.test(n)) { const s = held(); if (s.size) { hit = true; for (const x of s) out.add(x); } }
        continue;
      }
      if (v.k !== 'of') continue;
      hit = true;
      if (MAPS.has(n)) out.add(r.of('seq', back()));
      else if (n === 'get' && !a.length) out.add(v.kind === 'seq' ? v : r.of('seq', v.s));
      else if (MANY.has(n) || [...v.s].some((x) => x.k === 'inst' && [...r.member(x, `scope${cap(n)}`)].length)) out.add(v.kind === 'seq' ? v : r.of('seq', v.s));
      if (ONE.has(n) && !(n === 'get' && !a.length)) for (const x of v.s) out.add(x);
    }
    if (hit) return out;
    if (HOLD.test(n) && !r.expr(f, env).size) { const s = held(); if (s.size) return s; }
    return null;
  },
};
