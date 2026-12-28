// Makes standard.mjs: what the things of JavaScript and of the browser can do and what each gives, read from the files of the
// standard that TypeScript ships (lib.es*.d.ts, lib.dom*.d.ts). `node engine/graph/ports/standard.make.mjs` writes it anew;
// standard.test.mjs says when it is no longer what those files say.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** The kinds of things that are told apart, by the interfaces that are one. An element of the page is any interface below Element. */
const KINDS = {
  list: ['Array', 'ReadonlyArray'], text: ['String'], map: ['Map', 'ReadonlyMap', 'WeakMap'], set: ['Set', 'ReadonlySet', 'WeakSet'], params: ['URLSearchParams', 'FormData', 'Headers'],
  iterator: ['IteratorObject', 'Iterator', 'ArrayIterator', 'MapIterator', 'SetIterator', 'StringIterator', 'IterableIterator', 'RegExpStringIterator', 'URLSearchParamsIterator', 'FormDataIterator', 'HeadersIterator'],
  nodes: ['NodeList', 'NodeListOf', 'HTMLCollection', 'HTMLCollectionOf', 'HTMLCollectionBase', 'HTMLFormControlsCollection', 'HTMLOptionsCollection', 'FileList', 'RadioNodeList'],
  number: ['Number'], date: ['Date'], url: ['URL', 'Location'], tokens: ['DOMTokenList'], promise: ['Promise', 'PromiseLike'], boolean: ['Boolean'], regex: ['RegExp'], element: ['Element'],
};
export const ONE = 'one of it';

export function make() {
  const ts = createRequire(import.meta.url)('typescript'), lib = dirname(createRequire(import.meta.url).resolve('typescript')), K = ts.SyntaxKind;
  const interfaces = new Map(), vars = new Map(), functions = new Map(), aliases = new Map(), spaces = new Set(), add = (m, k, x) => { if (!m.has(k)) m.set(k, []); m.get(k).push(x); };
  const walk = (n) => {
    if (n.kind === K.InterfaceDeclaration) add(interfaces, n.name.text, n);
    else if (n.kind === K.VariableStatement) { for (const d of n.declarationList.declarations) if (d.type) add(vars, d.name.text, d.type); }
    else if (n.kind === K.FunctionDeclaration) add(functions, n.name.text, n.type);
    else if (n.kind === K.TypeAliasDeclaration) aliases.set(n.name.text, n.type);
    // `declare global { ... }` adds to what everybody has, `declare namespace Reflect { ... }` is a thing with functions
    else if (n.kind === K.ModuleDeclaration && n.body?.statements) { if (n.name.text === 'global') n.body.statements.forEach(walk); else { spaces.add(n.name.text); for (const s of n.body.statements) if (s.kind === K.FunctionDeclaration) add(functions, `${n.name.text}.${s.name.text}`, s.type); } }
  };
  // (those for old hosts, for workers and for decorators are not what a program is written against)
  for (const f of readdirSync(lib).filter((x) => /^lib\.(es|dom)[\w.]*\.d\.ts$/.test(x) && !/webworker|scripthost|decorators|\.full\./.test(x))) ts.createSourceFile(f, readFileSync(join(lib, f), 'utf8'), ts.ScriptTarget.Latest, true).statements.forEach(walk);

  const kindOfName = new Map(Object.entries(KINDS).flatMap(([k, l]) => l.map((n) => [n, k])));
  /** Is an interface below another one? */
  const below = (name, top, on = new Set()) => name === top || (!on.has(name) && !!on.add(name) && (interfaces.get(name) || []).some((i) => (i.heritageClauses || []).some((h) => h.types.some((t) => below(t.expression.text, top, on)))));
  for (const name of interfaces.keys()) if (!kindOfName.has(name) && below(name, 'Element')) { kindOfName.set(name, 'element'); KINDS.element.push(name); }

  /** An interface and all it extends. */
  const over = (name, all = new Set()) => { if (all.has(name) || name === 'Object') return all; all.add(name); for (const i of interfaces.get(name) || []) for (const h of i.heritageClauses || []) for (const t of h.types) over(t.expression.text, all); return all; };

  /** The kind a type is: a key of KINDS, ONE for one entry of the thing it stands in, null for anything else. */
  const kindOf = (t, own, params) => {
    if (!t) return null;
    if (t.kind === K.ParenthesizedType) return kindOf(t.type, own, params);
    if (t.kind === K.ThisType) return own;
    if (t.kind === K.StringKeyword) return 'text';
    if (t.kind === K.NumberKeyword) return 'number';
    if (t.kind === K.BooleanKeyword || t.kind === K.TypePredicate) return 'boolean';
    if (t.kind === K.ArrayType || t.kind === K.TupleType) return 'list';
    if (t.kind === K.LiteralType) return t.literal.kind === K.StringLiteral ? 'text' : /^(True|False)Keyword$/.test(K[t.literal.kind]) ? 'boolean' : undefined;   // null says nothing of what else it can be
    if (t.kind === K.UndefinedKeyword) return undefined;
    if (t.kind === K.TypeOperator) return kindOf(t.type, own, params);
    if (t.kind === K.UnionType) { const l = new Set(t.types.map((x) => kindOf(x, own, params)).filter((x) => x !== undefined)); return l.size === 1 ? [...l][0] : null; }
    // `HTMLElementTagNameMap[K]`: one of the entries of a table
    if (t.kind === K.IndexedAccessType && t.objectType.kind === K.TypeReference) { const l = (interfaces.get(t.objectType.typeName.text) || []).flatMap((i) => i.members.map((m) => kindOf(m.type, own, params))); return l.length ? agree(l) : null; }
    if (t.kind !== K.TypeReference) return null;
    const name = t.typeName.text;
    if (params.entry.has(name)) return ONE;
    if (params.bound.has(name)) return kindOf(params.bound.get(name), own, params);
    if (kindOfName.has(name)) return kindOfName.get(name);
    if (name === 'Node' || name === 'ParentNode' || name === 'ChildNode') return 'element';
    return aliases.has(name) ? kindOf(aliases.get(name), own, params) : null;
  };
  /** What a member gives, when each of its forms gives the same. */
  const agree = (l) => { const s = new Set(l.map((x) => x ?? null)); return s.size === 1 ? [...s][0] : null; };
  const boundOf = (n) => new Map((n.typeParameters || []).filter((p) => p.constraint).map((p) => [p.name.text, p.constraint]));
  const nameOf = (m) => (m.name && (m.name.kind === K.Identifier || m.name.kind === K.StringLiteral) && /^[\w$]+$/.test(m.name.text) ? m.name.text : null);

  const METHODS = {}, FIELDS = {}, BRINGS = new Set();
  /** Does a type name one of these, but for what a function that is given takes and gives? */
  const names = (t, of) => { let hit = false; const look = (n) => { if (hit || (n !== t && n.kind === K.FunctionType)) return; if (n.kind === K.TypeReference && n.typeName.kind === K.Identifier && of.has(n.typeName.text)) hit = true; else ts.forEachChild(n, look); }; if (t && t.kind !== K.FunctionType) look(t); return hit; };
  /** Can something a method is given come out of what it gives: `all.concat(more)`, `all.map(make)`? */
  const brings = (f, holds) => {
    const own = new Set((f.typeParameters || []).filter((p) => !names(p.constraint, holds)).map((p) => p.name.text)), any = new Set([...own, ...holds]);
    return names(f.type, own) || (!/^(text|number|boolean)$/.test(kindOf(f.type, null, { entry: new Set(), bound: new Map() })) && f.parameters.some((p) => names(p.type, any)));
  };
  for (const [kind, names] of Object.entries(KINDS)) {
    const methods = new Map(), fields = new Map(), all = new Set();
    for (const n of names) over(n, all);
    for (const n of all) for (const i of interfaces.get(n) || []) {
      const entry = new Set(/^(list|set|iterator|nodes)$/.test(kind) ? (i.typeParameters || []).slice(0, 1).map((p) => p.name.text) : kind === 'map' ? (i.typeParameters || []).slice(1, 2).map((p) => p.name.text) : []);
      for (const m of i.members) {
        const name = nameOf(m), params = { entry: new Set([...entry].filter((x) => !(m.typeParameters || []).some((p) => p.name.text === x))), bound: new Map([...boundOf(i), ...boundOf(m)]) };
        if (!name) continue;
        const f = m.kind === K.MethodSignature ? m : m.kind === K.PropertySignature && m.type?.kind === K.FunctionType ? m.type : null;
        if (f && brings(f, new Set((i.typeParameters || []).map((p) => p.name.text)))) BRINGS.add(name);
        if (f) add(methods, name, kindOf(f.type, kind, params)); else if (m.kind === K.PropertySignature || m.kind === K.GetAccessor) add(fields, name, kindOf(m.type, kind, params));
      }
    }
    const plain = (m) => Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, l]) => [n, agree(l)]));
    METHODS[kind] = plain(methods); FIELDS[kind] = Object.fromEntries(Object.entries(plain(fields)).filter(([, v]) => v !== null));
  }

  // what stands under a name everybody has: `new Map()`, `Object.keys(...)`, `parseInt(...)`
  const MADE = {}, HOLDERS = [], free = { entry: new Set(), bound: new Map() };
  const put = (n, l) => { const k = agree(l); if (k !== null && k !== ONE) MADE[n] = k; };
  for (const [n, l] of functions) if (!/^on[a-z]/.test(n)) put(`${n}.()`, l.map((t) => kindOf(t, null, free)));
  for (const [n, l] of vars) for (const t of l) {
    const members = t.kind === K.TypeLiteral ? [...t.members] : t.kind === K.TypeReference ? [...over(t.typeName.text)].flatMap((x) => (interfaces.get(x) || []).flatMap((i) => [...i.members])) : [], own = kindOf(t, null, free);
    if (own) { put(n, [own]); continue; }
    if (!members.length) continue;
    // (`new Date()` is a date, `Date()` a text)
    for (const [as, form] of [['new()', K.ConstructSignature], ['()', K.CallSignature]]) { const made = members.filter((m) => m.kind === form).map((m) => kindOf(m.type, null, { entry: new Set(), bound: boundOf(m) })); if (made.length) put(`${n}.${as}`, made); }
    const by = new Map();
    for (const m of members) { const name = nameOf(m); if (name && m.kind === K.MethodSignature) add(by, `${n}.${name}.()`, kindOf(m.type, null, { entry: new Set(), bound: boundOf(m) })); else if (name && m.kind === K.PropertySignature) add(by, `${n}.${name}`, kindOf(m.type, null, free)); }
    for (const [k, v] of by) put(k, v);
    if (members.some((m) => m.kind === K.MethodSignature)) HOLDERS.push(n);
  }
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { METHODS, FIELDS, BRINGS: [...BRINGS].sort(), MADE: sorted(MADE), HOLDERS: [...new Set([...HOLDERS, ...spaces])].sort(), TYPES: sorted(Object.fromEntries(kindOfName)) };
}

/** As the text of a module: the names that give the same stand together. */
export function text({ METHODS, FIELDS, BRINGS, MADE, HOLDERS, TYPES }) {
  const short = (o) => { const by = new Map(); for (const [n, k] of Object.entries(o)) { if (!by.has(k)) by.set(k, []); by.get(k).push(n); } return `{ ${[...by].sort(([a], [b]) => String(a) < String(b) ? -1 : 1).map(([k, l]) => `...all('${l.join(' ')}', ${k === null ? 'null' : k === ONE ? 'ONE' : `'${k}'`})`).join(', ')} }`; };
  const table = (o) => `{\n${Object.entries(o).filter(([, v]) => Object.keys(v).length).map(([k, v]) => `  ${k}: ${short(v)},`).join('\n')}\n}`;
  return `// Made by standard.make.mjs from the files of the standard that TypeScript ships. Not written by hand: change that, and run it.
export const ONE = '${ONE}';
const all = (names, kind) => Object.fromEntries(names.split(' ').map((n) => [n, kind]));
/** The methods of each kind of thing and what they give: a kind, ONE for one of what is in it, null where that hangs on more. */
export const METHODS = ${table(METHODS)};
/** The same of its fields; one that is not here holds something else. */
export const FIELDS = ${table(FIELDS)};
/** Methods by which something they are given can come out of what they give: concat, or map by its function. */
export const BRINGS = new Set('${BRINGS.join(' ')}'.split(' '));
/** What stands under a name everybody has. */
export const MADE = ${short(MADE)};
/** Names everybody has that hold functions. */
export const HOLDERS = new Set('${HOLDERS.join(' ')}'.split(' '));
/** The kind a declared type is. */
export const TYPES = ${short(TYPES)};
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) writeFileSync(join(HERE, 'standard.mjs'), text(make()));
