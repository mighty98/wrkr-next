// What the app's own code says about the data it consumes, read from its
// source (or, failing that, its served bundle) with the TypeScript parser.
// No type checker and no project setup: every file is parsed on its own, so
// a source map's sourcesContent, a repository checkout and a minified bundle
// are read the same way.
//
// Three kinds of facts:
//   types:     declared shapes. Interfaces, object type aliases, classes
//              (typed properties and initializers), enums and constant
//              objects used as enums, literal unions.
//   endpoints: API calls whose response type the code states: a client
//              call with a type argument and a URL (`client.get<T>({url:
//              '/projects/{id}'})`, `http.get<T>('/projects/' + id)`).
//   usage:     how code uses each property it reads, by property name: an
//              ordering or arithmetic is a number, an array method or a
//              loop over it a list, a string method text, new Date() a
//              date, JSON.parse() an encoded value, a condition a flag,
//              `=== 'done'` a value the UI branches on, `?.` a value that
//              may be missing. A property passed to a function takes the
//              function parameter's usage and declared type.
// plus branches: every condition on data (if, ?:, &&, ||, switch, v-if,
// v-show, {#if}) with the component it is in: the states to reach.
import ts from 'typescript';
import { descriptorsIn } from '../state/rpc.js';
import { protoContract } from './proto.mjs';

const LIST_METHODS = new Set(['map', 'filter', 'forEach', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap', 'flat', 'join', 'sort', 'toSorted', 'reverse', 'push', 'slice', 'splice', 'concat', 'indexOf', 'at']);
const TEXT_METHODS = new Set(['split', 'toLowerCase', 'toUpperCase', 'toLocaleLowerCase', 'toLocaleUpperCase', 'trim', 'trimStart', 'trimEnd', 'startsWith', 'endsWith', 'replace', 'replaceAll', 'padStart', 'padEnd', 'charAt', 'charCodeAt', 'localeCompare', 'normalize', 'match', 'matchAll', 'substring', 'substr']);
const NUMBER_METHODS = new Set(['toFixed', 'toPrecision']);
const DATE_CALLS = /^(Date\.parse|dayjs|moment|parseISO|parseJSON|toDate|isValid|isBefore|isAfter|isToday|isPast|isFuture|format|formatISO|formatDistance\w*|formatRelative|differenceIn\w+|startOf\w+|endOf\w+|add\w+|sub\w+)$/;
const ORDERING = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken]);
const ARITH = new Set([ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.AsteriskAsteriskToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.PlusEqualsToken]);
const EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head']);

// ---- Types as plain data ----------------------------------------------
// { kind: 'number' | 'string' | 'boolean' | 'date' | 'unknown' | 'null'
//         | 'literal' (value) | 'list' (of) | 'object' (fields: {name: {type, optional}})
//         | 'ref' (name) | 'union' (of) | 'and' (of) }
const T = (kind, extra = {}) => ({ kind, ...extra });

function typeNode(n) {
  if (!n) return T('unknown');
  switch (n.kind) {
    case ts.SyntaxKind.NumberKeyword: case ts.SyntaxKind.BigIntKeyword: return T('number');
    case ts.SyntaxKind.StringKeyword: return T('string');
    case ts.SyntaxKind.BooleanKeyword: return T('boolean');
    case ts.SyntaxKind.NullKeyword: case ts.SyntaxKind.UndefinedKeyword: case ts.SyntaxKind.VoidKeyword: return T('null');
    case ts.SyntaxKind.ParenthesizedType: return typeNode(n.type);
    case ts.SyntaxKind.ArrayType: return T('list', { of: typeNode(n.elementType) });
    case ts.SyntaxKind.TypeOperator: return typeNode(n.type); // readonly T[]
    case ts.SyntaxKind.LiteralType: {
      const l = n.literal;
      if (l.kind === ts.SyntaxKind.NullKeyword) return T('null');
      if (ts.isStringLiteral(l)) return T('literal', { value: l.text });
      if (ts.isNumericLiteral(l)) return T('literal', { value: Number(l.text) });
      if (l.kind === ts.SyntaxKind.TrueKeyword) return T('literal', { value: true });
      if (l.kind === ts.SyntaxKind.FalseKeyword) return T('literal', { value: false });
      if (ts.isPrefixUnaryExpression(l) && ts.isNumericLiteral(l.operand)) return T('literal', { value: -Number(l.operand.text) });
      return T('unknown');
    }
    case ts.SyntaxKind.UnionType: return T('union', { of: n.types.map(typeNode) });
    case ts.SyntaxKind.IntersectionType: return T('and', { of: n.types.map(typeNode) });
    case ts.SyntaxKind.TypeLiteral: return T('object', { fields: membersOf(n.members) });
    case ts.SyntaxKind.TypeReference: {
      const name = n.typeName.getText?.() ?? n.typeName.escapedText;
      const last = String(name).split('.').pop();
      const arg = n.typeArguments?.[0];
      if (['Array', 'ReadonlyArray', 'Set'].includes(last)) return T('list', { of: typeNode(arg) });
      if (last === 'Date' || last === 'DateISO' || last === 'Dayjs') return T('date');
      if (['Partial', 'Readonly', 'Required', 'Ref', 'ComputedRef', 'MaybeRef', 'Promise', 'NonNullable', 'DeepReadonly', 'UnwrapRef'].includes(last) && arg) return typeNode(arg);
      if (['Record', 'Map'].includes(last)) return T('object', { fields: {} });
      return T('ref', { name: last, ...(n.typeArguments?.length && { args: n.typeArguments.map(typeNode) }) });
    }
    case ts.SyntaxKind.IndexedAccessType: {
      // Responses[200]
      const obj = typeNode(n.objectType);
      const idx = n.indexType;
      if (ts.isLiteralTypeNode(idx) && (ts.isNumericLiteral(idx.literal) || ts.isStringLiteral(idx.literal))) return T('member', { of: obj, key: idx.literal.text });
      // Responses[keyof Responses]: any member (a generated client's response type).
      if (ts.isTypeOperatorNode(idx) && idx.operator === ts.SyntaxKind.KeyOfKeyword) return T('member', { of: obj, key: '*' });
      return T('unknown');
    }
    default: return T('unknown');
  }
}
// A URL an expression evaluates to, from the file's constants: a string, a
// template (`${prefix}/households/cookbooks`), a constant's member
// (routes.cookbooks), a function's result with its parameters as {name}
// (routes.cookbooksId: (id) => `${prefix}/households/cookbooks/${id}`), a
// call of one. Null for anything else.
const urlValue = (e, consts, bound = {}, depth = 0) => {
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e))) e = e.expression;
  if (!e || depth > 8) return null;
  const at = (x) => urlValue(x, consts, bound, depth + 1);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isTemplateExpression(e)) return e.head.text + e.templateSpans.map((x) => (at(x.expression) ?? `{${x.expression.getText().split('.').pop()}}`) + x.literal.text).join('');
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) { const a = at(e.left), b = at(e.right); return a === null ? null : a + (b ?? '{param}'); }
  if (ts.isIdentifier(e) && Object.hasOwn(bound, e.text)) return bound[e.text];
  const fn = ts.isArrowFunction(e) || ts.isFunctionExpression(e) ? e : definitionOf(e, consts);
  if (ts.isCallExpression(e)) {
    const f = definitionOf(e.expression, consts);
    if (!f || !(ts.isArrowFunction(f) || ts.isFunctionExpression(f) || ts.isFunctionDeclaration(f))) return null;
    const b = { ...bound };
    f.parameters.forEach((p, i) => { if (ts.isIdentifier(p.name)) b[p.name.text] = (e.arguments[i] && at(e.arguments[i])) ?? `{${e.arguments[i]?.getText().split('.').pop() ?? p.name.text}}`; });
    return urlValue(returnedBy(f), consts, b, depth + 1);
  }
  if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
    const b = { ...bound };
    for (const p of fn.parameters) if (ts.isIdentifier(p.name)) b[p.name.text] = `{${p.name.text}}`;
    return urlValue(returnedBy(fn), consts, b, depth + 1);
  }
  return fn && fn !== e ? at(fn) : null;
};
// What a name or a constant's member is defined as in the file.
const definitionOf = (e, consts) => {
  if (ts.isIdentifier(e)) return consts.get(e.text) ?? null;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
    let o = consts.get(e.expression.text);
    while (o && (ts.isParenthesizedExpression(o) || ts.isAsExpression(o))) o = o.expression;
    const p = o && ts.isObjectLiteralExpression(o) ? o.properties.find((x) => (ts.isPropertyAssignment(x) || ts.isMethodDeclaration(x)) && memberName(x) === e.name.text) : null;
    return p ? (ts.isPropertyAssignment(p) ? p.initializer : p) : null;
  }
  return null;
};
const returnedBy = (f) => (f.body && !ts.isBlock(f.body) ? f.body : f.body?.statements.find(ts.isReturnStatement)?.expression ?? null);
// A URL built on a member of `this` (route(this.baseRoute, {page}),
// this.itemRoute(id), `${this.itemRoute(id)}/duplicate`): the member and
// what follows it.
const memberRef = (e) => {
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e))) e = e.expression;
  if (!e) return null;
  const onThis = (x) => ts.isPropertyAccessExpression(x) && x.expression.kind === ts.SyntaxKind.ThisKeyword;
  if (onThis(e)) return { member: e.name.text, suffix: '' };
  if (ts.isCallExpression(e)) return onThis(e.expression) ? { member: e.expression.name.text, suffix: '' } : e.arguments[0] ? memberRef(e.arguments[0]) : null;
  if (ts.isTemplateExpression(e) && !e.head.text) {
    const r = memberRef(e.templateSpans[0].expression);
    return r && { ...r, suffix: e.templateSpans.map((x, i) => (i ? `{${x.expression.getText().split('.').pop()}}` : '') + x.literal.text).join('') };
  }
  return null;
};
// A type with the type parameters `map` names replaced by their arguments.
const substitute = (t, map) => (Array.isArray(t) ? t.map((x) => substitute(x, map)) : t && typeof t === 'object' ? (t.kind === 'ref' && !t.args && Object.hasOwn(map, t.name) ? map[t.name] : Object.fromEntries(Object.entries(t).map(([k, v]) => [k, substitute(v, map)]))) : t);

// A generic declaration's type parameters, by name (interface Page<T>: ['T']).
const paramsOf = (n) => (n.typeParameters ?? []).map((p) => p.name.text);

function memberName(m) {
  const n = m.name;
  if (!n) return null;
  if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) return n.text;
  if (ts.isStringLiteral(n) || ts.isNumericLiteral(n)) return n.text;
  return null;
}
function membersOf(members) {
  const out = {};
  for (const m of members) {
    if (!(ts.isPropertySignature(m) || ts.isPropertyDeclaration(m))) continue;
    const name = memberName(m);
    if (!name || name.startsWith('#')) continue;
    let type = m.type ? typeNode(m.type) : initializerType(m.initializer);
    // (A property initialized to null with no annotation says only "may be missing".)
    if (m.type && m.initializer && type.kind === 'unknown') type = initializerType(m.initializer);
    out[name] = { type, optional: !!m.questionToken };
  }
  return out;
}
function initializerType(e) {
  if (!e) return T('unknown');
  if (ts.isNumericLiteral(e) || (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand))) return T('number');
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isTemplateExpression(e)) return T('string');
  if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return T('boolean');
  if (ts.isArrayLiteralExpression(e)) return T('list', { of: e.elements[0] ? initializerType(e.elements[0]) : T('unknown') });
  if (ts.isObjectLiteralExpression(e)) return T('object', { fields: {} });
  if (ts.isNewExpression(e) && e.expression.getText() === 'Date') return T('date');
  if (ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e)) return e.type ? typeNode(e.type) : initializerType(e.expression);
  // ENUM.MEMBER: the enum's member type, resolved later.
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) return T('enumMember', { enum: e.expression.text, member: e.name.text });
  return T('unknown');
}
const literalOf = (e) => {
  if (!e) return undefined;
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) return -Number(e.operand.text);
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken && ts.isNumericLiteral(e.operand)) return e.operand.text === '0';
  return undefined;
};

// ---- Vue / Svelte files: script blocks and template expressions --------
function splitComponent(path, text) {
  const scripts = [...text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map((m) => m[2]);
  const template = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/g, '');
  const exprs = [];
  // Vue directives and bindings, Svelte blocks and mustaches.
  for (const m of template.matchAll(/\s(v-if|v-else-if|v-show|v-for|v-model|v-bind:[\w.-]+|:[\w.-]+|v-on:[\w.-]+|@[\w.-]+)\s*=\s*"([^"]*)"/g)) {
    const [, dir, raw] = m;
    const v = raw.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    if (dir === 'v-for') { const f = v.match(/^\s*(?:\(([^)]*)\)|([\w$]+))\s+(?:in|of)\s+([\s\S]+)$/); if (f) exprs.push({ code: `for (const ${f[2] ? f[2] : `[${f[1]}]`} of ${f[3]}) {}`, cond: false }); continue; }
    // (A class binding's values are conditions: a class is on while its value is truthy.)
    exprs.push({ code: `(${v});`, cond: /^v-(else-)?if$|^v-show$|^(:|v-bind:)class$/.test(dir) });
  }
  for (const m of template.matchAll(/\{\{([\s\S]*?)\}\}/g)) exprs.push({ code: `(${m[1]});`, cond: false });
  if (/\.svelte$/.test(path)) {
    for (const m of template.matchAll(/\{[#:](?:else\s+)?if\s+([^}]*)\}/g)) exprs.push({ code: `if (${m[1]}) {}`, cond: true });
    for (const m of template.matchAll(/\{#each\s+([^}]*?)\s+as\s+([^}]*)\}/g)) exprs.push({ code: `for (const ${m[2].replace(/\s*\(.*\)$/, '').replace(/,.*$/, '')} of ${m[1]}) {}`, cond: false });
    for (const m of template.matchAll(/\{(?![#:/@])([^{}]+)\}/g)) exprs.push({ code: `(${m[1]});`, cond: false });
  }
  return { scripts, exprs };
}

// ---- Angular templates (*.component.html): bindings and interpolations ---
// A pipe is a call on its input (`x | date: 'long'` reads x as a date: new
// Date(x); `| async` is its input; any other pipe passes it to a function).
function unpipe(expr) {
  const parts = [];
  let depth = 0, quote = null, start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quote) { if (c === quote && expr[i - 1] !== '\\') quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === '|' && !depth && expr[i + 1] !== '|' && expr[i - 1] !== '|') { parts.push(expr.slice(start, i)); start = i + 1; }
  }
  parts.push(expr.slice(start));
  return parts.slice(1).reduce((acc, p) => {
    const name = p.trim().split(':')[0].trim();
    return name === 'date' ? `new Date(${acc})` : name === 'async' ? acc : `${name}(${acc})`;
  }, parts[0]);
}
function splitAngular(text) {
  const exprs = [];
  const unescape = (v) => v.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  for (const m of text.matchAll(/\s(\*ngIf|\*ngFor|\[[\w.@-]+\]|\([\w.-]+\)|\[\([\w.-]+\)\])\s*=\s*"([^"]*)"/g)) {
    const [, dir, raw] = m;
    const v = unescape(raw);
    if (dir === '*ngFor') { const f = v.match(/^\s*let\s+([\w$]+)\s+of\s+([^;]+)/); if (f) exprs.push({ code: `for (const ${f[1]} of ${unpipe(f[2])}) {}`, cond: false }); continue; }
    if (dir === '*ngIf') { exprs.push({ code: `if (${unpipe(v.split(/;\s*(?:else|then)\b/)[0].replace(/\s+as\s+[\w$]+\s*$/, ''))}) {}`, cond: true }); continue; }
    // ((event)="statement": the app's own code, run as written.)
    exprs.push({ code: dir.startsWith('(') ? `${v};` : `(${unpipe(v)});`, cond: /^\[(class|ngClass)[.\]]|^\[hidden\]|^\[disabled\]/.test(dir) });
  }
  for (const m of text.matchAll(/\{\{([\s\S]*?)\}\}/g)) exprs.push({ code: `(${unpipe(unescape(m[1]))});`, cond: false });
  return exprs;
}

// ---- The walk -----------------------------------------------------------
export class Extractor {
  constructor() {
    this.types = new Map(); // name -> [{ file, type }]
    this.enums = new Map(); // name -> { member: literal }
    this.endpoints = []; // { method, path, response: type, file }
    this.usage = new Map(); // prop -> { kinds: {k: n}, literals: Set, optional: n, sites: n }
    this.calls = []; // { callee, arg, prop } property passed to a named function
    this.constants = []; // { callee, arg, value } a literal or ENUM.MEMBER passed to a named function
    this.params = new Map(); // function name -> [{ name, type, kinds: Set, members: prop | null }]
    this.stores = new Map(); // stored key -> [{ type, default, file }]
    this.branches = []; // { file, component, prop, kind, values }
    this.protos = new Set(); // embedded protobuf file descriptors (base64)
    this.writes = []; // { fn, tagged | returned, callees, ids } a template substitution or a return: the functions it calls, the names it refers to
    this.locals = []; // { fn, name, callees, ids } a local's initializer
    this.templateReads = []; // { prop, fn, tagged } a property written into a template
    // name -> { file, params, ext: { name, args }, members: { member: url }, aliases: { method: member },
    //   ctorMembers: { member: param index }, superArgs: [url | null], calls: [{ method, response, member, suffix }] }
    this.classes = new Map();
    this.files = 0;
    this.failed = [];
  }

  addFile(path, text) {
    this.files++;
    try {
      // (Protobuf schemas the code embeds: proto.mjs.)
      if (/\.(m?[jt]sx?|cjs)$/.test(path)) for (const b of descriptorsIn(text)) this.protos.add(b);
      if (/\.(vue|svelte)$/.test(path)) {
        const { scripts, exprs } = splitComponent(path, text);
        const component = path.split('/').pop().replace(/\.\w+$/, '');
        for (const s of scripts) this.#parse(path, s, component);
        for (const e of exprs) this.#parse(path, e.code, component, { template: true, cond: e.cond });
        return;
      }
      if (/\.component\.html$/.test(path)) {
        const component = path.split('/').pop().replace(/\.component\.html$/, '');
        for (const e of splitAngular(text)) this.#parse(path, e.code, component, { template: true, cond: e.cond });
        return;
      }
      if (!/\.(m?[jt]sx?|cjs)$/.test(path)) return;
      this.#parse(path, text, null);
    } catch (e) { this.failed.push(`${path}: ${e.message}`); }
  }

  #parse(path, text, component, { template = false, cond = false } = {}) {
    const kind = /\.tsx$|\.jsx$/.test(path) ? ts.ScriptKind.TSX : /\.js$|\.mjs$|\.cjs$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, template ? ts.ScriptKind.TS : kind);
    const self = this;
    // (The file's top-level constants and functions: what its URLs are built from.)
    const consts = new Map();
    for (const st of sf.statements) {
      if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) consts.set(d.name.text, d.initializer);
      if (ts.isFunctionDeclaration(st) && st.name) consts.set(st.name.text, st);
    }
    const scopeName = (n) => {
      for (let p = n; p; p = p.parent) {
        if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p)) && p.name) return p.name.text;
        if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name)) return p.parent.name.text;
      }
      return component ?? path.split('/').pop().replace(/\.\w+$/, '');
    };
    const visit = (n) => {
      // Declarations.
      if (ts.isInterfaceDeclaration(n)) {
        const fields = membersOf(n.members);
        const ext = (n.heritageClauses ?? []).flatMap((h) => h.types.map((t) => T('ref', { name: t.expression.getText().split('.').pop() })));
        self.#addType(n.name.text, path, ext.length ? T('and', { of: [T('object', { fields }), ...ext] }) : T('object', { fields }), paramsOf(n));
      } else if (ts.isTypeAliasDeclaration(n)) {
        self.#addType(n.name.text, path, typeNode(n.type), paramsOf(n));
      } else if (ts.isClassDeclaration(n) && n.name) {
        const fields = membersOf(n.members);
        // (A class's interface: what it implements and extends, as declared.)
        const ext = (n.heritageClauses ?? []).flatMap((h) => h.types.map((t) => T('ref', { name: t.expression.getText().split('.').pop() })));
        if (Object.keys(fields).length) self.#addType(n.name.text, path, ext.length ? T('and', { of: [T('object', { fields }), ...ext] }) : T('object', { fields }));
        self.#classRoutes(n, path, consts);
      } else if (ts.isEnumDeclaration(n)) {
        let next = 0;
        const members = {};
        for (const m of n.members) {
          const v = literalOf(m.initializer);
          members[memberName(m)] = v !== undefined ? v : next;
          if (typeof members[memberName(m)] === 'number') next = members[memberName(m)] + 1;
        }
        self.enums.set(n.name.text, members);
      } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        // A constant object of 2-16 distinct literals is an enum (as const or not).
        let init = n.initializer;
        if (ts.isCallExpression(init) && init.expression.getText() === 'Object.freeze') init = init.arguments[0];
        while (init && (ts.isAsExpression(init) || ts.isParenthesizedExpression(init) || ts.isSatisfiesExpression(init))) init = init.expression;
        if (init && ts.isObjectLiteralExpression(init)) {
          const members = {};
          for (const p of init.properties) if (ts.isPropertyAssignment(p)) { const v = literalOf(p.initializer); if (v !== undefined && typeof v !== 'boolean') members[memberName(p)] = v; }
          const vs = Object.values(members);
          if (vs.length >= 2 && vs.length <= 16 && vs.length === init.properties.length && new Set(vs).size === vs.length) self.enums.set(n.name.text, members);
        }
        // A named function's parameters: their declared types and usage.
        if (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) self.#addParams(n.name.text, n.initializer);
      }
      if (ts.isFunctionDeclaration(n) && n.name) self.#addParams(n.name.text, n);
      if (ts.isCallExpression(n)) {
        self.#endpoint(n, path, consts);
        const callee = calleeName(n);
        if (callee) n.arguments.forEach((a, arg) => { const value = constantOf(a); if (value !== undefined) self.constants.push({ callee, arg, value }); });
        self.#stored(n, callee, path, consts);
      }
      // What a template substitution writes, what a function returns and what
      // a local holds: the functions whose results they are.
      if (ts.isTemplateSpan(n)) self.writes.push({ fn: scopeName(n), tagged: isGqlTag(n.parent.parent), ...calleesIn(n.expression) });
      if (ts.isReturnStatement(n) && n.expression) self.writes.push({ fn: scopeName(n), returned: true, ...calleesIn(n.expression) });
      if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) self.writes.push({ fn: scopeName(n.body), returned: true, ...calleesIn(n.body) });
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && !ts.isFunctionLike(n.initializer)) self.locals.push({ fn: scopeName(n), name: n.name.text, ...calleesIn(n.initializer) });
      // Property reads.
      if (ts.isPropertyAccessExpression(n) || (ts.isElementAccessExpression(n) && ts.isStringLiteral(n.argumentExpression))) {
        const prop = ts.isPropertyAccessExpression(n) ? n.name.text : n.argumentExpression.text;
        if (!ts.isCallExpression(n.parent) || n.parent.expression !== n) self.#use(prop, n, scopeName, path, cond);
      }
      // Destructured reads: const { a, b } = x
      if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && !n.dotDotDotToken) {
        const prop = n.propertyName ? memberName(n) ?? n.propertyName.getText() : ts.isIdentifier(n.name) ? n.name.text : null;
        const local = ts.isIdentifier(n.name) ? n.name.text : null;
        if (prop && local) {
          const scope = enclosingBlock(n);
          if (n.initializer) self.#note(prop, 'optional');
          for (const id of identifiersIn(scope, local)) if (id !== n.name) self.#use(prop, id, scopeName, path, false);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  #addType(name, file, type, params = null) {
    if (!this.types.has(name)) this.types.set(name, []);
    this.types.get(name).push({ file, type, ...(params?.length && { params }) });
  }

  #addParams(name, fn) {
    const params = fn.parameters.map((p) => {
      const pname = ts.isIdentifier(p.name) ? p.name.text : null;
      const kinds = new Set();
      let members = null;
      if (pname && fn.body) for (const id of identifiersIn(fn.body, pname)) {
        for (const k of kindsAt(id)) kinds.add(k);
        // (x.list.includes(param): what callers pass are the list's members.)
        members ??= includesOf(id);
      }
      return { name: pname, type: p.type ? typeNode(p.type) : T('unknown'), kinds: [...kinds], members };
    });
    if (!this.params.has(name)) this.params.set(name, params);
  }

  #endpoint(call, file, consts) {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee)) return;
    const method = callee.name.text.toLowerCase();
    if (!HTTP_METHODS.has(method) && method !== 'request') return;
    const t = call.typeArguments?.[0];
    if (!t) return;
    let url = null, m = HTTP_METHODS.has(method) ? method : null;
    const urlOf = (e) => {
      if (!e) return null;
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
      if (ts.isTemplateExpression(e)) return e.head.text + e.templateSpans.map((s) => `{${s.expression.getText().split('.').pop()}}${s.literal.text}`).join('');
      if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) { const a = urlOf(e.left); return a === null ? null : a + (urlOf(e.right) ?? '{param}'); }
      return null;
    };
    for (const a of call.arguments) {
      if (ts.isObjectLiteralExpression(a)) {
        for (const p of a.properties) {
          if (!ts.isPropertyAssignment(p)) continue;
          if (memberName(p) === 'url') url ??= urlOf(p.initializer);
          if (memberName(p) === 'method') m ??= literalOf(p.initializer)?.toLowerCase?.();
        }
      } else url ??= urlOf(a);
    }
    if (url && url.startsWith('/') && m) this.endpoints.push({ method: m.toUpperCase(), path: url, response: typeNode(t), file });
    // (A call on a URL of the class's own (a CRUD base class's getAll:
    // this.requests.get<Page<T>>(route(this.baseRoute))): an endpoint of each
    // class that sets the member, finish().)
    else if (!url?.startsWith('/') && m && call.arguments[0]) {
      const ref = memberRef(call.arguments[0]);
      let c = call.parent;
      while (c && !ts.isClassDeclaration(c)) c = c.parent;
      if (ref && c?.name) this.#class(c.name.text, file).calls.push({ method: m.toUpperCase(), response: typeNode(t), ...ref });
    }
  }

  #class(name, file) {
    if (!this.classes.has(name)) this.classes.set(name, { file, params: [], ext: null, members: {}, aliases: {}, ctorMembers: {}, superArgs: null, calls: [] });
    return this.classes.get(name);
  }

  // A class's URLs: members it sets (baseRoute = routes.cookbooks, itemRoute
  // = routes.cookbooksId), constructor parameters it keeps as members
  // (this.baseRoute = baseRoute), what it passes its base's constructor
  // (super(requests, routes.x(slug), ...)), methods that return a member's
  // URL (itemRoute(id) { return this.itemRouteFn(id); }), and the class it
  // extends with its type arguments.
  #classRoutes(n, file, consts) {
    const c = this.#class(n.name.text, file);
    c.file = file;
    c.params = paramsOf(n);
    const ext = (n.heritageClauses ?? []).find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
    if (ext) c.ext = { name: ext.expression.getText().split('.').pop(), args: (ext.typeArguments ?? []).map(typeNode) };
    for (const m of n.members) {
      if (ts.isPropertyDeclaration(m) && m.initializer && memberName(m)) {
        const u = urlValue(m.initializer, consts);
        if (u !== null) c.members[memberName(m)] = u;
      } else if (ts.isMethodDeclaration(m) && memberName(m) && m.body) {
        const r = returnedBy(m);
        const ref = r && memberRef(r);
        if (ref && ref.member !== memberName(m)) c.aliases[memberName(m)] = ref.member;
      } else if (ts.isConstructorDeclaration(m) && m.body) {
        const names = m.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : null));
        const bound = Object.fromEntries(names.filter(Boolean).map((x) => [x, `{${x}}`]));
        for (const st of m.body.statements) {
          const e = ts.isExpressionStatement(st) ? st.expression : null;
          if (e && ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(e.left) && e.left.expression.kind === ts.SyntaxKind.ThisKeyword && ts.isIdentifier(e.right) && names.includes(e.right.text)) c.ctorMembers[e.left.name.text] = names.indexOf(e.right.text);
          if (e && ts.isCallExpression(e) && e.expression.kind === ts.SyntaxKind.SuperKeyword) c.superArgs = e.arguments.map((a) => urlValue(a, consts, bound));
        }
      }
    }
  }

  // A value read from a key-value store by a literal key: useStore<T>('key',
  // default), usePreference('key', default), useLocalStorage('key', default).
  // Its declared type, else its default's.
  // An atom kept in storage under its key is one too, by its options:
  // jotai's atomWithStorage('key', default), an atom factory's
  // ({ key, defaultValue, useLocalStorage: true }) (Twenty's createAtomState:
  // signed in is isCookieAuthActiveState, read from localStorage), Recoil's
  // atom({ key, default, effects: [localStorageEffect('key')] }).
  #stored(call, callee, file, consts) {
    const options = call.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0]) ? atomOptions(call.arguments[0]) : null;
    const key = options ? options.key : call.arguments[0];
    if (!callee || !(options || STORE_CALL.test(callee) || ATOM_STORAGE_CALL.test(callee)) || !key) return;
    // (A key named by a constant of the file: key: IS_COOKIE_AUTH_ACTIVE_LOCAL_STORAGE_KEY.)
    const named = ts.isIdentifier(key) ? consts.get(key.text) : key;
    if (!named || !(ts.isStringLiteral(named) || ts.isNoSubstitutionTemplateLiteral(named))) return;
    const t = call.typeArguments?.[0] ? typeNode(call.typeArguments[0]) : null;
    // (A default that is one of several literals: cond ? 'dark' : 'light'.)
    const fallbackAt = options ? options.default : call.arguments[1];
    const defaults = fallbackAt ? literalsIn(fallbackAt) : [];
    const fallback = defaults.length === 1 ? defaults[0] : undefined;
    if (!t && !defaults.length) return;
    if (!this.stores.has(named.text)) this.stores.set(named.text, []);
    const session = options ? options.session : /Session/.test(callee);
    this.stores.get(named.text).push({ type: t, default: fallback ?? null, ...(defaults.length > 1 && { defaults }), ...(session && { session: true }), file });
  }

  #note(prop, kind, literal) {
    if (!this.usage.has(prop)) this.usage.set(prop, { kinds: {}, literals: [], members: [], declared: [], optional: 0, sites: 0 });
    const u = this.usage.get(prop);
    if (kind === 'optional') { u.optional++; return; }
    if (kind === 'declared') { if (!u.declared.includes(literal)) u.declared.push(literal); return; }
    if (kind === 'member') { if (!u.members.some((x) => JSON.stringify(x) === JSON.stringify(literal))) u.members.push(literal); return; }
    if (kind === 'site') { u.sites++; return; }
    if (kind) u.kinds[kind] = (u.kinds[kind] ?? 0) + 1;
    if (literal !== undefined && !u.literals.some((x) => Object.is(x, literal))) u.literals.push(literal);
  }

  // One read of `prop` at node n (or an alias of it).
  #use(prop, n, scopeName, path, inTemplateCond) {
    this.#note(prop, 'site');
    if (n.questionDotToken || (ts.isPropertyAccessExpression(n.parent) && n.parent.questionDotToken && n.parent.expression === n)) this.#note(prop, 'optional');
    const kinds = kindsAt(n);
    for (const k of kinds) if (k !== 'flag') this.#note(prop, k);
    const lits = literalsAt(n);
    for (const l of lits) this.#note(prop, null, l);
    const span = spanAt(n);
    if (span) this.templateReads.push({ prop, fn: scopeName(n), tagged: span.tagged });
    // Cast to a named type (x.p as T, wrap(x.p) as T, const v: T = x.p): what it holds.
    const declared = castAt(n);
    if (declared) this.#note(prop, 'declared', declared);
    // x.list.includes('a'): 'a' is a member the list may hold.
    const member = memberTestedAt(n);
    if (member !== undefined) this.#note(prop, 'member', member);
    if (lits.length || member !== undefined || kinds.includes('flag') || inTemplateCond) {
      this.#note(prop, 'flag');
      this.branches.push({ file: path, component: scopeName(n), prop, kind: lits.length ? 'equals' : member !== undefined ? 'holds' : 'flag', ...(lits.length && { values: lits }), ...(member !== undefined && { values: [member] }) });
    }
    // Passed to a named function: the parameter's usage counts for it.
    const p = n.parent;
    if (ts.isCallExpression(p) && p.arguments.includes(n)) {
      const name = ts.isIdentifier(p.expression) ? p.expression.text : ts.isPropertyAccessExpression(p.expression) ? p.expression.name.text : null;
      if (name) this.calls.push({ callee: name, arg: p.arguments.indexOf(n), prop });
    }
    // Assigned to a local: the local's uses in the same block are uses of it.
    if (ts.isVariableDeclaration(p) && p.initializer === n && ts.isIdentifier(p.name)) {
      const scope = enclosingBlock(p);
      for (const id of identifiersIn(scope, p.name.text)) if (id !== p.name) {
        for (const k of kindsAt(id)) if (k !== 'flag') this.#note(prop, k);
        for (const l of literalsAt(id)) this.#note(prop, null, l);
        const at = spanAt(id);
        if (at) this.templateReads.push({ prop, fn: scopeName(id), tagged: at.tagged });
      }
    }
  }

  // Function parameters' usage, given to the properties passed to them.
  finish() {
    // Endpoints of classes that call on URLs of their own: each class's calls
    // and its bases', the bases' type parameters replaced by what it passes
    // them (BaseCRUDAPI<Create, ReadCookBook> extends BaseCRUDAPIReadOnly<Read>:
    // getAll's PaginationData<Read> is PaginationData<ReadCookBook>), at the
    // URLs the class sets.
    const seenEndpoint = new Set(this.endpoints.map((e) => `${e.method} ${e.path}`));
    for (const [, c] of this.classes) {
      const members = { ...c.members }, aliases = { ...c.aliases }, calls = [];
      let cur = c, map = {}, superArgs = c.superArgs;
      for (const seen = new Set(); cur && !seen.has(cur); ) {
        seen.add(cur);
        for (const call of cur.calls) calls.push({ ...call, response: substitute(call.response, map) });
        const base = cur.ext && this.classes.get(cur.ext.name);
        if (!base) break;
        for (const [member, i] of Object.entries(base.ctorMembers)) if (!(member in members) && typeof superArgs?.[i] === 'string') members[member] = superArgs[i];
        for (const [k, v] of Object.entries(base.members)) if (!(k in members)) members[k] = v;
        for (const [k, v] of Object.entries(base.aliases)) if (!(k in aliases)) aliases[k] = v;
        map = Object.fromEntries(base.params.map((p, i) => [p, cur.ext.args[i] ? substitute(cur.ext.args[i], map) : { kind: 'unknown' }]));
        superArgs = base.superArgs;
        cur = base;
      }
      for (const call of calls) {
        let m = call.member;
        for (let i = 0; i < 4 && !(m in members) && aliases[m]; i++) m = aliases[m];
        const url = members[m];
        if (typeof url !== 'string' || !url.startsWith('/')) continue;
        const path = url + call.suffix;
        if (seenEndpoint.has(`${call.method} ${path}`)) continue;
        seenEndpoint.add(`${call.method} ${path}`);
        this.endpoints.push({ method: call.method, path, response: call.response, file: c.file });
      }
    }

    // A GraphQL document the code writes: gql`...` and what the functions it
    // calls in its substitutions write and return (gql`{ ${mapObject(item)} }`,
    // mapObject: `{ ${fields.map((f) => mapField(f)).join()} }`, mapField:
    // `${field.name} { id }`), a local's too (`${mappedFields}`). A property
    // written into one is a name (namePlural in `query FindMany${...}`).
    const locals = new Map();
    for (const l of this.locals) { const k = `${l.fn} ${l.name}`; if (!locals.has(k)) locals.set(k, []); locals.get(k).push(l); }
    const calledBy = (w, seen = new Set()) => [...w.callees, ...w.ids.flatMap((id) => {
      const k = `${w.fn} ${id}`;
      if (seen.has(k)) return [];
      seen.add(k);
      return (locals.get(k) ?? []).flatMap((l) => calledBy(l, seen));
    })];
    const writesGql = new Set();
    for (let grew = true; grew;) {
      grew = false;
      for (const w of this.writes) if (w.tagged || writesGql.has(w.fn)) for (const c of calledBy(w)) if (!writesGql.has(c)) { writesGql.add(c); grew = true; }
    }
    for (const r of this.templateReads) if (r.tagged || writesGql.has(r.fn)) this.#note(r.prop, 'name');
    this.writes = [];
    this.locals = [];
    this.templateReads = [];
    for (const c of this.calls) {
      const p = this.params.get(c.callee)?.[c.arg];
      if (!p) continue;
      for (const k of p.kinds) if (k !== 'flag') this.#note(c.prop, k);
      const t = p.type.kind === 'union' ? p.type.of.filter((x) => x.kind !== 'null') : [p.type];
      if (t.length >= 1 && t.every((x) => x.kind === 'date' || x.kind === 'string') && t.some((x) => x.kind === 'date')) this.#note(c.prop, 'date');
      else if (t.length === 1 && ['number', 'date'].includes(t[0].kind)) this.#note(c.prop, t[0].kind);
    }
    this.calls = [];
    // Constants passed where a function tests a list for them: the list's members.
    for (const c of this.constants) {
      const p = this.params.get(c.callee)?.[c.arg];
      if (p?.members) this.#note(p.members, 'member', c.value);
    }
    this.constants = [];
    // Protobuf messages, enums and service methods, as declared types and endpoints.
    if (this.protos.size) {
      const p = protoContract([...this.protos]);
      for (const [k, v] of p.types) if (!this.types.has(k)) this.types.set(k, v);
      for (const [k, v] of p.enums) if (!this.enums.has(k)) this.enums.set(k, v);
      this.endpoints.push(...p.endpoints);
    }
    return this;
  }

  toJSON() {
    return {
      files: this.files,
      types: Object.fromEntries([...this.types].map(([k, v]) => [k, v])),
      enums: Object.fromEntries(this.enums),
      endpoints: this.endpoints,
      ...(this.protos.size && { protos: [...this.protos] }),
      usage: Object.fromEntries(this.usage),
      stores: Object.fromEntries(this.stores),
      branches: this.branches,
      failed: this.failed,
    };
  }
}

function enclosingBlock(n) {
  for (let p = n.parent; p; p = p.parent) if (ts.isBlock(p) || ts.isSourceFile(p) || ts.isArrowFunction(p) || ts.isFunctionLike(p)) return p;
  return n.getSourceFile();
}
function identifiersIn(scope, name) {
  const out = [];
  const walk = (n) => {
    if (ts.isIdentifier(n) && n.text === name) {
      // (Not a property name: x.name, { name: ... }.)
      const p = n.parent;
      if (!(ts.isPropertyAccessExpression(p) && p.name === n) && !(ts.isPropertyAssignment(p) && p.name === n)) out.push(n);
    }
    ts.forEachChild(n, walk);
  };
  walk(scope);
  return out;
}

// The kinds of value code takes the expression at n for.
function kindsAt(n) {
  const out = [];
  let e = n;
  // (Through a default, brackets and non-null assertions: (x.total ?? 1), x.total!.)
  for (;;) {
    const p = e.parent;
    if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p)) { e = p; continue; }
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && p.left === e) { e = p; continue; }
    break;
  }
  const p = e.parent;
  if (!p) return out;
  // typeof x.p === 'number'
  if (ts.isTypeOfExpression(p) && ts.isBinaryExpression(p.parent) && EQUALITY.has(p.parent.operatorToken.kind)) {
    const v = literalOf(p.parent.left === p ? p.parent.right : p.parent.left);
    const kind = { number: 'number', string: 'text', boolean: 'boolean', object: 'object' }[v];
    if (kind) out.push(kind);
    return out;
  }
  if (ts.isPropertyAccessExpression(p) && p.expression === e) {
    const name = p.name.text;
    const call = ts.isCallExpression(p.parent) && p.parent.expression === p;
    if (call && LIST_METHODS.has(name)) out.push('list');
    else if (call && TEXT_METHODS.has(name)) out.push('text');
    else if (call && NUMBER_METHODS.has(name)) out.push('number');
    else if (call && (name === 'getTime' || name === 'toISOString' || name === 'getFullYear' || name === 'toLocaleDateString')) out.push('date');
    return out;
  }
  if (ts.isBinaryExpression(p)) {
    const op = p.operatorToken.kind;
    const other = p.left === e ? p.right : p.left;
    if (ORDERING.has(op) || ARITH.has(op)) {
      // (a date compared with a date: both sides Date objects.)
      if (ORDERING.has(op) && /new Date|Date\.now|getTime/.test(other.getText())) out.push('date');
      else out.push('number');
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) if (p.left === e) out.push('flag');
  }
  if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) out.push('flag');
  if (ts.isPrefixUnaryExpression(p) && (p.operator === ts.SyntaxKind.MinusToken || p.operator === ts.SyntaxKind.PlusToken)) out.push('number');
  if ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isConditionalExpression(p)) && p.expression === e) out.push('flag');
  if (ts.isConditionalExpression(p) && p.condition === e) out.push('flag');
  if (ts.isSpreadElement(p) && ts.isArrayLiteralExpression(p.parent)) out.push('list');
  if (ts.isForOfStatement(p) && p.expression === e) out.push('list');
  if ((ts.isNewExpression(p) || ts.isCallExpression(p)) && p.arguments?.[0] === e) {
    const callee = p.expression.getText();
    if (ts.isNewExpression(p) && callee === 'Date') out.push('date');
    else if (DATE_CALLS.test(callee.split('.').pop()) || callee === 'Date.parse') out.push('date');
    else if (callee === 'JSON.parse') out.push('encoded');
    else if (callee === 'Math.round' || callee === 'Math.floor' || callee === 'Math.ceil' || callee === 'Math.abs') out.push('number');
  }
  return out;
}

// The named type the read at n is cast or annotated to, directly or once
// wrapped in a call (record(x.p) as Task).
function castAt(n) {
  let e = n;
  const up = () => { while (ts.isParenthesizedExpression(e.parent) || ts.isNonNullExpression(e.parent)) e = e.parent; };
  up();
  if (ts.isCallExpression(e.parent) && e.parent.arguments.includes(e)) { e = e.parent; up(); }
  const p = e.parent;
  const t = ts.isAsExpression(p) && p.expression === e ? p.type : ts.isVariableDeclaration(p) && p.initializer === e ? p.type : null;
  return t && ts.isTypeReferenceNode(t) && !t.typeArguments ? t.typeName.getText().split('.').pop() : null;
}
// The literals an expression can evaluate to through ?:, ??, || and brackets.
function literalsIn(e) {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) e = e.expression;
  const v = literalOf(e);
  if (v !== undefined) return [v];
  if (ts.isConditionalExpression(e)) return [...literalsIn(e.whenTrue), ...literalsIn(e.whenFalse)];
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) return literalsIn(e.right);
  return [];
}
// Functions that read a stored value by key (hooks and helpers over
// localStorage and similar), by name.
// Atoms persisted under a key passed first: jotai's atomWithStorage.
const ATOM_STORAGE_CALL = /^atomWith(Local|Session)?Storage$/;
// An atom's options that keep it in storage: a flag (useLocalStorage: true,
// persist: true), or an effect whose name says so (localStorageEffect(key),
// persistAtom), whose literal argument, if any, is the key it is stored under.
// Its key and default, or null for an atom kept in memory.
const PERSIST_NAME = /(local|session)_?storage|persist/i;
function atomOptions(o) {
  const prop = (name) => o.properties.find((p) => ts.isPropertyAssignment(p) && memberName(p) === name)?.initializer;
  const key = prop('key');
  if (!key) return null;
  const flag = o.properties.some((p) => ts.isPropertyAssignment(p) && PERSIST_NAME.test(memberName(p) ?? '') && p.initializer.kind === ts.SyntaxKind.TrueKeyword);
  const effects = prop('effects') ?? prop('effects_UNSTABLE');
  const effect = effects && ts.isArrayLiteralExpression(effects) ? effects.elements.find((e) => (ts.isCallExpression(e) ? PERSIST_NAME.test(calleeName(e) ?? '') : ts.isIdentifier(e) && PERSIST_NAME.test(e.text))) : null;
  if (!flag && !effect) return null;
  const stored = effect && ts.isCallExpression(effect) ? effect.arguments[0] : null;
  // (Kept in sessionStorage when the flag or effect says so: useSessionStorage, sessionStorageEffect.)
  const session = o.properties.some((p) => ts.isPropertyAssignment(p) && /session/i.test(memberName(p) ?? '') && PERSIST_NAME.test(memberName(p) ?? '') && p.initializer.kind === ts.SyntaxKind.TrueKeyword) || (!!effect && /session/i.test(ts.isCallExpression(effect) ? calleeName(effect) ?? '' : effect.text));
  return { key: stored && (ts.isStringLiteral(stored) || ts.isNoSubstitutionTemplateLiteral(stored)) ? stored : key, default: prop('defaultValue') ?? prop('default'), session };
}
const STORE_CALL = /^(use)?(Local|Session)?(Store|Storage|Preference|PersistedState|Persisted|Setting)s?(Item|Value|State)?$|^(get|read|load)(Stored|Persisted|Preference|Setting)\w*$/;
const calleeName = (call) => (ts.isIdentifier(call.expression) ? call.expression.text : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : null);
// A GraphQL document the code writes: gql`...`, graphql`...`.
const isGqlTag = (t) => !!t && ts.isTaggedTemplateExpression(t) && /^(gql|graphql)$/.test(t.tag.getText());
// The template substitution the read at e is written into, directly or
// through one call (`${capitalize(x.namePlural)}`): whether its template is
// a GraphQL document. Null when it is not written into a template.
function spanAt(e) {
  while (ts.isParenthesizedExpression(e.parent) || ts.isNonNullExpression(e.parent) || ts.isAsExpression(e.parent)) e = e.parent;
  const p = e.parent;
  const span = ts.isTemplateSpan(p) ? p : ts.isCallExpression(p) && p.arguments.length === 1 && p.arguments[0] === e && ts.isTemplateSpan(p.parent) ? p.parent : null;
  return span ? { tagged: isGqlTag(span.parent.parent) } : null;
}
// The functions an expression calls, its callbacks' calls too
// (`${fields.map((f) => mapField(f))}`), and the names it refers to (a local
// holding such a result: `${mappedFields}`).
function calleesIn(e) {
  const callees = [], ids = [];
  const walk = (n) => {
    if (ts.isCallExpression(n)) { const c = calleeName(n); if (c) callees.push(c); }
    if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) ids.push(n.text);
    ts.forEachChild(n, walk);
  };
  walk(e);
  return { callees, ids };
}
// A literal, or ENUM.MEMBER (resolved by name later).
function constantOf(e) {
  const v = literalOf(e);
  if (v !== undefined) return v;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && ts.isIdentifier(e.name)) return { enum: e.expression.text, member: e.name.text };
  return undefined;
}
// x.p.includes(<constant>) at the read x.p: the constant.
function memberTestedAt(n) {
  let e = n;
  while (ts.isParenthesizedExpression(e.parent) || ts.isNonNullExpression(e.parent)) e = e.parent;
  const p = e.parent;
  if (!p || !ts.isPropertyAccessExpression(p) || p.expression !== e || p.name.text !== 'includes') return undefined;
  const call = p.parent;
  return ts.isCallExpression(call) && call.expression === p && call.arguments.length ? constantOf(call.arguments[0]) : undefined;
}
// x.p.includes(id) for the identifier id: the property p.
function includesOf(id) {
  const call = id.parent;
  if (!ts.isCallExpression(call) || call.arguments[0] !== id || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'includes') return null;
  let list = call.expression.expression;
  while (ts.isParenthesizedExpression(list) || ts.isNonNullExpression(list)) list = list.expression;
  return ts.isPropertyAccessExpression(list) ? list.name.text : null;
}

// Literals the expression at n is compared with (===, !==, switch case,
// includes([...]) of a literal list).
function literalsAt(n) {
  let e = n;
  while (ts.isParenthesizedExpression(e.parent) || ts.isNonNullExpression(e.parent)) e = e.parent;
  const p = e.parent;
  const out = [];
  if (p && ts.isBinaryExpression(p) && EQUALITY.has(p.operatorToken.kind)) {
    const v = literalOf(p.left === e ? p.right : p.left);
    if (v !== undefined) out.push(v);
    // (ENUM.MEMBER on the other side: resolved by name later.)
    const o = p.left === e ? p.right : p.left;
    if (v === undefined && ts.isPropertyAccessExpression(o) && ts.isIdentifier(o.expression)) out.push({ enum: o.expression.text, member: o.name.text });
  }
  // x.p >= C: the threshold that makes it true (C; C + 1 for >; mirrored
  // when the constant is on the left), a branch the code takes on a number.
  if (p && ts.isBinaryExpression(p) && ORDERING.has(p.operatorToken.kind)) {
    const left = p.left === e;
    const o = left ? p.right : p.left;
    const op = p.operatorToken.kind;
    // (As if x.p were on the left: C < x.p is x.p > C.)
    const flip = { [ts.SyntaxKind.LessThanToken]: ts.SyntaxKind.GreaterThanToken, [ts.SyntaxKind.GreaterThanToken]: ts.SyntaxKind.LessThanToken, [ts.SyntaxKind.LessThanEqualsToken]: ts.SyntaxKind.GreaterThanEqualsToken, [ts.SyntaxKind.GreaterThanEqualsToken]: ts.SyntaxKind.LessThanEqualsToken };
    const k = left ? op : flip[op];
    const v = literalOf(o);
    if (typeof v === 'number') out.push(k === ts.SyntaxKind.GreaterThanToken ? v + 1 : k === ts.SyntaxKind.LessThanToken ? v - 1 : v);
    else if (v === undefined && ts.isPropertyAccessExpression(o) && ts.isIdentifier(o.expression) && (k === ts.SyntaxKind.GreaterThanEqualsToken || k === ts.SyntaxKind.LessThanEqualsToken)) out.push({ enum: o.expression.text, member: o.name.text });
  }
  if (p && ts.isSwitchStatement(p) && p.expression === e) for (const c of p.caseBlock.clauses) if (ts.isCaseClause(c)) { const v = literalOf(c.expression); if (v !== undefined) out.push(v); else if (ts.isPropertyAccessExpression(c.expression) && ts.isIdentifier(c.expression.expression)) out.push({ enum: c.expression.expression.text, member: c.expression.name.text }); }
  // ['a', 'b'].includes(x.p)
  if (p && ts.isCallExpression(p) && p.arguments[0] === e && ts.isPropertyAccessExpression(p.expression) && p.expression.name.text === 'includes' && ts.isArrayLiteralExpression(p.expression.expression)) {
    for (const el of p.expression.expression.elements) { const v = literalOf(el); if (v !== undefined) out.push(v); }
  }
  // An element access with a literal-keyed object: COLORS[x.p] is not a literal comparison; skip.
  return out.filter((v) => v === null || typeof v !== 'object' || v.enum);
}
