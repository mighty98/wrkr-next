// C and C++ files to facts, and what the two languages need from the resolver.
//
// A name is shared by every file that can see a declaration of it, and files see each other through #include. What a
// header declares, some other file defines: a call goes to the definition. Methods are often defined outside their class.
import { endOf, field, grammar, joined, kids, lineOf, text } from './parse.mjs';

const C = ['.c'], CPP = ['.h', '.cc', '.cpp', '.cxx', '.c++', '.hh', '.hpp', '.hxx', '.h++', '.ipp', '.inl', '.tcc', '.inc'];
export const extensions = [...C, ...CPP];

let parse = null;
export async function read(path, text) { parse = await grammar(C.some((x) => path.endsWith(x)) ? 'c' : 'cpp'); return parse(bare(text), (root) => moduleOf(root, path)); }

// Words the preprocessor takes away or turns into attributes: `class EXPORT Store {`, `API int open(...)`,
// `void f() REQUIRES(lock) {`. Where the language allows a type and a name, a third word can only be such a macro.
// They are blanked out, letter for letter, so every line and column stays.
const gap = (x) => x.replace(/[^\n]/g, ' ');
const WORDS = 'const|volatile|static|extern|inline|virtual|explicit|constexpr|consteval|constinit|friend|typedef|struct|class|enum|union|unsigned|signed|long|short|int|char|void|float|double|bool|auto|return|else|case|goto|new|delete|throw|using|namespace|template|typename|operator|public|private|protected|if|while|for|switch|do|sizeof|co_return|co_await|co_yield|mutable|register|restrict|_Noreturn|__inline|define|undef|ifdef|ifndef|include|pragma|error|elif|endif|defined|not|and|or|decltype|noexcept|final|override|import|module|export|concept|requires|thread_local|try|catch';
const TYPE = '(?:unsigned|signed|long|short|int|char|void|float|double|bool|struct|enum|static|inline|extern|virtual|explicit|constexpr)';
function bare(text) {
  return text
    // `PUBLIC(char *) name(`: the type is what stands between the brackets
    .replace(/^([ \t]*(?:(?:extern|static|inline)\s+)*)([A-Za-z_]\w*[ \t]*\()([^()\n;{}"']+)\)(?=[ \t\n]*(?:[A-Za-z_]\w*[ \t]+)?[A-Za-z_]\w*[ \t]*\([^;{}]*\)\s*[;{])/gm, (m, k, x, t) => (new RegExp(`^(?:${WORDS})\\b`).test(x) || !/^\s*(?:const\s+)?[A-Za-z_][\w:]*(?:\s+\w+)*[\s*&]*$/.test(t) ? m : `${k}${gap(x)}${t} `))
    .replace(/\b(class|struct|union)(\s+)((?:[A-Za-z_]\w*(?:\s*\([^()\n]*\))?\s+){1,3})(?=[A-Za-z_][\w:]*(?:\s*<[^<>{};]*>)?\s*(?:final\s*)?(?::(?!:)|\{))/g, (m, k, sp, x) => (/\b(final|class|struct|union)\b/.test(x) ? m : k + sp + gap(x)))
    .replace(/(\)\s*(?:const\b\s*)?(?:noexcept\b\s*)?(?:override\b\s*)?)((?:\b[A-Z][A-Z0-9_]{3,}\b(?:\s*\((?:[^()\n]|\([^()\n]*\))*\))?\s*)+)(?=[{;]|:(?!:)|=\s*0)/g, (m, a, x) => a + gap(x))
    .replace(new RegExp(`^([ \\t]*(?:(?:extern|static|inline|virtual)\\s+)*)(?!(?:${WORDS})\\b)([A-Za-z_]\\w*(?:[ \\t]*\\([^()\\n]*\\))?)(?=[ \\t]+(?:${TYPE}\\b|const[ \\t]+[A-Za-z_][\\w:]*[ \\t*&]+[A-Za-z_]|(?!(?:${WORDS})\\b)[A-Za-z_][\\w:]*(?:<[^<>;{}]*>)?[\\s*&]+(?!(?:${WORDS})\\b)[A-Za-z_~][\\w:~]*\\s*[(;=\\[]))`, 'gm'), (m, a, x) => (/^(?:else|return|case)$/.test(x) ? m : a + gap(x)));
}

const THROUGH = new Set(['unique_ptr', 'shared_ptr', 'weak_ptr', 'optional', 'reference_wrapper', 'atomic', 'auto_ptr', 'scoped_refptr', 'scoped_ptr', 'intrusive_ptr', 'observer_ptr', 'not_null', 'future', 'promise']);
const SEQ = new Set(['vector', 'list', 'deque', 'array', 'set', 'unordered_set', 'multiset', 'unordered_multiset', 'forward_list', 'queue', 'stack', 'priority_queue', 'span', 'initializer_list', 'valarray']);
const MAP = new Set(['map', 'unordered_map', 'multimap', 'unordered_multimap', 'flat_map', 'flat_hash_map', 'node_hash_map', 'btree_map']);

const segs = (n) => {
  if (!n) return [];
  if (n.type === 'qualified_identifier') { const s = field(n, 'scope'), name = field(n, 'name'); return [...(s ? segs(s) : ['']), ...segs(name || kids(n).at(-1))]; }
  if (/^template_(type|function|method)$/.test(n.type)) return segs(field(n, 'name'));
  if (n.type === 'nested_namespace_specifier') return kids(n).flatMap(segs);
  if (n.type === 'dependent_name' || n.type === 'dependent_type') return segs(kids(n).at(-1));
  if (n.type === 'destructor_name') return [`~${kids(n)[0]?.text || ''}`];
  return [n.text.replace(/\s+/g, '')];
};
const plain = (n, p = 0) => ({ k: 't', n, p });
/** A type as written before a name. */
function base(n) {
  if (!n) return null;
  switch (n.type) {
    case 'type_identifier': case 'identifier': case 'namespace_identifier': return { k: 't', n: n.text, l: lineOf(n) };
    case 'primitive_type': return plain(n.text);
    case 'sized_type_specifier': return plain('int');
    case 'struct_specifier': case 'class_specifier': case 'union_specifier': case 'enum_specifier': { const m = field(n, 'name'); return m ? base(m) : n.made ? { k: 't', n: n.made } : null; }
    case 'template_type': case 'qualified_identifier': {
      const s = segs(n), last = s.at(-1), t = n.type === 'template_type' ? n : innermost(n), a = t?.type === 'template_type' ? kids(field(t, 'arguments')).map((x) => (x.type === 'type_descriptor' ? whole(x) : null)) : [];
      if (THROUGH.has(last) && a[0]) return { ...a[0], p: 1 };
      if (SEQ.has(last)) return { k: 'seq', t: a[0] };
      if (MAP.has(last)) return { k: 'map', t: a[1] };
      if (/^(pair|tuple)$/.test(last)) return { k: 'tup', t: a };
      if (last === 'function' && t?.type === 'template_type') { const d = kids(field(t, 'arguments'))[0]; return d ? { k: 'fn', r: base(field(d, 'type')) } : null; }
      return { k: 't', n: s.filter(Boolean).join('.'), ...(s[0] === '' ? { top: true } : {}), ...(a.length ? { a } : {}), l: lineOf(n) };
    }
    case 'dependent_type': return base(kids(n)[0]);
    case 'type_descriptor': return whole(n);
    default: return null;   // auto, decltype
  }
}
const innermost = (n) => { while (n?.type === 'qualified_identifier') n = field(n, 'name') || kids(n).at(-1); return n; };
/** `const Store *`: a type with nothing named. */
function whole(n) { const t = base(field(n, 'type')), d = field(n, 'declarator'); return shaped(t, d).t; }

/** What a declarator makes of its type, and the name in it: { name, t, fn, args, ptr }. */
function shaped(t, d) {
  let ptr = 0, seq = 0, fn = null, inner = false;
  for (let n = d; n; ) {
    switch (n.type) {
      case 'pointer_declarator': case 'abstract_pointer_declarator': ptr++; if (fn && inner) fn = { ...fn, pointer: true }; n = field(n, 'declarator'); continue;
      case 'reference_declarator': case 'abstract_reference_declarator': ptr++; n = kids(n).find((x) => !/qualifier|modifier/.test(x.type)); continue;
      case 'array_declarator': case 'abstract_array_declarator': seq++; n = field(n, 'declarator'); continue;
      case 'function_declarator': case 'abstract_function_declarator': fn ||= { node: n, params: field(n, 'parameters'), ptr }; n = field(n, 'declarator'); inner = false; continue;
      case 'parenthesized_declarator': case 'abstract_parenthesized_declarator': inner = true; n = kids(n).find((x) => /declarator|identifier/.test(x.type)); continue;
      case 'init_declarator': n = field(n, 'declarator'); continue;
      case 'attributed_declarator': n = kids(n)[0]; continue;
      default: {
        if (t?.k === 't' && ptr && !fn) t = { ...t, p: ptr };
        if (fn?.pointer) return { name: n, t: { k: 'fn', r: t }, fn: null, ptr: 1 };
        return { name: n, t: seq && !fn ? { k: 'seq', t } : t, fn, ptr: ptr + seq };
      }
    }
  }
  if (t?.k === 't' && ptr) t = { ...t, p: ptr };
  return { name: null, t: seq ? { k: 'seq', t } : t, fn, ptr: ptr + seq };
}

const blank = (name, q, n) => ({ name, q, start: lineOf(n), line: lineOf(n), end: endOf(n), fns: [], classes: [], binds: [], refs: [], lambdas: [], imports: [] });

/** Names given in this stretch of code, seen only from here. */
const inner = (at) => ({ ...at, vars: new Map(), out: at });
let count = 0;
function give(name, at) { const id = `${name}@${++count}`; at.vars.set(name, id); return id; }
function named(name, at) { for (let x = at; x; x = x.out) { const id = x.vars?.get(name); if (id) return id; } return name; }

function moduleOf(root, path) {
  const mod = { path, lang: 'cpp', fns: [], classes: [], imports: [], binds: [], refs: [], lambdas: [], names: [], includes: [], usings: [], outside: [] };
  count = 0;
  walk(root, { mod, fn: mod, scope: mod, cls: null, q: '', ns: '', local: false, vars: new Map(), out: null });
  return mod;
}
function walk(n, at) { for (const c of kids(n)) visit(c, at); }

function templates(n, x, at) {
  const list = at.tps || [];
  x.tps = list.map((t) => t.n); x.bounds = list.map(() => null);
  void n;
}

function params(list, own) {
  const out = [];
  for (const p of list ? kids(list) : []) {
    if (p.type === 'variadic_parameter' || p.type === '...') { out.push({ n: '...', rest: 'seq' }); continue; }
    if (!/parameter_declaration$/.test(p.type)) continue;
    const s = shaped(base(field(p, 'type')), field(p, 'declarator')), dflt = field(p, 'default_value');
    if (!s.name && s.t?.n === 'void' && !s.t.p) continue;
    out.push({ n: s.name && /identifier$/.test(s.name.type) ? give(s.name.text, own) : `<${out.length}>`, t: s.fn ? { k: 'fn', r: s.t } : s.t, ...(dflt ? { d: { k: 'lit', t: 'default' } } : {}), ...(p.type === 'variadic_parameter_declaration' ? { rest: 'seq' } : {}) });
  }
  return out;
}

/** A function: defined (`body`), or only declared. */
function func(n, at, s) {
  const path = segs(s.name), name0 = path.at(-1), owner = path.slice(0, -1).filter(Boolean), simple = name0.replace(/^operator\s*/, 'operator'), cls = owner.at(-1) || at.cls?.name;
  const ctor = !!cls && simple === cls, name = ctor ? '<init>' : simple;
  const f = { ...blank(name, at.q + (ctor ? cls : name), n), params: [], ret: ctor || simple[0] === '~' ? null : s.t, returns: [], yields: [], is: {}, ns: at.ns };
  templates(n, f, at);
  if (ctor) f.is.ctor = true;
  if (owner.length) f.owner = owner;
  if (at.local || kids(n).some((x) => x.type === 'storage_class_specifier' && x.text === 'static') && !at.cls && !owner.length) f.is.local = true;
  if (at.cls && kids(n).some((x) => x.text === 'static')) f.is.static = true;
  const own = { ...at, fn: f, scope: f, q: `${f.q}.`, vars: new Map(), out: null, tps: null, cls: at.cls };
  f.params = params(s.fn.params, own);
  const body = field(n, 'body');
  const trailing = kids(s.fn.node).find((x) => x.type === 'trailing_return_type'); if (trailing) f.ret = whole(kids(trailing)[0]) || f.ret;
  if (!body) { if (field(n, 'default_value')?.text === '0') f.is.abstract = true; f.is.decl = true; if (kids(n).some((x) => /^(default|delete)_method_clause$/.test(x.type))) f.is.decl = false; return f; }
  for (const i of kids(n).filter((x) => x.type === 'field_initializer_list').flatMap(kids)) {
    const l = kids(i), a = l.slice(1).flatMap((x) => kids(x)).map((x) => expr(x, own));
    if (l[0]) { const p = segs(l[0]), e = { k: 'init', s: p, n: p.at(-1), line: lineOf(l[0]), call: true, args: a }; f.refs.push(e); }
  }
  statement(body, own);
  return f;
}

function visit(n, at) {
  switch (n.type) {
    case 'preproc_include': { const p = field(n, 'path'); if (p) at.mod.includes.push(p.text.replace(/^["<]|[">]$/g, '')); return; }
    case 'preproc_def': {
      const name = field(n, 'name')?.text, v = field(n, 'value')?.text.trim();
      if (!name) return;
      const e = v && v.length < 4000 ? body(v, at, lineOf(n), []) : null;
      at.mod.names.push({ name, q: name, start: lineOf(n), end: endOf(n), kind: 'value', ns: '', macro: true, e });
      return;
    }
    case 'preproc_function_def': {
      const name = field(n, 'name').text, v = field(n, 'value')?.text, f = { ...blank(name, name, n), params: [], ret: null, returns: [], yields: [], is: { macro: true }, ns: '' }, own = { ...at, fn: f, scope: f, q: `${name}.`, vars: new Map(), out: null, cls: null };
      f.end = Math.max(f.start, endOf(n) - 1);
      f.params = kids(field(n, 'parameters')).map((p) => (p.type === 'identifier' ? { n: give(p.text, own) } : { n: '...', rest: 'seq' }));
      if (v) { const e = body(v.replace(/\\\r?\n/g, ' \n').replace(/##?/g, ' '), own, lineOf(field(n, 'value')), f.params); if (e) f.returns.push(e); }
      at.mod.fns.push(f);
      return;
    }
    case 'preproc_if': case 'preproc_ifdef': case 'preproc_elif': case 'preproc_elifdef': case 'preproc_else': case 'linkage_specification': case 'declaration_list': case 'ERROR': case 'translation_unit': {
      const skip = field(n, 'condition') || field(n, 'name');
      for (const c of kids(n)) if (!(skip && c.startIndex === skip.startIndex) && c.type !== 'string_literal') visit(c, at);
      return;
    }
    case 'namespace_definition': { const p = segs(field(n, 'name')).filter(Boolean); const b = field(n, 'body'); if (b) walk(b, { ...at, ns: [at.ns, ...p].filter(Boolean).join('.'), local: at.local || !p.length }); return; }
    case 'namespace_alias_definition': at.mod.usings.push({ ns: at.ns, as: field(n, 'name').text, s: segs(kids(n).at(-1)).filter(Boolean) }); return;
    case 'using_declaration': {
      const l = kids(n), s = segs(l.at(-1)).filter(Boolean);
      if (at.cls) return;
      at.mod.usings.push({ ns: at.ns, s, ...(/^using\s+namespace\b/.test(n.text) ? { all: true } : { as: s.at(-1) }) });
      return;
    }
    case 'alias_declaration': title(field(n, 'name'), whole(field(n, 'type')), n, at); return;
    case 'type_definition': {
      const t = field(n, 'type'), list = n.children.filter((c, i) => c.type !== ';' && fieldAt(n, i) === 'declarator'), first = list[0] && shaped(null, list[0]);
      const anonymous = /^(struct|union|enum|class)_specifier$/.test(t?.type) && !field(t, 'name') && field(t, 'body');
      if (anonymous && first?.name) klass(t, at, first.name.text); else if (t) bodyOf(t, at);
      list.forEach((d, i) => { const s = shaped(anonymous ? { k: 't', n: first.name.text } : base(t), d); if (s.name && !(anonymous && !i)) title(s.name, s.fn ? { k: 'fn', r: s.t } : s.t, n, at); });
      return;
    }
    case 'template_declaration': { const tps = kids(field(n, 'parameters')).filter((x) => /type_parameter/.test(x.type)).map((x) => ({ n: kids(x).find((y) => y.type === 'type_identifier')?.text })).filter((x) => x.n); for (const c of kids(n)) if (c.type !== 'template_parameter_list') visit(c, { ...at, tps: [...(at.tps || []), ...tps] }); return; }
    case 'struct_specifier': case 'class_specifier': case 'union_specifier': case 'enum_specifier': bodyOf(n, at); return;
    case 'function_definition': {
      const t = field(n, 'type'); if (t) bodyOf(t, at);
      const s = shaped(base(t), field(n, 'declarator'));
      if (!s.fn || !s.name) { const b = field(n, 'body'); if (b) statement(b, at); return; }
      const f = func(n, at, s);
      if (f.owner) at.mod.outside.push(f); else at.scope.fns.push(f);
      if (f.owner) at.mod.fns.push(f);
      return;
    }
    case 'declaration': case 'field_declaration': declare(n, at); return;
    case 'friend_declaration': case 'access_specifier': case 'static_assert_declaration': case 'preproc_call': case 'type_qualifier': case 'storage_class_specifier': case 'attribute_specifier': case 'attribute_declaration': return;
    default: if (at.fn !== at.scope || at.fn !== at.mod) statement(n, at); else if (/_statement$|_expression$|^identifier$/.test(n.type)) statement(n, at);
  }
}
const fieldAt = (n, i) => { const c = n.walk(); if (!c.gotoFirstChild()) return null; for (let k = 0; k < i; k++) if (!c.gotoNextSibling()) return null; return typeof c.currentFieldName === 'function' ? c.currentFieldName() : c.currentFieldName; };
const title = (name, t, n, at) => { if (name) at.mod.names.push({ name: name.text, q: at.q + name.text, start: lineOf(n), end: endOf(n), kind: 'type', ns: at.ns, cls: at.cls?.name, t, alias: true, tps: at.tps?.map((x) => x.n) }); };

/** The text of a macro, read as code. */
function body(text, at, line, given) {
  let e = null;
  void given;
  const own = inner(at);
  parse(`${'\n'.repeat(line - 1)}void m(){ ${text}\n;}`, (root) => { const b = root.descendantsOfType('compound_statement')[0]; if (b) for (const c of kids(b)) { const x = statement(c, own); if (c.type === 'expression_statement') e = x; } });
  return e;
}

function bodyOf(n, at) { if (/^(struct|union|enum|class)_specifier$/.test(n.type) && field(n, 'body')) klass(n, at, field(n, 'name') ? segs(field(n, 'name')).at(-1) : null); }

function klass(n, at, name) {
  const c = { ...blank(name || `<anonymous ${lineOf(n)}>`, at.q + (name || '<anonymous>'), n), bases: [], fields: [], kind: n.type.replace('_specifier', ''), ns: at.ns };
  if (!name) { n.made = c.name; }
  if (at.local) c.local = true;
  templates(n, c, at);
  const owner = field(n, 'name')?.type === 'qualified_identifier' ? segs(field(n, 'name')).slice(0, -1) : null;
  if (owner) c.ns = [at.ns, ...owner].filter(Boolean).join('.');
  at.scope.classes.push(c);
  if (c.kind === 'enum') {
    for (const e of kids(field(n, 'body'))) if (e.type === 'enumerator') { const id = field(e, 'name'); c.fields.push({ n: id.text, t: { k: 't', n: c.name }, e: null }); at.mod.names.push({ name: id.text, q: at.q + id.text, start: lineOf(e), end: endOf(e), kind: 'value', ns: at.ns, t: name ? { k: 't', n: name } : null, member: at.cls }); }
    return c;
  }
  for (const b of kids(n).filter((x) => x.type === 'base_class_clause').flatMap(kids)) { const t = base(b); if (t) c.bases.push(t); }
  const own = { ...at, scope: c, fn: c, cls: c, q: `${c.q}.`, tps: null, local: false };
  walk(field(n, 'body'), own);
  return c;
}

/** `int a, *b = f();`, `Store s(1);`, `int open(int);`, a field, a method. */
function declare(n, at) {
  const tn = field(n, 'type'); if (tn) bodyOf(tn, at);
  const t0 = tn ? (/_specifier$/.test(tn.type) && !field(tn, 'name') && field(tn, 'body') ? { k: 't', n: at.scope.classes.at(-1)?.name } : base(tn)) : null, inBody = at.fn !== at.mod && at.fn !== at.cls;
  const still = kids(n).some((x) => x.type === 'storage_class_specifier' && x.text === 'static'), outer = kids(n).some((x) => x.type === 'storage_class_specifier' && x.text === 'extern');
  n.children.forEach((d, i) => {
    if (fieldAt(n, i) !== 'declarator') return;
    const s = shaped(t0, d), init = d.type === 'init_declarator' ? field(d, 'value') : field(n, 'default_value') || field(n, 'value');
    if (!s.name) return;
    if (s.fn && !(inBody && !outer && variable(s.fn.params))) {
      const f = func(n, at, s);
      if (f.owner) { at.mod.outside.push(f); at.mod.fns.push(f); } else at.scope.fns.push(f);
      return;
    }
    const args = init?.type === 'argument_list' || init?.type === 'initializer_list' ? kids(init).filter((x) => x.type !== 'initializer_pair').map((x) => expr(x, at)) : s.fn ? kids(s.fn.params).map((x) => expr(field(x, 'type'), at)) : [];
    const e = init && !/^(argument_list)$/.test(init.type) ? expr(init, at) : null;
    // an object is made here: its constructor runs
    if (tn && !s.ptr && t0?.k === 't' && !/^(primitive_type|sized_type_specifier)$/.test(tn.type) && (inBody || at.fn === at.mod) && (!e || /_list$/.test(init.type)) && !outer) at.fn.refs.push(asName(t0, lineOf(s.name), args));
    if (at.cls && at.fn === at.cls) { at.cls.fields.push({ n: s.name.text, t: s.t, e: e ? { k: 'expr', e } : null, static: still }); return; }
    const v = { k: 'join', of: [...(s.t ? [{ k: 'type', t: s.t }] : []), ...(e ? [{ k: 'fallback', e }] : [])] };
    if (s.name.type === 'structured_binding_declarator') { kids(s.name).forEach((x, k) => at.fn.binds.push({ to: give(x.text, at), v: { k: 'item', i: k, of: v } })); return; }
    if (inBody && !outer) at.fn.binds.push({ to: give(segs(s.name).at(-1), at), v });
    else if (!inBody) { const p = segs(s.name); if (p.length === 1) at.mod.names.push({ name: p[0], q: at.q + p[0], start: lineOf(d), end: endOf(d), kind: 'value', ns: at.ns, t: s.t, e, local: still || at.local }); }
  });
}
/** `Store t(n)` reads like a function that takes an `n`; in a body it is an object, unless it names types it knows. */
const variable = (list) => { const l = kids(list); return l.length > 0 && l.every((p) => p.type === 'parameter_declaration' && !field(p, 'declarator') && field(p, 'type')?.type === 'type_identifier'); };
const asName = (t, line, args) => { const s = t.n.split('.'); return s.length > 1 ? { k: 'path', s, n: s.at(-1), line, call: true, args } : { k: 'name', n: t.n, line, call: true, args, type: true }; };

function statement(n, at) {
  switch (n?.type) {
    case undefined: return null;
    case 'compound_statement': { const own = inner(at); for (const c of kids(n)) statement(c, own); return null; }
    case 'declaration': case 'type_definition': case 'alias_declaration': case 'struct_specifier': case 'class_specifier': case 'union_specifier': case 'enum_specifier': case 'using_declaration': case 'preproc_def': case 'preproc_function_def': case 'preproc_include': case 'function_definition': case 'namespace_alias_definition': visit(n, at); return null;
    case 'preproc_if': case 'preproc_ifdef': case 'preproc_else': case 'preproc_elif': { const skip = field(n, 'condition') || field(n, 'name'); for (const c of kids(n)) if (!(skip && c.startIndex === skip.startIndex)) statement(c, at); return null; }
    case 'expression_statement': return kids(n)[0] ? expr(kids(n)[0], at) : null;
    case 'return_statement': case 'co_return_statement': { const c = kids(n)[0], e = c && expr(c, at); if (e) at.fn.returns?.push(e); return null; }
    case 'if_statement': case 'while_statement': case 'switch_statement': case 'for_statement': { const own = inner(at); for (const c of kids(n)) statement(c, own); return null; }
    case 'condition_clause': case 'init_statement': case 'else_clause': case 'case_statement': case 'labeled_statement': case 'do_statement': case 'try_statement': { for (const c of kids(n)) if (c.type !== 'statement_identifier') statement(c, at); return null; }
    case 'catch_clause': { const own = inner(at); params(field(n, 'parameters'), own).forEach((p) => at.fn.binds.push({ to: p.n, v: { k: 'type', t: p.t } })); statement(field(n, 'body'), own); return null; }
    case 'for_range_loop': {
      const own = inner(at), e = expr(field(n, 'right'), at), s = shaped(base(field(n, 'type')), field(n, 'declarator')), v = s.t ? { k: 'type', t: s.t } : { k: 'elem', e };
      if (s.name?.type === 'structured_binding_declarator') kids(s.name).forEach((x, i) => at.fn.binds.push({ to: give(x.text, own), v: { k: 'item', i, of: { k: 'elem', e } } })); else if (s.name) at.fn.binds.push({ to: give(s.name.text, own), v });
      statement(field(n, 'body'), own);
      return null;
    }
    case 'break_statement': case 'continue_statement': case 'goto_statement': case 'access_specifier': return null;
    default: return expr(n, at);
  }
}

const argsOf = (list, at) => (list ? kids(list) : []).map((x) => expr(x, at));
const any = (l) => { const e = l.filter(Boolean); return e.length > 1 ? { k: 'any', e } : e[0] || null; };

function expr(n, at) {
  if (!n) return null;
  const many = (l) => l.map((x) => expr(x, at));
  switch (n.type) {
    case 'identifier': case 'type_identifier': case 'field_identifier': case 'namespace_identifier': { const e = { k: 'name', n: named(n.text, at), line: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'this': return { k: 'this' };
    case 'qualified_identifier': case 'template_function': { const s = segs(n), a = targs(n); if (s.length < 2) { const e = { k: 'name', n: named(s[0], at), line: lineOf(n), targs: a }; at.fn.refs.push(e); return e; } const e = { k: 'path', s, n: s.at(-1), line: lineOf(innermost(n)), targs: a }; if (s.at(-2)) e.t = { k: 't', n: s.slice(0, -1).filter(Boolean).join('.'), l: lineOf(n) }; at.fn.refs.push(e); return e; }
    case 'template_type': case 'primitive_type': case 'sized_type_specifier': return { k: 'typed', t: base(n) };
    case 'field_expression': { const p = field(n, 'field'), o = expr(field(n, 'argument'), at), e = { k: 'attr', o, n: segs(p).at(-1), line: lineOf(p), ...(p.type === 'template_method' ? { targs: targs(p) } : {}) }; at.fn.refs.push(e); return e; }
    case 'call_expression': {
      const fn = field(n, 'function'), list = field(n, 'arguments'), s = segs(fn).filter(Boolean), last = s.at(-1);
      if (/^template_function$/.test(fn.type) && /_cast$/.test(last)) { const [e] = argsOf(list, at); return { k: 'cast', t: targs(fn)[0], e }; }
      if (/^(template_function|qualified_identifier)$/.test(fn.type) && /^(make_unique|make_shared|make_ref|make_scoped_refptr|allocate_shared)$/.test(last)) { argsOf(list, at); const t = targs(fn)[0]; if (t) return { k: 'made', t }; }
      if (fn.type === 'primitive_type') { argsOf(list, at); return null; }
      const f = expr(fn, at), a = [], e = { k: 'call', f, a, line: lineOf(n) };
      if (f && f.n) { f.call = true; f.args = a; }
      a.push(...argsOf(list, at));
      a.forEach((x, i) => { if (x?.k === 'fn') x.fn.arg = { call: e, i }; });
      return e;
    }
    case 'new_expression': { const t = base(field(n, 'type')), a = argsOf(field(n, 'arguments'), at); if (t?.k === 't') at.fn.refs.push(asName(t, lineOf(field(n, 'type')), a)); return { k: 'made', t }; }
    case 'compound_literal_expression': { const t = field(n, 'type')?.type === 'type_descriptor' ? whole(field(n, 'type')) : base(field(n, 'type')), a = kids(field(n, 'value') || { namedChildren: [] }).map((x) => expr(x, at)); if (t?.k === 't' && t.l) at.fn.refs.push(asName(t, t.l, a)); return { k: 'made', t }; }
    case 'cast_expression': { const e = expr(field(n, 'value'), at), t = whole(field(n, 'type')); return t ? { k: 'cast', t, e } : e; }
    case 'pointer_expression': { const e = expr(field(n, 'argument'), at); return n.text[0] === '*' ? { k: 'star', e } : e; }
    case 'subscript_expression': { const o = expr(field(n, 'argument'), at); const i = field(n, 'indices') || field(n, 'index'); if (i) many(i.type === 'subscript_argument_list' ? kids(i) : [i]); return { k: 'sub', o, i: null }; }
    case 'lambda_expression': {
      const d = field(n, 'declarator'), f = { ...blank('', `${at.q}<lambda>`, n), params: [], ret: null, returns: [], yields: [], is: { lambda: true } }, own = { ...inner(at), fn: f, scope: f };
      at.fn.lambdas.push(f);
      f.params = params(d && field(d, 'parameters'), own);
      const r = d && kids(d).find((x) => x.type === 'trailing_return_type'); if (r) f.ret = whole(kids(r)[0]);
      for (const c of kids(field(n, 'captures') || { namedChildren: [] })) { const v = field(c, 'right') || (/init/.test(c.type) ? kids(c).at(-1) : null), to = v && (field(c, 'left') || kids(c)[0]); if (to) f.binds.push({ to: give(to.text, own), v: { k: 'expr', e: expr(v, at) } }); }
      statement(field(n, 'body'), own);
      return { k: 'fn', fn: f };
    }
    case 'conditional_expression': { expr(field(n, 'condition'), at); const c = field(n, 'consequence'); return any([c && expr(c, at), expr(field(n, 'alternative'), at)]); }
    case 'assignment_expression': { const l = field(n, 'left'), e = expr(field(n, 'right'), at); if (l.type === 'identifier' && named(l.text, at) !== l.text) at.fn.binds.push({ to: named(l.text, at), v: { k: 'expr', e, set: true } }); else expr(l, at); return e; }
    case 'binary_expression': { const [l, r] = many([field(n, 'left'), field(n, 'right')]); const op = n.children[1]?.type; return (op === '+' && joined(l, r)) || (/^[-+]$/.test(op) ? l : { k: 'lit', t: 'number_literal' }); }
    case 'comma_expression': return many(kids(n)).at(-1);
    case 'parenthesized_expression': return expr(kids(n)[0], at);
    case 'update_expression': return expr(field(n, 'argument') || kids(n)[0], at);
    case 'unary_expression': expr(field(n, 'argument') || kids(n)[0], at); return { k: 'lit', t: 'number_literal' };
    case 'initializer_list': return { k: 'seq', e: many(kids(n)).filter(Boolean) };
    case 'initializer_pair': return expr(field(n, 'value') || kids(n).at(-1), at);
    case 'concatenated_string': return many(kids(n)).reduce((l, r) => joined(l, r));
    case 'string_literal': case 'raw_string_literal': return text('string_literal', kids(n).filter((x) => x.type !== 'raw_string_delimiter').map((x) => x.text));
    case 'number_literal': case 'char_literal': case 'true': case 'false': return { k: 'lit', t: n.type, zero: n.text === '0' };
    case 'null': case 'nullptr': case 'sizeof_expression': case 'alignof_expression': case 'offsetof_expression': case 'type_descriptor': case 'comment': if (n.type === 'sizeof_expression' && field(n, 'value')) expr(field(n, 'value'), at); return null;
    case 'preproc_def': case 'preproc_function_def': case 'preproc_call': case 'preproc_include': visit(n, at); return null;
    default: if (/^(declaration|compound_statement|expression_statement|return_statement|if_statement|while_statement|for_statement|do_statement|switch_statement|for_range_loop|preproc_if|preproc_ifdef|preproc_else)$/.test(n.type)) return statement(n, at); many(kids(n)); return null;
  }
}
/** `make<Store, 3>`: the types between the angle brackets. */
function targs(n) { const t = innermost(n), a = t && field(t, 'arguments'); return a && /^template/.test(t.type) ? kids(a).map((x) => (x.type === 'type_descriptor' ? whole(x) : null)) : []; }

// ---- what the two languages mean by these facts

const none = () => new Set();
const FRONT = /^(front|back|at|top|value|get|data|begin|end|rbegin|rend|cbegin|cend|find|lower_bound|upper_bound|emplace_back|insert|emplace)$/, ITER = /^(begin|end|rbegin|rend|cbegin|cend|find|lower_bound|upper_bound|insert|emplace|data)$/;
const dir = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const tidy = (p) => { const out = []; for (const x of p.split('/')) if (x === '..') out.pop(); else if (x && x !== '.') out.push(x); return out.join('/'); };

export const policy = {
  ctor: '<init>', implicitThis: true, declares: true, overloads: true, shadow: true, oneOf: true, entries: true, filesApart: true, callable: 'operator()', index: ['operator[]'], iterate: [['begin', 'operator*']],
  extension: () => [],
  pointers: true,   // `p[i]` of a pointer is what it points to
  module: () => [],
  inside: (env) => { for (let x = env; x; x = x.up) if (x.fn.ns !== undefined) return x.fn.ns; return env.self?.c?.ns || ''; },

  open(r, mods) {
    const files = new Map(mods.map((m) => [m.path, m])), tails = new Map();
    for (const p of files.keys()) { const b = p.split('/').pop(); if (!tails.has(b)) tails.set(b, []); tails.get(b).push(p); }
    r.cc = { items: new Map(), reach: new Map(), spaces: new Set(), found: new Map(), files, tails };
    const put = (ns, name, kind, x, m) => { const k = [ns, name].filter(Boolean).join('.'); if (!r.cc.items.has(k)) r.cc.items.set(k, []); r.cc.items.get(k).push({ kind, x, m }); const s = ns.split('.'); for (let i = 1; ns && i <= s.length; i++) r.cc.spaces.add(s.slice(0, i).join('.')); };
    const types = (c, ns, m) => { put(ns, c.name, 'type', c, m); for (const k of c.classes) types(k, [ns, c.name].filter(Boolean).join('.'), m); };
    for (const m of mods) { for (const c of m.classes) types(c, c.ns, m); for (const x of m.names) put([x.ns, x.member ? x.member.q : x.q.split('.').slice(0, -1).join('.')].filter(Boolean).join('.'), x.name, 'name', x, m); }
    for (const m of mods) {
      // `void Store::open() {}`: a method of Store, or a function of a namespace of that name
      for (const f of m.outside) {
        const c = policy.items(r, f.owner, f.ns, m).find((x) => x.kind === 'type')?.x;
        m.fns.splice(m.fns.indexOf(f), 1);
        if (!c) { f.ns = [f.ns, ...f.owner].filter(Boolean).join('.'); if (r.cc.spaces.has(f.ns)) m.fns.push(f); else { f.lost = true; m.fns.push(f); } continue; }
        c.fns.push(f);
        Object.assign(r.owners.get(f), { cls: c, up: null });
        f.q = `${c.q}.${f.is.ctor ? c.name : f.name}`;
        if (c.tps?.length && f.tps?.length) f.tps = f.tps.filter((t) => c.tps.includes(t) ? false : true), f.bounds = f.tps.map(() => null);
      }
      m.outside = [];
    }
    for (const m of mods) for (const f of m.fns) put(f.ns || '', f.name, 'fn', f, m);
    // what is defined stands for what is only declared
    const same = (a, b) => a.params.length === b.params.length && a.params.every((p, i) => { const x = p.t, y = b.params[i].t; return !x || !y || x.k !== y.k || x.k !== 't' || x.n.split('.').pop() === y.n.split('.').pop(); });
    const settle = (l) => { for (const d of l) if (d.is.decl) { const defs = l.filter((f) => !f.is.decl && f.name === d.name && !f.is.macro); const one = defs.find((f) => same(f, d)) || (defs.length === 1 && l.filter((f) => f.is.decl && f.name === d.name).length === 1 ? defs[0] : null); if (one) { d.is.overload = true; one.is.told = d; if (d.is.static) one.is.static = true; if (d.is.abstract) one.is.abstract = false; one.params.forEach((p, i) => { if (!p.d && d.params[i]?.d) p.d = d.params[i].d; }); if (!one.ret && d.ret) one.ret = d.ret; } } };
    const classes = (c) => { settle(c.fns); c.classes.forEach(classes); };
    for (const m of mods) m.classes.forEach(classes);
  },

  /** The files a file sees: itself and everything it includes, and what those include. */
  reach(r, m) {
    let s = r.cc.reach.get(m);
    if (s) return s;
    r.cc.reach.set(m, (s = new Set([m])));
    for (const x of s) for (const inc of x.includes || []) {
      const at = tidy(`${dir(x.path)}/${inc}`), near = r.cc.files.get(at) || r.cc.files.get(tidy(inc)), l = near ? [near] : (r.cc.tails.get(inc.split('/').pop()) || []).filter((p) => p.endsWith(`/${tidy(inc)}`) || p === inc).map((p) => r.cc.files.get(p));
      // several files answer to that name: the nearest one
      const best = l.length > 1 ? [...l].sort((p, q) => common(q.path, m.path) - common(p.path, m.path))[0] : l[0];
      if (best) s.add(best);
    }
    return s;
  },

  /** What a full name stands for, as seen from a file. */
  find(r, full, m) {
    const key = `${full}|${m.path}`, had = r.cc.found.get(key);
    if (had) return had;
    const all = r.cc.items.get(full) || [], sees = policy.reach(r, m), out = [];
    const near = all.filter((i) => sees.has(i.m)), open = all.filter((i) => !(i.x.is?.local || i.x.local || i.x.macro || i.x.is?.macro));
    const direct = near.filter((i) => i.kind !== 'fn' || !i.x.is.decl), told = near.filter((i) => i.kind === 'fn' && i.x.is.decl);
    // `typedef struct node node;` gives the name to what has it already
    const type = direct.some((i) => i.kind === 'type');
    out.push(...direct.filter((i) => !(type && i.kind === 'name' && i.x.alias)));
    // declared where we can see it: defined in a file that sees that declaration too, or that says the same by itself
    if (told.length && !direct.some((i) => i.kind === 'fn')) {
      const defs = open.filter((i) => i.kind === 'fn' && !i.x.is.decl), its = defs.filter((d) => { const s = policy.reach(r, d.m); return told.some((t) => s.has(t.m)); });
      out.push(...(its.length ? its : defs.length ? closest(defs, m) : told));
    }
    // a type or a value used through a file the reading could not follow
    if (!out.length && !told.length) { const l = open.filter((i) => i.kind !== 'fn'); if (l.length) out.push(...closest(l, m)); }
    r.cc.found.set(key, out);
    return out;
  },

  /** What a name written in a namespace leads to: outwards through the namespaces, then through `using`. */
  items(r, s, ns, m) {
    const top = s[0] === '', p = s.filter(Boolean), up = ns ? ns.split('.') : [], uses = [...policy.reach(r, m)].flatMap((x) => x.usings || []);
    const at = (base) => {
      const full = [...base, ...p];
      const l = policy.find(r, full.join('.'), m);
      if (l.length) return l;
      // a member of a type: `Store::open`, `Color::Red`
      for (let j = p.length - 1; j > 0; j--) { const c = policy.find(r, [...base, ...p.slice(0, j)].join('.'), m).filter((x) => x.kind !== 'fn'); if (c.length) return c.map((x) => ({ kind: 'member', of: x, rest: p.slice(j) })); }
      return [];
    };
    for (let i = top ? 0 : up.length; i >= 0; i--) {
      const l = at(up.slice(0, i));
      if (l.length) return l;
      const here = up.slice(0, i).join('.');
      for (const u of uses) if (u.ns === here) {
        const as = u.all ? [...u.s, ...p] : u.as === p[0] ? [...u.s, ...p.slice(1)] : null;
        if (!as) continue;
        for (let k = i; k >= 0; k--) { const f = [...up.slice(0, k), ...as], got = policy.find(r, f.join('.'), m); if (got.length) return got; for (let j = f.length - 1; j > 0; j--) { const c = policy.find(r, f.slice(0, j).join('.'), m).filter((x) => x.kind !== 'fn'); if (c.length) return c.map((x) => ({ kind: 'member', of: x, rest: f.slice(j) })); } }
      }
    }
    return [];
  },
  title: (r, s, ns, m) => policy.items(r, s, ns, m).find((x) => x.kind === 'name')?.x || null,

  values(r, l, args = null) {
    const out = none();
    for (const i of l) {
      if (i.kind === 'type') out.add(r.klass(i.x, args));
      else if (i.kind === 'fn') { if (!i.x.is.overload) out.add(r.func(i.x, null)); }
      else if (i.kind === 'name') { const env = r.env(i.m); for (const v of r.guarded(i.x, env, () => new Set(i.x.t ? policy.typed(r, i.x.t, i.x.ns, i.m, env) : i.x.e ? r.expr(i.x.e, env) : []))) out.add(i.x.alias && v.k === 'inst' ? r.klass(v.c, v.args || args) : v); }
      else if (i.kind === 'member') { let vals = policy.values(r, [i.of]); for (const n of i.rest) { const s = none(); for (const v of vals) for (const x of r.member(v, n)) s.add(x); vals = s; } for (const v of vals) out.add(v); }
    }
    return out;
  },
  /** A type written at the outside of a file, in the namespace it stands in. */
  typed(r, t, ns, m, env) { if (t.k !== 't') return r.type(t, env); const out = none(); for (const v of policy.values(r, policy.items(r, t.n.split('.'), ns, m), t.a?.length ? t.a.map((x) => (x ? r.type(x, env) : none())) : null)) out.add(v.k === 'class' ? r.inst(v.c, v.args) : v); return out; },

  /** Where a name is looked for first: the classes around the code and what they extend, then the namespace. */
  scoped(r, s, env) {
    if (env.self && s[0] !== '') for (const b of r.line(env.self)) { const up = [b.c.ns, b.c.q].filter(Boolean).join('.').split('.'), o = r.owners.get(b.c)?.mod || env.mod; for (let i = up.length; i > (b.c.ns ? b.c.ns.split('.').length : 0); i--) { const l = policy.find(r, [...up.slice(0, i), ...s].join('.'), o).filter((x) => x.kind !== 'fn'); if (l.length) return l; } }
    return policy.items(r, s, policy.inside(env), env.mod);
  },
  global: (r, n, env) => policy.values(r, policy.scoped(r, [n], env)),
  type(r, t, env) {
    const s = t.n.split('.'), a = t.a?.length ? t.a.map((x) => (x ? r.type(x, env) : none())) : null;
    let vals = none();
    if (s.length === 1 && !t.top) vals = r.lookup(s[0], env);
    if (![...vals].some((v) => v.k !== 'fn')) vals = policy.values(r, policy.scoped(r, t.top ? ['', ...s] : s, env));
    const out = none();
    for (const v of vals) if (v.k === 'class') out.add(r.inst(v.c, a || v.args)); else if (v.k !== 'fn') out.add(v);
    return out;
  },

  value(r, e, env) {
    switch (e.k) {
      case 'path': {
        const s = e.s, up = none();
        // `Base::run()` inside a class: the method of the one above, on this object
        if (env.self && s.length === 2) { const c = [...policy.type(r, { n: s[0] }, env)].find((v) => v.k === 'inst'); if (c) { const line = r.line(env.self).find((b) => b.c === c.c); for (const v of r.member(line || r.klass(c.c, c.args), s[1])) up.add(v); if (up.size) return up; } }
        return policy.values(r, policy.scoped(r, s, env));
      }
      case 'init': { const t = policy.type(r, { n: e.s.filter(Boolean).join('.') }, env), out = none(); for (const v of t) if (v.k === 'inst' && r.line(env.self || v).some((b) => b.c === v.c)) out.add(r.klass(v.c, v.args)); if (out.size || !env.self) return out; if (r.held(env.self, e.n).some(([, l]) => l.some((x) => x.v?.t?.p))) return out;   // a pointer is set, nothing is made
 for (const v of r.member(env.self, e.n)) if (v.k === 'inst') out.add(r.klass(v.c, v.args)); return out; }
      case 'made': return r.type(e.t, env);
      case 'typed': { const out = none(); for (const v of r.type(e.t, env)) out.add(v.k === 'inst' ? r.klass(v.c, v.args) : v); return out; }
      case 'star': { const out = none(); for (const v of r.expr(e.e, env)) { if (v.k === 'of' && v.kind === 'wait') for (const x of v.s) out.add(x); else if (v.k === 'inst' && r.has(v, 'operator*')) for (const f of r.member(v, 'operator*')) for (const x of r.call(f)) out.add(x); else out.add(v); } return out; }
      default: return none();
    }
  },
  /** A member that is not the value's own: behind `->` of a pointer class, in an iterator, half of a pair. */
  path(r, e, env) {
    const out = none();
    for (const v of r.expr(e.o, env)) {
      if (v.k === 'inst') { for (const f of r.member(v, 'operator->')) for (const x of r.call(f)) for (const y of r.member(x, e.n)) out.add(y); }
      else if (v.k === 'of' && v.kind === 'wait') for (const x of v.s) { if (x.k === 'tup') { const i = e.n === 'first' ? 0 : e.n === 'second' ? 1 : -1; for (const y of x.l[i] || []) out.add(y); } else for (const y of r.member(x, e.n)) out.add(y); }
      else if (v.k === 'tup') { const i = e.n === 'first' ? 0 : e.n === 'second' ? 1 : -1; for (const y of v.l[i] || []) out.add(y); }
    }
    return out;
  },
  callback: (r, v) => (v.k === 'of' ? v.s : null),

  literal: (a, t) => { if (t.k !== 't') return true; const prim = /^(int|char|bool|float|double|long|short|unsigned|size_t|u?int\d+_t|wchar_t)$/.test(t.n); if (a.t === 'string_literal') return !prim || (t.n === 'char' && t.p > 0); if (/^(number_literal|char_literal|true|false)$/.test(a.t)) return !(t.p > 0 && !a.zero) && !/string|String/.test(t.n); return true; },
  basic: (t) => /^(int|char|bool|float|double|long|short|unsigned|size_t|u?int\d+_t)$/.test(t.n || ''),

  call(r, e, env) {
    const f = e.f, a = e.a;
    if (f?.k === 'path' && f.s[0] === 'std') {
      const x = a[0] ? r.expr(a[0], env) : none();
      if (/^(move|forward|ref|cref|min|max|exchange|as_const|launder|next|prev|static_pointer_cast|dynamic_pointer_cast)$/.test(f.n)) return new Set(x);
      if (/^(begin|end|find|find_if|find_if_not|min_element|max_element|lower_bound|upper_bound|remove_if)$/.test(f.n)) { const s = none(); for (const v of x) if (v.k === 'of') for (const y of v.kind === 'map' ? [r.tup([none(), v.s])] : v.s) s.add(y); return new Set([r.of('wait', s)]); }
      if (/^(make_pair|make_tuple|tie)$/.test(f.n)) return new Set([r.tup(a.map((y) => r.expr(y, env)))]);
      return null;
    }
    if (f?.k === 'name' && f.targs?.length) { for (const v of r.expr(f, env)) if (v.k === 'fn' && v.f.tps?.length && v.f.ret?.k === 't' && v.f.tps.includes(v.f.ret.n)) { const t = f.targs[v.f.tps.indexOf(v.f.ret.n)]; if (t) return new Set(r.type(t, env)); } return null; }
    if (f?.k !== 'attr') return null;
    const out = none(); let hit = false;
    for (const v of r.expr(f.o, env)) {
      if (v.k === 'inst') { if (!r.has(v, f.n) && /^(get|lock|value|release|load|value_or)$/.test(f.n) && !r.has(v, 'operator->')) { hit = true; out.add(v); } continue; }
      if (v.k !== 'of') continue;
      hit = true;
      if (v.kind === 'wait') { for (const x of v.s) if (x.k === 'inst') for (const g of r.member(x, f.n)) for (const y of r.call(g)) out.add(y); continue; }
      if (!FRONT.test(f.n)) continue;
      const s = v.kind === 'map' && ITER.test(f.n) ? new Set([r.tup([none(), v.s])]) : v.s;
      if (ITER.test(f.n)) out.add(r.of('wait', s)); else for (const x of s) out.add(x);
    }
    return hit ? out : null;
  },
};

const common = (a, b) => { const x = a.split('/'), y = b.split('/'); let i = 0; while (i < x.length && x[i] === y[i]) i++; return i; };
/** Of several with one name in different programs, the ones in the nearest folder. */
const closest = (l, m) => { const n = Math.max(...l.map((i) => common(i.m.path, m.path))); return l.filter((i) => common(i.m.path, m.path) === n); };
