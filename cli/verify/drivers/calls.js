// Call-diff driver: a change to a function is checked by calling that function on base and on head
// with the same inputs and comparing what comes back. No app, no test suite, no per-framework setup.
//
// Why: a library's own tests can only catch what they already assert, and a regression that slipped
// through the suite slipped through exactly those asserts. Calling the changed code with the inputs
// the repo itself uses (its tests' and callers' literal arguments, plus small variations around the
// changed lines' own literals) and comparing whole return values sees a change the asserts never
// looked at.
//
// This file is the static half: which callables a diff touches, how each is reached from its module's
// exports, which inputs the repo gives it, and how two runs compare. `call-runner.cjs` does the
// calling, in a child process per side; `run-calls.js` puts the two together inside verify.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** TypeScript parses and transpiles JS and TS here; without it the driver is skipped, not guessed. */
export function loadTypescript() {
  try { return require('typescript'); } catch { return null; }
}
export function typescriptPath() {
  try { return require.resolve('typescript'); } catch { return null; }
}

export const CODE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;

/** A source file whose functions can be called. Whether it is a test, and whether the project's people wrote it, is asked of the graph (`testsOf`, `oursOf`). */
export const isCallable = (p) => CODE.test(p) && !/\.d\.[cm]?ts$/.test(p);

// ---------------------------------------------------------------------------------------------
// The diff

const STRING = /(['"])((?:\\.|(?!\1)[^\\\n])+)\1/g;
const NUMBER = /(?<![\w.$])-?\d+(?:\.\d+)?(?![\w.])/g;

/** String and number literals written in a line of code. */
export function literalsIn(text) {
  const out = [];
  for (const m of String(text).matchAll(STRING)) out.push(m[2].replace(/\\(.)/g, '$1'));
  for (const m of String(text).replace(STRING, ' ').matchAll(NUMBER)) out.push(Number(m[0]));
  return out;
}

/** The literals that the changed lines of a diff use. */
export function changedLiterals(diff) {
  const literals = new Set();
  for (const line of String(diff ?? '').split('\n')) {
    if (/^(?:\+\+\+|---) /.test(line)) continue;
    if (line[0] === '+' || line[0] === '-') {
      const code = line.slice(1).trim();
      if (/^(?:\/\/|\*|\/\*|# )/.test(code)) continue;
      for (const l of literalsIn(code)) literals.add(l);
    }
  }
  return [...literals];
}

const overlaps = ([a, b], ranges) => ranges.some(([c, d]) => a <= d && c <= b);

// ---------------------------------------------------------------------------------------------
// One module: its callables, its exports, and which exports reach a changed line

function scriptKind(ts, fileName) {
  if (/\.tsx$/.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.[cm]?ts$/.test(fileName)) return ts.ScriptKind.TS;
  if (/\.jsx$/.test(fileName)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

export function parse(ts, text, fileName) {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(ts, fileName));
}

function propName(ts, p) {
  const n = p.name;
  if (!n) return null;
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) || ts.isPrivateIdentifier?.(n)) return n.text;
  return null;
}

const isFnNode = (ts, n) => !!n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));
const hasMod = (ts, n, kind) => !!(ts.canHaveModifiers?.(n) ? ts.getModifiers(n) : n.modifiers)?.some((m) => m.kind === kind);

/** Names a callable's body refers to: plain identifiers and `a.b` pairs. */
function refsIn(ts, node) {
  const refs = new Set();
  const walk = (n) => {
    if (ts.isIdentifier(n)) refs.add(n.text);
    else if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) refs.add(`${n.expression.text}.${n.name.text}`);
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return refs;
}

const isModuleExports = (ts, n) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'module' && n.name.text === 'exports';
const isExportsObject = (ts, n) => (ts.isIdentifier(n) && n.text === 'exports') || isModuleExports(ts, n);

/**
 * The callables of one module and the paths its exports reach them by. A path is the property chain
 * from the loaded module object: ['parse'] is mod.parse, [] is the module itself (module.exports = fn),
 * ['default'] an ES default export, ['utils', 'parse'] a member of an exported object. What is exported and not written as
 * a function here (`memo(...)`, a table, a getter) is a `value`: what it is, the loaded module says. A class is there for what
 * making an object of it does (`construct`), beside its methods.
 * Returns { sf, callables: Map(id -> { id, range, refs, line, value?, construct? }), exported: [{ path, id }],
 * topNames: Map(name -> range), classes, imports: Map(name -> what it is there),
 * links: the lines that only say which name stands for what }.
 */
export function scanModule(ts, text, fileName) {
  const sf = parse(ts, text, fileName);
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const rangeOf = (n) => [lineOf(n.getStart(sf)), lineOf(n.end)];
  const callables = new Map();
  const objects = new Map(); // local object name -> Map(key -> callable id)
  const classes = new Map(); // local class name -> Map(instance method -> callable id)
  const topNames = new Map(); // top-level non-function declarations (constants a function may read)
  const exported = [], imports = new Map(), links = new Set();
  const link = (n) => { for (let [l, to] = rangeOf(n); l <= to; l++) links.add(l); };
  const arityOf = (node) => { const fn = ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node) ? node.initializer : node; return fn?.parameters?.length ?? 0; };
  const add = (id, node) => { callables.set(id, { id, range: rangeOf(node), refs: refsIn(ts, node), line: lineOf(node.getStart(sf)), arity: arityOf(node) }); return id; };
  /** Something that is worked out where it stands; `parts`: what of it is its own, and not one of the things in it. */
  const hold = (id, node, parts = [node], more = {}) => { const refs = new Set(parts.flatMap((p) => [...refsIn(ts, p)])); callables.set(id, { id, range: rangeOf(node), own: parts.map(rangeOf), refs, line: lineOf(node.getStart(sf)), arity: 0, value: true, ...more }); return id; };

  const objectMembers = (prefix, lit) => {
    const keys = new Map();
    for (const p of lit.properties) {
      const k = propName(ts, p);
      if (k == null) continue;
      const id = `${prefix}.${k}`, init = ts.isPropertyAssignment(p) ? p.initializer : null;
      if (ts.isMethodDeclaration(p) || isFnNode(ts, init)) keys.set(k, add(id, p));
      else if (ts.isShorthandPropertyAssignment(p)) keys.set(k, p.name.text);
      else if (init && ts.isIdentifier(init)) keys.set(k, init.text);
      else if (init && ts.isObjectLiteralExpression(init)) keys.set(k, table(id, p, init));
      else if (init || ts.isGetAccessorDeclaration(p)) keys.set(k, hold(id, p));
    }
    return keys;
  };
  /** An object that is written out: itself, and each thing in it. */
  const table = (id, node, lit) => { const keys = objectMembers(id, lit); objects.set(id, keys); return hold(id, node, lit.properties.filter((p) => !keys.has(propName(ts, p)))); };
  const classMembers = (name, node) => {
    const keys = new Map(), inst = new Map(), own = [...node.heritageClauses ?? []];
    for (const m of node.members) {
      const k = propName(ts, m), fixed = hasMod(ts, m, ts.SyntaxKind.StaticKeyword);
      if (k != null && fixed && (ts.isGetAccessorDeclaration(m) || ts.isPropertyDeclaration(m) && m.initializer && !isFnNode(ts, m.initializer))) { keys.set(k, hold(`${name}.${k}`, m)); continue; }
      if (k == null || !m.body && !ts.isPropertyDeclaration(m) || !(ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m) && isFnNode(ts, m.initializer))) { own.push(m); continue; }
      // Static members can be called from the class; instance members only count as changed code
      // that a static member or an exported function may reach.
      if (fixed) keys.set(k, add(`${name}.${k}`, m));
      else if (!k.startsWith('#') && !(ts.isPrivateIdentifier?.(m.name))) inst.set(k, add(`${name}#${k}`, m));
      else add(`${name}#${k}`, m);
    }
    objects.set(name, keys);
    classes.set(name, inst);
    // (What it makes an object of is used by every method of it.)
    for (const id of inst.values()) callables.get(id).refs.add(name);
    hold(name, node, own, { own: [[lineOf(node.getStart(sf)), lineOf(node.getStart(sf))], ...own.map(rangeOf)], value: false, construct: true, arity: node.members.find((m) => ts.isConstructorDeclaration(m) && m.body)?.parameters.length ?? 0 });
  };
  // An exported name: a callable, or an object whose callable members are each reachable.
  const exportLocal = (path, local) => {
    if (callables.has(local)) exported.push({ path, id: local });
    const members = objects.get(local);
    if (members) for (const [k, id] of members) exportLocal([...path, k], id);
    // A class: its instance methods, called on an instance made the way the repo makes one.
    const inst = classes.get(local);
    if (inst) for (const [k, id] of inst) exported.push({ path, id, method: k, cls: local });
  };
  /** What stands behind `export default`, `module.exports =` and the like. */
  const exportIt = (path, id, node, whole) => {
    if (ts.isIdentifier(node)) { link(whole); exportLocal(path, node.text); return; }
    if (ts.isObjectLiteralExpression(node)) { links.add(rangeOf(whole)[0]); for (const p of node.properties) if (ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) && ts.isIdentifier(p.initializer)) link(p); }
    if (isFnNode(ts, node)) add(id, node);
    else if (ts.isObjectLiteralExpression(node)) table(id, whole, node);
    else if (ts.isClassExpression(node) || ts.isClassDeclaration(node)) classMembers(id, node);
    else hold(id, whole, [node]);
    exportLocal(path, id);
  };
  const namesIn = (n) => (ts.isIdentifier(n) ? [n.text] : n.elements.flatMap((e) => (e.name ? namesIn(e.name) : [])));

  // First pass: declarations.
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) add(st.name.text, st);
    else if (ts.isClassDeclaration(st) && st.name) classMembers(st.name.text, st);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const init = d.initializer;
        if (isFnNode(ts, init)) add(d.name.text, d);
        else if (init && ts.isClassExpression(init)) classMembers(d.name.text, init);
        else for (const name of namesIn(d.name)) {
          topNames.set(name, rangeOf(d));
          if (init && ts.isObjectLiteralExpression(init)) table(name, d, init); else hold(name, d);
        }
      }
    } else if (ts.isEnumDeclaration(st)) { topNames.set(st.name.text, rangeOf(st)); hold(st.name.text, st); }
    if (ts.isImportDeclaration(st) && st.importClause && !st.importClause.isTypeOnly) {
      const { name, namedBindings: b } = st.importClause, from = st.moduleSpecifier.text;
      for (const [n, what, node] of [...(name ? [[name, 'default', st]] : []), ...(b && ts.isNamespaceImport(b) ? [[b.name, '*', st]] : []), ...(b && ts.isNamedImports(b) ? b.elements.filter((e) => !e.isTypeOnly).map((e) => [e.name, (e.propertyName ?? e.name).text, e]) : [])]) { imports.set(n.text, `${what} of ${from}`); hold(n.text, node, [], { imported: true }); }
    } else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && isFnNode(ts, st.expression.right)) {
      // `Till.prototype.pay = function () {...}`: a method.
      const { left } = st.expression, of = ts.isPropertyAccessExpression(left) && ts.isPropertyAccessExpression(left.expression) && left.expression.name.text === 'prototype' && ts.isIdentifier(left.expression.expression) ? left.expression.expression.text : null;
      if (of) { if (!classes.has(of)) classes.set(of, new Map()); classes.get(of).set(left.name.text, add(`${of}#${left.name.text}`, st)); callables.get(`${of}#${left.name.text}`).refs.add(of); }
    }
  }
  // Second pass: exports.
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && hasMod(ts, st, ts.SyntaxKind.ExportKeyword)) {
      const path = hasMod(ts, st, ts.SyntaxKind.DefaultKeyword) ? ['default'] : [st.name.text];
      if (st.name) exportLocal(path, st.name.text); else if (ts.isClassDeclaration(st)) exportIt(path, 'default', st, st); else if (st.body) exportLocal(path, add('default', st));
    } else if (ts.isVariableStatement(st) && hasMod(ts, st, ts.SyntaxKind.ExportKeyword)) {
      for (const n of st.declarationList.declarations.flatMap((d) => namesIn(d.name))) exportLocal([n], n);
    } else if (ts.isExportDeclaration(st) && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) {
      link(st);
      for (const e of st.exportClause.elements.filter((x) => !x.isTypeOnly)) {
        const of = (e.propertyName ?? e.name).text, through = `export ${e.name.text}`;
        if (st.moduleSpecifier) { imports.set(through, `${of} of ${st.moduleSpecifier.text}`); hold(through, e, [], { imported: true }); }
        exportLocal([e.name.text], st.moduleSpecifier ? through : of);
      }
    } else if (ts.isExportAssignment(st)) {
      exportIt(st.isExportEquals ? [] : ['default'], 'default', st.expression, st);
    } else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = st.expression;
      if (isModuleExports(ts, left)) exportIt([], 'module.exports', right, st);
      else if (ts.isPropertyAccessExpression(left) && isExportsObject(ts, left.expression)) exportIt([left.name.text], `exports.${left.name.text}`, right, st);
    }
  }
  return { sf, callables, exported, topNames, classes, imports, links };
}

// An instance method is reached by its bare name (this.m(), x.m()); anything else by its id.
const refersTo = (c, id) => (id.includes('#') ? c.refs.has(id.split('#')[1]) : c.refs.has(id));

/** The changed callables that none of these entries leads to: [{ name, range }]. */
export function unreached(scan, ranges, entries) {
  const { callables } = scan;
  const met = new Set(entries.map((e) => e.id));
  for (let now = [...met]; now.length;) {
    const next = [...callables.keys()].filter((id) => !met.has(id) && now.some((from) => callables.has(from) && refersTo(callables.get(from), id)));
    next.forEach((id) => met.add(id));
    now = next;
  }
  return [...callables.values()].filter((c) => !c.value && !c.construct && overlaps(c.range, ranges) && !met.has(c.id)).map((c) => ({ name: c.id, range: c.range }));
}

/**
 * The exports a change reaches: an exported callable whose own lines changed, or one that leads
 * (within the module) to a callable or reads a top-level constant whose
 * lines changed, or a name of another module that is not the same any more (`other`), and those that are something else now
 * (`turned`, their paths as JSON). What stands in a method or a function
 * of a thing is that one's, not the thing's. Returns [{ path, id, line, via: [changed ids], reaches: [all changed ids it leads to],
 * covers: [{ range, made }]: where they are, and does what stands there say what this one is, or what it is made of }].
 */
export function changedEntries(scan, ranges, { other = new Set(), turned = new Set() } = {}) {
  const { callables, exported, topNames } = scan;
  const changed = new Set([...callables.values()].filter((c) => (c.imported ? other.has(c.id) : (c.own ?? [c.range]).some((r) => overlaps(r, ranges)))).map((c) => c.id));
  const changedNames = new Set([...[...topNames].filter(([, r]) => overlaps(r, ranges)).map(([n]) => n), ...other]);
  // A callable that reads a changed constant changed too.
  for (const c of callables.values()) if ([...changedNames].some((n) => c.refs.has(n))) changed.add(c.id);
  if (!changed.size && !turned.size) return [];
  const uses = new Map(), usedBy = (c) => { if (!uses.has(c.id)) uses.set(c.id, [...callables.keys()].filter((id) => id !== c.id && refersTo(c, id))); return uses.get(c.id); };
  const reach = (id) => {
    const seen = new Set([id]);
    for (const x of seen) if (callables.has(x)) for (const next of usedBy(callables.get(x))) seen.add(next);
    return [...seen].filter((x) => changed.has(x));
  };
  const out = [];
  const seenPath = new Set();
  for (const e of exported) {
    const key = JSON.stringify([e.path, e.method ?? null]);
    if (seenPath.has(key)) continue;
    const all = reach(e.id), is = callables.get(e.id), elsewhere = turned.has(JSON.stringify(e.path));
    if (!all.length && !elsewhere) continue;
    seenPath.add(key);
    // (Its own change says most about it.)
    const via = !all.length || changed.has(e.id) ? [e.id] : all;
    out.push({ path: e.path, id: e.id, line: is?.line ?? null, range: is?.range ?? null, arity: is?.arity ?? 0, via, reaches: all, covers: all.flatMap((id) => { const c = callables.get(id); return (c.own ?? [c.range]).map((range) => ({ range, made: !!c.construct || (c.value && id === e.id) })); }), ...(is?.construct && !e.method ? { construct: true } : {}), ...(is?.value ? { value: true } : {}), ...(elsewhere ? { turned: true } : {}), ...(e.method ? { method: e.method, cls: e.cls } : {}), ...(e.owner ? { owner: e.owner } : {}) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Inputs: the literal arguments the repo already calls a function with

export const NO = Symbol('not a literal');
const UNDEF = { $u: 1 };

/** Encode a value for the runner (JSON cannot carry undefined). */
export const encode = (v) => JSON.stringify(v, (k, x) => (x === undefined ? UNDEF : x));

function declaredBefore(ts, sf, name, at) {
  // Walk out from the call: the nearest enclosing block that declares `name` before the call.
  for (let n = at.parent; n; n = n.parent) {
    const statements = ts.isBlock(n) || ts.isSourceFile(n) || ts.isModuleBlock?.(n) ? n.statements : null;
    if (!statements) continue;
    for (const st of statements) {
      if (st.pos > at.pos) break;
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return d.initializer;
    }
  }
  return null;
}

/** The value of a literal expression (resolving names declared with literal values), or NO. */
export function literalValue(ts, sf, node, depth = 0) {
  if (!node || depth > 6) return NO;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression?.(node) || ts.isTypeAssertionExpression?.(node) || ts.isSatisfiesExpression?.(node) || ts.isNonNullExpression(node)) return literalValue(ts, sf, node.expression, depth);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) return -Number(node.operand.text);
  if (ts.isIdentifier(node)) {
    if (node.text === 'undefined') return undefined;
    if (node.text === 'NaN') return NO;
    const init = declaredBefore(ts, sf, node.text, node);
    return init ? literalValue(ts, sf, init, depth + 1) : NO;
  }
  if (ts.isTemplateExpression(node)) {
    let s = node.head.text;
    for (const span of node.templateSpans) {
      const v = literalValue(ts, sf, span.expression, depth + 1);
      if (v === NO || (v !== null && typeof v === 'object')) return NO;
      s += String(v) + span.literal.text;
    }
    return s;
  }
  if (ts.isArrayLiteralExpression(node)) {
    const out = [];
    for (const el of node.elements) {
      if (ts.isSpreadElement(el)) { const v = literalValue(ts, sf, el.expression, depth + 1); if (!Array.isArray(v)) return NO; out.push(...v); continue; }
      const v = literalValue(ts, sf, el, depth + 1);
      if (v === NO) return NO;
      out.push(v);
    }
    return out;
  }
  if (ts.isObjectLiteralExpression(node)) {
    const out = {};
    for (const p of node.properties) {
      if (ts.isSpreadAssignment(p)) { const v = literalValue(ts, sf, p.expression, depth + 1); if (v === NO || v === null || typeof v !== 'object' || Array.isArray(v)) return NO; Object.assign(out, v); continue; }
      const k = propName(ts, p);
      if (k == null) return NO;
      const v = ts.isShorthandPropertyAssignment(p) ? literalValue(ts, sf, p.name, depth + 1) : ts.isPropertyAssignment(p) ? literalValue(ts, sf, p.initializer, depth + 1) : NO;
      if (v === NO) return NO;
      out[k] = v;
    }
    return out;
  }
  return NO;
}

/**
 * Every call in a file to one of `names` (a bare call or a member call; with `construct`, every
 * `new name(...)`) whose arguments are all literal. Returns [args arrays].
 */
export function mineCalls(ts, text, fileName, names, { construct = false } = {}) {
  if (![...names].some((n) => text.includes(n))) return [];
  let sf;
  try { sf = parse(ts, text, fileName); } catch { return []; }
  const out = [];
  const walk = (n) => {
    if (construct ? ts.isNewExpression(n) && n.arguments : ts.isCallExpression(n)) {
      const c = n.expression;
      const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : null;
      if (name && names.has(name) && n.arguments.length <= 6) {
        const args = n.arguments.map((a) => (ts.isSpreadElement(a) ? NO : literalValue(ts, sf, a)));
        if (!args.includes(NO)) out.push(args);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

/**
 * The inputs to call an entry with: the repo's own literal calls first, then each varied one
 * argument (or one property of an object argument) at a time: missing, null, empty, and the
 * changed lines' own literals in place of a value of the same type. Capped; originals marked.
 * Returns [{ args, mined: boolean }].
 */
export function inputsFor(mined, literals = [], { max = 80, maxMined = 24 } = {}) {
  const seen = new Set();
  const out = [];
  const push = (args, isMined) => {
    if (out.length >= max) return;
    const key = encode(args);
    if (seen.has(key) || key.length > 20_000) return;
    seen.add(key);
    out.push({ args, mined: isMined });
  };
  const originals = mined.slice(0, maxMined);
  for (const args of originals) push(args, true);
  const swaps = (v) => {
    const alt = [];
    if (typeof v === 'string') {
      alt.push('', ...literals.filter((l) => typeof l === 'string' && l !== v));
      // Names, keys and headers are often matched by case: the same word in other cases.
      if (/[a-z]/i.test(v) && v.length <= 60) alt.push(v.toUpperCase(), v.toLowerCase(), v.toLowerCase().replace(/(^|[-_\s])([a-z])/g, (m, a, b) => a + b.toUpperCase()));
    }
    else if (typeof v === 'number') alt.push(0, v + 1, v - 1, ...literals.filter((l) => typeof l === 'number' && l !== v));
    else if (typeof v === 'boolean') alt.push(!v);
    else if (Array.isArray(v)) alt.push([]);
    else if (v && typeof v === 'object') alt.push({});
    return [...alt, undefined, null];
  };
  for (const args of originals) {
    for (let i = 0; i < Math.min(args.length, 4); i++) {
      const v = args[i];
      for (const alt of swaps(v)) push(args.map((a, j) => (j === i ? alt : a)), false);
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const k of Object.keys(v).filter((x) => x[0] !== '$')) {
          const { [k]: _, ...rest } = v;
          push(args.map((a, j) => (j === i ? rest : a)), false);
          for (const alt of swaps(v[k])) push(args.map((a, j) => (j === i ? { ...v, [k]: alt } : a)), false);
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Inputs from what the code reads (call-runner.cjs records a shape per argument)

// The conditions of a shape that name a value the code compared with.
const COMPARED = new Set(['==', '<', '<=', '>', '>=', 'has', 'starts', 'ends']);

/** Two recorded shapes as one: keys, types, element and return shapes, both sides'; of conditions, the values (v). */
export function mergeShapes(a, b) {
  if (!a) return b ? mergeShapes({}, b) : undefined;
  if (!b) return mergeShapes(a, {});
  const out = {};
  const values = [...new Set([a, b].flatMap((n) => [...(n.v ?? []), ...(n.c ?? []).filter(([op, x]) => COMPARED.has(op) && x !== null).map(([, x]) => x)]))];
  if (values.length) out.v = values;
  if (a.t || b.t) out.t = { ...(a.t ?? {}), ...(b.t ?? {}) };
  for (const f of ['e', 'r']) if (a[f] || b[f]) out[f] = mergeShapes(a[f], b[f]);
  if (a.k || b.k) { out.k = {}; for (const k of new Set([...Object.keys(a.k ?? {}), ...Object.keys(b.k ?? {})])) out.k[k] = mergeShapes(a.k?.[k], b.k?.[k]); }
  return out;
}

/** A shape read from types, without the fields the code never names, itself or by the method that reads one (no names given: as it is). */
export function onlyRead(shape, names) {
  if (!shape || !names) return shape;
  const out = { ...shape };
  for (const f of ['e', 'r']) if (shape[f]) out[f] = onlyRead(shape[f], names);
  if (shape.k) out.k = Object.fromEntries(Object.entries(shape.k).filter(([k]) => shape.t?.object || /^c?\d+$/.test(k) || names.has(k) || ['get', 'is'].some((x) => names.has(`${x}${k[0].toUpperCase()}${k.slice(1)}`))).map(([k, v]) => [k, onlyRead(v, names)]));
  return out;
}

/** One way's shape with what only other ways show of the same value: that the answer of a function is awaited. */
export function aligned(way, whole) {
  if (!way || !whole) return way;
  const out = { ...way };
  if (whole.t?.awaited) out.t = { ...way.t, awaited: 1 };
  for (const f of ['e', 'r']) if (way[f]) out[f] = aligned(way[f], whole[f]);
  if (way.k) out.k = Object.fromEntries(Object.entries(way.k).map(([k, v]) => [k, aligned(v, whole.k?.[k])]));
  return out;
}

const hasSymbol = (v) => typeof v === 'symbol' || (v !== null && typeof v === 'object' && Object.values(v).some(hasSymbol));

/** Is a condition of a way through the code met by a value? */
function meets(v, [op, x, yes]) {
  const text = typeof v === 'string', alike = typeof v === typeof x;
  const is = op === '==' ? v === x : op === 'truth' ? !!v : op === '<' ? alike && v < x : op === '<=' ? alike && v <= x : op === '>' ? alike && v > x : op === '>=' ? alike && v >= x
    : op === 'has' ? text && v.includes(x) : op === 'starts' ? text && v.startsWith(x) : op === 'ends' ? text && v.endsWith(x) : op === 'len' ? text && v.length === x : yes;
  return is === yes;
}

/** A plain value that meets all of a way's conditions: `first`, else one beside what the code compares with. Undefined when none does. */
function meeting(conditions, first, kind) {
  const asked = conditions.filter(([op]) => op !== 'none' && op !== 'absent' && op !== 'is'), named = asked.filter(([op]) => COMPARED.has(op)).map(([, x]) => x);
  const texts = named.filter((x) => typeof x === 'string');
  const near = [first, ...named.flatMap((x) => (typeof x === 'number' ? [x, x + 1, x - 1] : typeof x === 'string' ? [x, `${x}x`] : [x])), texts.join(''), ...(kind === 'number' ? [0, 1] : kind === 'string' ? ['', 'x', 'xx'] : kind === 'boolean' ? [false, true] : [null, 0, ''])];
  return near.find((v) => v !== undefined && (kind === 'any' || kind === 'boolean' || typeof v === kind) && asked.every((c) => meets(v, c)));
}

/**
 * Concrete arguments for a recorded shape: one value built from every path the code read (numbers
 * 1, strings from the code's own literals, arrays of one element), then that value with one leaf at
 * a time changed (0 and 2, another literal, empty, missing; an array empty or of two). Something
 * the code calls becomes a given function (guests.js): it says yes with the value the code
 * reads of its answer, and in turn says no, says no once and then yes, and fails: all that the
 * outside can do to the code that asks it. For a shape of one way through the code (it has conditions)
 * the first value meets them; none is given when they cannot be met. Returns [args arrays]; `prefix`
 * picks the arguments ('' for a call's, 'c' for a constructor's); `none`: a value that says "nothing"
 * and is not the same as a missing one (Python's None).
 */
export const PLACES = 32;   // in what a function is given: so many are varied
export function valuesFromShape(shape, literals = [], { prefix = '', max = 32, falsy = false, none = false, cut = null } = {}) {
  if (!shape?.k) return [];
  const strings = [...new Set(literals.filter((l) => typeof l === 'string'))], numbers = [...new Set(literals.filter((l) => typeof l === 'number'))];
  const leaves = [];
  let possible = true;
  const make = (n, path, depth = 0) => {
    if (!n || depth > 6) return 1;
    const t = n.t ?? {}, conditions = n.c ?? [];
    const says = (op) => conditions.find(([o]) => o === op)?.[2];
    if (says('none') || says('absent')) return says('none') ? null : MISSING;
    if (t.function) {
      const later = (x) => (n.r?.t?.awaited ? { $later: x } : x);
      const read = n.r && (n.r.k || n.r.e || n.r.c || Object.keys(n.r.t ?? {}).some((x) => x !== 'awaited'));
      const at = [...path, 'a', 0, ...(n.r?.t?.awaited ? ['$later'] : [])];
      const yes = read ? make(n.r, at, depth + 1) : true;
      const no = read && yes !== null && typeof yes === 'object' ? null : false;
      leaves.push({ path: [...path, 'a'], kind: 'function', yes: later(yes === MISSING ? undefined : yes), no: later(no), fails: later({ $throw: 1 }) });
      return { $f: String(path.findLast((k) => typeof k === 'string' && k[0] !== '$') ?? `argument ${path[0] + 1}`), a: [later(yes === MISSING ? undefined : yes)] };
    }
    const keys = Object.keys(n.k ?? {});
    const nothing = none && !t.sure ? [null] : [];
    if (t.tuple) return { $t: Array.from({ length: t.tuple }, (_, i) => { const v = make(n.k?.[i], [...path, '$t', i], depth + 1); return v === MISSING ? null : v; }) };
    const indexed = keys.length && keys.every((k) => /^\d+$/.test(k));
    if (t.array || n.e || (indexed && t.length)) {
      const el = n.e ?? (indexed ? n.k[keys[0]] : null);
      leaves.push({ path, kind: 'array', el, nothing });
      const has = conditions.filter(([op, , yes]) => op === 'has' && yes).map(([, x]) => x);
      const long = conditions.find(([op]) => op === 'len')?.[1] ?? (says('truth') === false ? 0 : 1);
      return has.length ? has : el || conditions.length ? Array.from({ length: long }, (_, i) => make(el ?? {}, [...path, i], depth + 1)) : [];
    }
    if (keys.length || t.fields || t.is) {
      if (none) leaves.push({ path, kind: 'object', nothing });
      if (says('truth') === false && !t.is) return none && !t.fields ? {} : null;
      const inside = t.fields || t.is ? [...path, '$o'] : path, o = {};
      for (const k of keys) { const v = make(n.k[k], [...inside, k], depth + 1); if (v !== MISSING) o[k] = v; }
      return t.fields || t.is ? { ...(t.is ? { $is: t.is } : {}), $o: o } : o;
    }
    if (t.object) return {};
    const kind = t.number ? 'number' : t.string || t.length ? 'string' : t.boolean ? 'boolean' : t.bytes ? 'bytes' : 'any';
    leaves.push({ path, kind, nothing, near: n.v ?? [] });
    if (kind === 'bytes') return { $b: 'x' };
    // (falsy: every value read but never converted left out, so the code takes the branches a
    // value that is there, as a probe always is, skips.)
    if (falsy && kind === 'any') return MISSING;
    // One that need not be given, and of which nothing is known, is not given.
    if (t.optional && kind === 'any' && !n.v && !conditions.some(([op]) => op !== 'absent')) return MISSING;
    // A value read but never converted is usually compared (=== 'pass') or tested for truth: the
    // code's own strings first, as they are what it compares with.
    const own = (n.v ?? []).filter((x) => kind === 'any' || typeof x === kind);
    const usual = own.length ? own[0] : kind === 'number' ? 1 : kind === 'boolean' ? true : (strings[0] ?? (kind === 'string' ? 'x' : 1));
    if (!conditions.some(([op]) => COMPARED.has(op) || op === 'truth' || op === 'len')) return usual;
    const met = meeting(conditions, usual, kind);
    if (met === undefined) possible = false;
    return met;
  };
  const MISSING = Symbol('missing');
  const used = (n) => !!n && !!(n.t || n.k || n.e || n.r);
  const top = Object.keys(shape.k).filter((k) => (prefix ? k.startsWith(prefix) : /^\d+$/.test(k)) && used(shape.k[k])).map((k) => Number(k.slice(prefix.length))).filter((i) => Number.isInteger(i));
  if (!top.length) return [];
  const n = Math.max(...top) + 1;
  const base = Array.from({ length: n }, (_, i) => { const v = used(shape.k[`${prefix}${i}`]) ? make(shape.k[`${prefix}${i}`], [i]) : undefined; return v === MISSING ? undefined : v; });
  if (!possible) return [];
  const out = [base];
  const set = (v, path, x) => {
    const c = structuredClone(v);
    let o = c;
    for (const k of path.slice(0, -1)) { if (o == null || typeof o !== 'object') return null; o = o[k]; }
    if (o == null || typeof o !== 'object') return null;
    if (x === MISSING) delete o[path.at(-1)]; else o[path.at(-1)] = x;
    return c;
  };
  // One leaf varied at a time, the variations most likely to take another branch first for every
  // leaf (missing, zero, empty), then the rest: a cap cuts the long tail, not whole leaves.
  const plainAlts = ({ kind, near = [] }) => {
    const by = near.flatMap((x) => (typeof x === 'number' ? [x, x + 1, x - 1] : [x]));
    return kind === 'number' ? [0, 2, ...by, ...numbers, MISSING] : kind === 'string' ? ['', ...by, ...strings.slice(1), MISSING] : kind === 'array' ? ['empty', 'two', MISSING]
      : kind === 'boolean' ? [false, MISSING] : kind === 'bytes' ? [{ $b: '' }, MISSING] : kind === 'object' ? [] : [MISSING, ...by, ...strings.slice(1), 0, true];
  };
  // (An object always has its fields: one that has nothing in it says so, it is not missing.)
  const altsOf = (leaf) => (leaf.kind === 'function' ? [[leaf.no], [leaf.no, leaf.yes], [leaf.fails], [leaf.fails, leaf.yes]] : [...(leaf.nothing ?? []), ...plainAlts(leaf)].filter((x) => x !== MISSING || !none || leaf.path.at(-2) !== '$o'));
  const varied = leaves.slice(0, PLACES), lists = varied.map((leaf) => ({ leaf, alts: altsOf(leaf) }));
  if (leaves.length > PLACES) cut?.(leaves.length);
  const seen = new Set([JSON.stringify(base)]);
  // Every text a value of its own (its key's name): with one string in every field, code that
  // reads the wrong field (the url where the path was meant) answers the same as code that does not.
  // (Not in a one-value round, and only for plain values: `set` clones them.)
  if (out.length < max && !hasSymbol(base)) {
    let distinct = base;
    const used = new Set();
    for (const leaf of varied) {
      if (leaf.kind !== 'string' && leaf.kind !== 'any') continue;
      const key = String(leaf.path.findLast((k) => typeof k === 'string' && k[0] !== '$') ?? `arg${leaf.path[0]}`);
      let name = key;
      for (let i = 2; used.has(name); i++) name = `${key}${i}`;
      used.add(name);
      distinct = set(distinct, leaf.path, name) ?? distinct;
    }
    const key = JSON.stringify(distinct);
    if (!seen.has(key) && out.length < max) { seen.add(key); out.push(distinct); }
  }
  // A value with one leaf changed (null: that leaf is not there).
  const changed = (v, leaf, x) => {
    if (leaf.kind !== 'array') return set(v, leaf.path, x);
    if (x === 'empty') return set(v, leaf.path, []);
    if (x !== 'two') return set(v, leaf.path, x);
    const cur = leaf.path.reduce((o, k) => o?.[k], v);
    return Array.isArray(cur) && cur.length ? set(v, leaf.path, [cur[0], structuredClone(cur[0])]) : null;
  };
  const push = (v) => { const key = v && JSON.stringify(v); if (v && !seen.has(key) && out.length < max) { seen.add(key); out.push(v); } };
  for (let r = 0; out.length < max && lists.some((l) => r < l.alts.length); r++) for (const { leaf, alts } of lists) if (r < alts.length) push(changed(base, leaf, alts[r]));
  // Then two at a time: code that goes wrong only when the list is empty and the card is refused.
  for (let sum = 0; out.length < max && sum < 4; sum++) for (let i = 0; i < lists.length; i++) for (let j = i + 1; j < lists.length; j++) for (let a = 0; a <= sum; a++) {
    if (out.length >= max || a >= lists[i].alts.length || sum - a >= lists[j].alts.length) continue;
    const v = changed(base, lists[i].leaf, lists[i].alts[a]);
    push(v && changed(v, lists[j].leaf, lists[j].alts[sum - a]));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Comparing the runs

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ASIDE = { private: 'their private fields', order: 'the order of their fields', kept: 'what its files keep to themselves', handed: 'what was handed to a library that is not there', waited: 'how long it waits' };
/** Of what stands aside in two answers (guests.js tidy), what is not the same: [in words]. */
export const besides = (a, b) => Object.keys(ASIDE).filter((k) => !same(a?.aside?.[k], b?.aside?.[k])).map((k) => ASIDE[k]);

/** The string keys of an object value, two levels deep. */
function keysOf(v, depth = 0) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || depth > 1) return [];
  return Object.keys(v).flatMap((k) => [k, ...keysOf(v[k], depth + 1)]);
}

/**
 * A few argument lists for one function of an object that is used in sequences. A parameter the
 * function never read (it is only compared, stored or passed on) still gets a value.
 */
export function fewValues(shape, arity, literals = [], { none = false } = {}) {
  const made = valuesFromShape(shape, literals, { max: 2, none });
  return (made.length ? made : [[]]).map((args) => Array.from({ length: Math.max(arity, args.length) }, (_, i) => args[i] ?? (shape?.k?.[i]?.t?.optional ? undefined : `value ${i + 1}`)));
}

/** Does a value lack something `whole` has (a field left out, an argument not given; with `none`, one that is null)? */
export function lacks(v, whole, none = false) {
  if (none && v === null) return whole !== null && whole !== undefined;
  if (whole && typeof whole === 'object' && typeof whole.$f === 'string') return false;
  if (whole === null || typeof whole !== 'object') return v === undefined && whole !== undefined;
  if (v === null || typeof v !== 'object') return v === undefined;
  return !Array.isArray(whole) && !Array.isArray(v) ? Object.keys(whole).some((k) => !(k in v) || lacks(v[k], whole[k], none)) : Array.isArray(whole) && Array.isArray(v) && whole.some((x, i) => i in v && lacks(v[i], x, none));
}

/** First-argument seeds for a function the repo never calls with literals: the change's own literals. */
export function seedsFor(literals, arity) {
  if (!arity) return [[]];
  return literals.map((l) => [l]);
}

/**
 * Inputs for an instance method: an instance made as the repo makes one, then the method called as
 * the repo calls it; each varied on its own (the method's inputs on the first instance, and the
 * instance's inputs with the first method call). Returns [{ args: { ctor, args }, mined }].
 */
export function methodInputs(ctorMined, callMined, literals = [], { max = 80, arity = 0 } = {}) {
  const ctors = inputsFor(ctorMined.length ? ctorMined : [[]], literals, { max: 16 });
  // A method of an object usually looks up what the object holds: its keys are likely arguments.
  const keys = [...new Set(ctorMined.flatMap((args) => args.flatMap((a) => keysOf(a))))];
  const lits = [...literals, ...keys];
  const seeds = callMined.length ? callMined : arity ? seedsFor(lits, arity) : [[]];
  const calls = inputsFor(seeds, lits, { max: Math.max(8, max - 16) });
  const out = [];
  const seen = new Set();
  const push = (c, m) => { const args = { ctor: c.args, args: m.args }; const k = encode(args); if (seen.has(k) || out.length >= max) return; seen.add(k); out.push({ args, mined: c.mined && m.mined && !!ctorMined.length && !!callMined.length }); };
  if (!ctors.length || !calls.length) return out;   // nothing to call it with yet: the probes that follow find out what it reads
  if (!callMined.length) for (const m of calls) m.mined = false;
  for (const m of calls) push(ctors[0], m);
  for (const c of ctors) push(c, calls[0]);
  return out;
}
/**
 * Calls the project's tests make, and the same with one of the plain values in the test another one (so a call gets
 * objects that are nearly the ones the test makes): [{ args: { $test, given, named, values }, mined }].
 */
export function testedInputs(made, literals = [], { max = 80 } = {}) {
  // What a plain value of a test is turned into: nothing in it, the same text in other cases or twice, a number beside
  // it, then what the code itself names.
  const others = (v) => {
    const own = literals.filter((x) => typeof x === typeof v), all = typeof v === 'string' ? ['', v.toLowerCase(), v.toUpperCase(), v + v, ...own] : typeof v === 'number' ? [v + 1, v - 1, 0, v * 2, ...own] : [!v];
    return [...new Set(all)].filter((x) => x !== v);
  };
  const out = made.map((args) => ({ args, mined: true })), seen = new Set(), turns = [];
  for (const args of made) {
    const { path, name } = args.$test;
    if (seen.has(`${path} ${name}`)) continue;
    seen.add(`${path} ${name}`);
    turns.push(args.values.flatMap((v, at) => others(v).map((x, i) => ({ i, args: { ...args, $test: { ...args.$test, turn: [at, x] } }, mined: false }))).sort((a, b) => a.i - b.i));
  }
  // One from each test in turn, so that none is left out.
  for (let i = 0; out.length < max && turns.some((t) => i < t.length); i++) for (const t of turns) if (i < t.length && out.length < max) out.push({ args: t[i].args, mined: false });
  return out;
}

const outcomeOf = (r) => (!r ? 'none' : r.timeout ? 'timeout' : r.ok ? 'value' : 'error');

/** How two calls with the same input differ (the kinds are compareRuns'), or null. */
function kindOf(b, h) {
  const ob = outcomeOf(b), oh = outcomeOf(h);
  if ((ob === 'timeout') !== (oh === 'timeout')) return 'longer';
  if (ob === 'value' && oh === 'value') return !same(b.value, h.value) ? 'value' : !same(b.printed, h.printed) ? 'printed' : !same(b.effects, h.effects) ? 'effects' : null;
  if (ob === 'value') return 'throws';
  if (oh === 'value') return 'stopped-throwing';
  // Both failed: what they had asked for by then still counts.
  if (ob === 'error' && oh === 'error') return !same(b.effects?.calls, h.effects?.calls) ? 'effects' : !same(b.error, h.error) || !same(b.printed, h.printed) || !same(b.effects, h.effects) ? 'otherwise' : null;
  return null;
}

const CHANCE = { $: 'chance' };
const listed = (all, is) => all.every((x) => x !== null && typeof x === 'object' && Array.isArray(x) === is);
const steady = (list) => list.every((x) => same(x, list[0]));
/**
 * What of the records of two versions is no chance: [of base, of head, was there any?]. Each version did the same several
 * times, each time with other random numbers: where its records part, that place is chance, and is taken out of both.
 */
export function withoutChance(base, head) {
  let any = false;
  const go = (bs, hs) => {
    const [b] = bs, [h] = hs, all = [...bs, ...hs], list = listed(all, true), keys = (x) => (list ? x.length : Object.keys(x));
    if (steady(bs) && steady(hs)) return [b, h];
    if ((list || listed(all, false)) && steady(bs.map(keys)) && steady(hs.map(keys))) {
      const to = list ? [[], []] : [{}, {}];
      for (const k of new Set([...Object.keys(b), ...Object.keys(h)])) {
        const [x, y] = k in b && k in h ? go(bs.map((r) => r[k]), hs.map((r) => r[k])) : [b[k], h[k]];
        if (k in b) to[0][k] = x;
        if (k in h) to[1][k] = y;
      }
      return to;
    }
    any = true;
    return [CHANCE, CHANCE];
  };
  return [...go(base, head), any];
}

/**
 * Compare one entry's results: of base and of head as many times as they were taken (each [result per input]). Every input ends in one of these, and
 * none without: [{ at, input, end, ... }]
 *   'same'        both versions did the same, and all of it could be compared
 *   'unseen'      no call of this function gave anything back, and nothing this one did was seen: there was nothing to compare
 *   'unread'      the same as far as it can be read, or not to be compared (`notWhole`); `what` names what cannot be read (a function, a
 *                 socket, too large a value, what the guest was kept from)
 *   'beside'      the same but for what is not for others to see, or only a library that is not there could tell; `what` names it (private fields, the order of
 *                 fields, what a file keeps to itself)
 *   'goesOn'      the same as far as it was waited for: something that the call began still went on. (Where the time ended the
 *                 wait, only the answers are compared: how far the rest had come is chance.)
 *   'failed'      both fail in the same way before the code asked for anything: that shows nothing
 *   'endless'     neither version came to an end in the time a call has
 *   'longer'      { base, head } one version came to an end in it, and the other did not: how long a call is waited for is our limit, and no
 *                 fault of the change. With both times (`took`, in seconds)
 *   'differs'     { kind, base, head, hard, second? }, see below
 *   'otherwise'   { base, head } both fail, and not in the same way
 *   'chance'      the same but for what one version does not do the same twice (chance, an order that is not fixed)
 *   'unsteady'    one version answers it now and fails on it then: that says nothing about the change
 *   'later'       the same, and something the call left for later failed on both
 *   'apart'       a test that gives the two versions different things: that says nothing about this function
 *   'away'        a test that does not come to this call, or with another value in it gives it the same: `once` when only in one version
 *   'unanswered'  a version had stopped before it came to this one
 * How they differ:
 *   kind 'value'  both returned, different values
 *        'throws' base returned, head throws
 *        'printed' both returned the same, but printed something different
 *        'effects' both answered and printed the same, but asked the functions they were given for
 *                  different things, sent something else out, or left different files, arguments or things that others can see behind
 *        'stopped-throwing' base threw, head returns (a fix or a loosened check: never hard)
 * `hard` is set only for a crash on an input the repo itself uses (a mined input).
 * Each input was called twice on the same objects; `second` says that the first time agreed.
 */
export function compareRuns({ inputs, base, head }) {
  const gave = [...base, ...head].some((run) => run.some((r) => r?.ok && r.value !== null && r.value?.$ !== 'undefined'));
  return inputs.map((given, at) => {
    const late = [...base, ...head].some((run) => [run?.[at], run?.[at]?.again].some((r) => r?.effects?.goesOn === 'time'));
    const all = (runs) => runs.map((run) => { const { ran, took, still, ...r } = run?.[at] ?? {}; return run?.[at] ? { ...r, ...(late ? { effects: undefined, printed: undefined, again: undefined } : {}) } : null; });
    const bs = all(base), hs = all(head), [b] = bs, input = b?.given ? { ...given, args: { ...given.args, given: b.given, named: b.named } } : given, row = { at, input };
    if ([...bs, ...hs].includes(null)) return { ...row, end: 'unanswered' };
    if (!steady(bs.map(outcomeOf)) || !steady(hs.map(outcomeOf))) return { ...row, end: 'unsteady' };
    const took = ([run]) => run[at].took, still = !gave && [...base, ...head].every((run) => run[at].still);
    return { ...row, ...endOf(...withoutChance(bs, hs), { given, late, still, took: [took(base), took(head)] }) };
  });
}

/** Was it kept from something? Then only what it had asked for `until` then is its own: its answer, and all it did after that, may come from the refusal. */
const isKept = (r) => r.until !== undefined;
/**
 * Do two answers say nothing about the change? One that something else wrote before, one that was kept from something, and two that
 * do not lack the same things (guests.js `lacks`): what is not the same in them may come from that.
 */
export const notWhole = (b, h) => !!(b.disturbed || h.disturbed) || isKept(b) || isKept(h) || !same(b.lacks ?? [], h.lacks ?? []);
/** Why one answer proves nothing by itself, in words; null when it is whole. */
export const partOf = (r) => (notWhole(r, {}) ? (r.lacks ?? []).map((x) => x.why).join(', ') : null);
const unreadIn = (b, h) => [...new Set([...b.unread ?? [], ...h.unread ?? []])];

/** Where one input ends (compareRuns), when `chance` was taken out of it. */
function endOf(b, h, chance, { given, late, still, took }) {
  if (b.away || h.away) return { end: 'away', once: !b.away || !h.away };
  if (!same(b.given, h.given) || !same(b.named, h.named)) return { end: 'apart' };
  if (isKept(b) && isKept(h) && !b.disturbed && !h.disturbed) {
    const [base, head] = [b, h].map((r) => ({ ...r, effects: { calls: (r.effects?.calls ?? []).slice(0, r.until) } }));
    if (!same(base.effects, head.effects)) return { end: 'differs', kind: 'effects', base, head, hard: false };
  }
  if (notWhole(b, h)) return { end: 'unread', what: unreadIn(b, h) };
  const first = kindOf(b, h), second = !first && b.again && h.again && !isKept(b.again) && !isKept(h.again) ? kindOf(b.again, h.again) : null, [kind, base, head] = first ? [first, b, h] : [second, b.again, h.again];
  if (kind === 'longer') return { end: 'longer', base: { ...base, took: took[0] }, head: { ...head, took: took[1] }, ...(second ? { second: true } : {}) };
  if (kind === 'otherwise') return { end: 'otherwise', base, head };
  if (kind) return { end: 'differs', kind, base, head, ...(second ? { second: true } : {}), hard: !second && !!given.mined && kind === 'throws' };
  if (b.timeout || b.again?.timeout) return { end: 'endless' };
  if (chance) return { end: 'chance' };
  if (late) return { end: 'goesOn' };
  if (!b.ok && !b.effects?.calls?.length) return { end: 'failed', base: b };
  if (b.effects?.goesOn || b.again?.effects?.goesOn) return { end: 'goesOn' };
  if (b.effects?.fails) return { end: 'later' };
  // (What was seen to be otherwise says more than what nobody can read.)
  const beside = besides(b, h), what = unreadIn(b, h);
  return beside.length ? { end: 'beside', what: beside } : what.length ? { end: 'unread', what } : { end: still ? 'unseen' : 'same' };
}

/**
 * What two versions handed to code of others in one call (guests.js `outward`), each as many times as it was taken: null when it is alike, else
 * the first that is not, in words. `free`: only what nobody takes the answer of. What is not the same twice on one version is chance.
 */
export function handedText(base, head, { free = false } = {}) {
  const says = (x) => (x ? `${x.what}(${clip((typeof x.with === 'string' ? x.with : `${x.with.v}…`).slice(1, -1))})` : 'nothing more');
  for (const of of [(r) => r, (r) => r?.again]) {   // (the first call, and the one after it with the same objects)
    const all = (tries) => tries.map((r) => (of(r)?.outward ?? []).filter((x) => !free || x.free)), [b, h] = withoutChance(all(base), all(head));
    // (Of records of another length on one version, nothing is known but that.)
    const at = Array.isArray(b) ? Array.from({ length: Math.max(b.length, h.length) }).findIndex((_, i) => !same(b[i], h[i])) : -1;
    if (at >= 0) return `${says(b[at])} before and ${says(h[at])} now`;
  }
  return null;
}

const clip = (s, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const NUMBERS = { NaN: 1, Infinity: 1, '-Infinity': 1, '-0': 1, '-0.0': 1, nan: 1, inf: 1, '-inf': 1 };   // those JSON has no word for
/** A short, readable rendering of a serialized value or argument list. */
export function show(v, n = 160) {
  const U = '\u0000undefined\u0000';
  const s = JSON.stringify(v, (k, x) => (x && typeof x === 'object' && x.$ in NUMBERS ? `\u0001${x.$}\u0001` : x && typeof x === 'object' && x.$ === 'more' ? `${x.v ?? ''}…` : x && typeof x === 'object' && x.$ === 'float' ? `\u0001${x.v}.0\u0001` : x && typeof x === 'object' && typeof x.$ === 'string' && 'v' in x ? x.gives ?? x.v : x && typeof x === 'object' && typeof x.$name === 'string' ? `\u0001${x.$name}\u0001` : x && typeof x === 'object' && x.$ === 'chance' ? '\u0001something by chance\u0001' : x && typeof x === 'object' && x.$ === 'nothing' ? '\u0001nothing at all\u0001' : x && typeof x === 'object' && x.$ === 'function' ? `\u0001a function${x.name ? ` ${x.name}()` : ''}\u0001` : x && typeof x === 'object' && '$o' in x ? x.$o : x && typeof x === 'object' && '$t' in x ? x.$t : x && typeof x === 'object' && typeof x.$is === 'string' ? `\u0001${x.$is.split(':')[1]}\u0001` : x && typeof x === 'object' && typeof x.$f === 'string' ? `\u0001${x.$f}() that ${x.a.map(answerText).join(', then ')}\u0001` : x === undefined || (x && typeof x === 'object' && (x.$u === 1 || (x.$ === 'undefined' && Object.keys(x).length === 1))) ? U : x));
  return clip((s ?? 'undefined').split(JSON.stringify(U)).join('undefined').replace(/"\\u0001(.*?)\\u0001"/g, (m, t) => t.replace(/\\(["\\])/g, '$1')), n);
}
/** What a given function does when it is called, in words. */
function answerText(x) {
  const v = x && typeof x === 'object' && '$later' in x ? x.$later : x;
  return v && typeof v === 'object' && v.$throw === 1 ? 'fails' : v === false || v === null ? 'says no' : v === true ? 'says yes' : `answers ${show(v, 60)}`;
}
const errorText = (e) => `${e?.of ? `${e.of}, ` : ''}${e?.name ?? 'an error'}: ${clip(e?.message || (e?.with === undefined ? '' : show(e.with)), 120)}`;
export function outcomeText(r) {
  if (!r) return 'did not run';
  if (isKept(r)) return 'was kept from going on here';
  if (r.timeout) return `did not finish in ${r.timeout} s`;
  if (r.value?.$ === 'exit') return `ended the program with ${r.value.code}`;
  if (!r.ok) return `threw ${errorText(r.error)}`;
  return `returned ${show(r.value)}`;
}
/** How long a call took on two versions of which one did not come to its end, in words. */
export const timesText = (...both) => both.map((r, i) => `${['before', 'now'][i]} ${r.timeout ? `longer than ${r.timeout} s, not waited for any longer` : `${r.took} s`}`).join(', ');
const isCut = (x) => x !== null && typeof x === 'object' && x.$ === 'more';
/**
 * Where two serialized values first differ: { path, a, b } (path like .response.headers[0]), or null. `beyond`: they part
 * where the value was cut (value.js); then it says in words what is not the same.
 */
export function firstDiff(a, b, path = '') {
  if (same(a, b)) return null;
  const obj = (x) => x && typeof x === 'object';
  if (isCut(a) && isCut(b)) return typeof a.v === 'string' && a.v !== b.v ? { path, a: a.v, b: b.v } : { path, a, b, beyond: a.v === undefined ? 'what lies further in than is kept' : `the text after its first ${a.v.length} letters` };
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if ((isCut(a[i]) || isCut(b[i])) && !same(a[i], b[i]) && (i === a.length - 1 || i === b.length - 1)) return { path, a: a[i], b: b[i], beyond: `the entries after the first ${i}` };
      const d = firstDiff(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return { path, a, b };
  }
  if (obj(a) && obj(b) && !Array.isArray(a) && !Array.isArray(b) && a.$ === b.$) {
    // (In a value with a mark, what it holds comes before what is told about it.)
    for (const k of [...new Set([...'$' in a && 'v' in a ? ['v'] : [], ...[...Object.keys(a), ...Object.keys(b)].sort()])]) {
      if (k === '…') { if (!same(a[k], b[k])) return { path, a: a[k], b: b[k], beyond: `the fields after the first ${Object.keys(a).length - 1}` }; continue; }
      if (!(k in a) || !(k in b)) return { path: `${path}.${k}`, a: k in a ? a[k] : { $: 'undefined' }, b: k in b ? b[k] : { $: 'undefined' } };
      const d = firstDiff(a[k], b[k], '$' in a && ['v', 'with', 'gives'].includes(k) ? path : `${path}.${k}`);
      if (d) return d;
    }
  }
  return { path, a, b };
}

/** A value difference in words: where the answers part, and what each side has there. */
export function differenceText(base, head) {
  const d = firstDiff(base, head);
  if (!d) return null;
  if (d.beyond) return `${d.path ? `at ${d.path} ` : ''}${d.beyond} ${/^the (?:entries|fields)/.test(d.beyond) ? 'are' : 'is'} not the same now`;
  // Two long texts (a written file, a rendered document): the part around where they first part.
  if (typeof d.a === 'string' && typeof d.b === 'string' && Math.max(d.a.length, d.b.length) > 100) {
    let i = 0;
    while (i < d.a.length && d.a[i] === d.b[i]) i++;
    const from = Math.max(0, i - 40);
    const cut = (s) => `${from ? '…' : ''}${s.slice(from, i + 60)}${s.length > i + 60 ? '…' : ''}`;
    return `${d.path ? `at ${d.path} ` : ''}it had ${show(cut(d.a), 140)} before and has ${show(cut(d.b), 140)} now`;
  }
  // (The same in it, and made by another class.)
  const [a, b] = [d.a, d.b].map((x) => show(x, 120)), kind = (x) => (x === null || typeof x !== 'object' ? typeof x : Array.isArray(x) ? 'a list' : String(x.$ ?? 'an object'));
  if (a === b) return `${d.path ? `at ${d.path} ` : ''}it was ${kind(d.a)} before and is ${kind(d.b)} now, with ${a} in it`;
  return `${d.path ? `at ${d.path} ` : ''}it had ${a} before and has ${b} now`;
}

const times = (n) => (n === 0 ? 'not at all' : n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** What two runs asked of the functions they were given, in words: how often first, then with what. */
function callsText(base = [], head = []) {
  const count = (l, name) => l.filter((c) => c.call === name).length;
  for (const name of new Set([...base, ...head].map((c) => c.call))) {
    const b = count(base, name), h = count(head, name);
    if (b !== h) return `it called ${name}() ${times(b)} before and calls it ${times(h)} now`;
  }
  const i = base.findIndex((c, j) => !same(c, head[j]));
  if (i < 0) return null;
  const [was, now] = [base, head].map((l) => show(l[i].with, 120)), n = base.slice(0, i + 1).filter((c) => c.call === base[i].call).length;
  if (base[i].call === head[i].call && was === now) return `call ${n} of ${base[i].call}() was given something else: ${differenceText(base[i].with, head[i].with)}`;
  return base[i].call === head[i].call ? `call ${n} of ${base[i].call}() was given ${was} before and is given ${now} now`
    : `it called ${base[i].call}() before ${head[i].call}(), and now the other way round`;
}

/** What two calls did beyond their answers (functions called, files written, arguments and things others can see changed), in words. */
export function effectsText(base, head) {
  if (!same(base?.calls ?? [], head?.calls ?? [])) return callsText(base?.calls, head?.calls);
  const files = differenceText(base?.files ?? {}, head?.files ?? {});
  if (files) return `in the files it wrote, ${files}`;
  if (!same(base?.exit, head?.exit)) return `it left the program to end with ${show(base?.exit ?? 0)} before and leaves it to end with ${show(head?.exit ?? 0)} now`;
  // What came later: an error nobody catches, its answer turned into another one, something that goes on.
  if (!same(base?.fails, head?.fails)) return ((b, h) => (!h ? `something it left for later failed before (${errorText(b)}) and does not now` : !b ? `something it leaves for later fails now, with nobody to catch it: ${errorText(h)}` : `something it leaves for later failed with ${errorText(b)} before and with ${errorText(h)} now`))(base?.fails?.[0], head?.fails?.[0]);
  if (!same(base?.after, head?.after)) return base?.after === undefined || head?.after === undefined ? `its answer ${head?.after === undefined ? 'was filled in later before, and is not now' : 'is another one a little later now, and was not before'}` : `later, in its answer, ${differenceText(base.after, head.after)}`;
  if (!same(base?.goesOn, head?.goesOn)) return head?.goesOn ? 'something it begins still goes on after it now, and did not before' : 'something it began still went on after it before, and does not now';
  // What it left in the world: a field of another file's object, a name of the whole program.
  const world = [base?.world ?? {}, head?.world ?? {}], name = Object.keys({ ...world[0], ...world[1] }).sort().find((k) => !same(world[0][k], world[1][k]));
  if (name !== undefined) {
    const [, file, what] = /^(.+): (.+)$/.exec(name) ?? [, null, name], at = (path = '') => `${what}${path}${file ? ` in ${file}` : ''}`;
    if (!world.every((w) => name in w)) return name in world[1] ? `it changes ${at()} now, to ${show(world[1][name], 120)}, and did not before` : `it changed ${at()} before, to ${show(world[0][name], 120)}, and does not now`;
    const d = firstDiff(world[0][name], world[1][name]);
    return `it left ${at(d.path)} at ${show(d.a, 120)} before and leaves it at ${show(d.b, 120)} now`;
  }
  // The object whose method it is (guests.js `self`), or one it was given, changed: which field, and what it holds after the call.
  const own = firstDiff(base?.self ?? null, head?.self ?? null);
  if (own) return own.beyond ? `it left its object otherwise than before: ${own.beyond}` : `it left ${own.path.replace(/^\./, '') || 'something'} of its object at ${show(own.a, 120)} before and leaves it at ${show(own.b, 120)} now`;
  const left = firstDiff(base?.args ?? [], head?.args ?? []);
  const [, i, field] = /^\[(\d+)\]\.?(.*)$/.exec(left?.path ?? '') ?? [];
  if (left?.beyond) return `it left argument ${Number(i ?? 0) + 1} otherwise than before: ${left.beyond}${field ? ` of .${field}` : ''}`;
  return i === undefined ? null : `it left ${field ? `.${field} of argument ${Number(i) + 1}` : `argument ${Number(i) + 1}`} at ${show(left.a, 120)} before and leaves it at ${show(left.b, 120)} now`;
}

/** Do two versions do the same in a step? How a call that fails on both says so does not matter. */
export const sameStep = (a, b) => same({ ...a, error: a.error !== undefined, idle: 0 }, { ...b, error: b?.error !== undefined, idle: 0 });

/**
 * Two records of the same sequence (play.cjs): the steps up to the first one that differs, and what
 * differs there, in words. Null when they agree.
 */
export function sequenceText(base, head) {
  const at = base.findIndex((s, i) => !sameStep(s, head[i]));
  if (at < 0) return null;
  const b = base[at], h = head[at] ?? {};
  // 'use#2' is the second thing it gave to use(): say so.
  const named = (call) => { const [, to, n] = /^(.+)#(\d+)/.exec(call) ?? []; return to ? `the function it gives to ${to}() as argument ${n}, called with ` : call === '()' ? 'the function it answers, called with ' : call; };
  const steps = base.slice(0, at + 1).map((s) => `${named(s.call)}(${s.given.map((x) => show(x, 60)).join(', ')})`).join(', then ');
  const answer = (r) => (r.error !== undefined ? `failed: ${clip(r.error?.message || errorText(r.error), 100)}` : r.timeout ? 'did not finish' : `answered ${show(r.value, 100)}`);
  const state = firstDiff(b.state, h.state);
  const where = !same(b.asked, h.asked) ? callsText(b.asked, h.asked)
    : answer(b) !== answer(h) ? `the last one ${answer(b)} before and ${answer(h)} now`
      : state ? `after it, ${state.path.replace(/^\./, '') || 'the state'} is ${show(state.b, 100)} and was ${show(state.a, 100)} before` : 'they part here';
  return { steps, where };
}

/** What two runs printed, in words: the first line that differs. */
export function printedText(base = '', head = '') {
  const [a, b] = [base, head].map((x) => (typeof x === 'string' ? x : x.v).split('\n'));
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return `line ${i + 1} of what it prints was ${show(a[i] ?? '(nothing)', 120)} and is ${show(b[i] ?? '(nothing)', 120)} now`;
  }
  return `what it prints is not the same after its first ${a.join('\n').length} letters`;
}

/** Arguments as they are written; the last ones that are not given are not. */
const argsText = (args) => args.slice(0, args.findLastIndex((a) => a !== undefined) + 1).map((a) => show(a, 80)).join(', ');
export const callText = (name, args) => (args?.$test
  ? `${name}(${[...args.given.map((a) => show(a, 80)), ...Object.entries(args.named).map(([k, v]) => `${k}=${show(v, 80)}`)].join(', ')}), ${args.$test.turn ? 'nearly ' : ''}as ${args.$test.name} calls it${args.$test.turn ? ` (with ${show(args.$test.turn[1], 60)} for ${show(args.values[args.$test.turn[0]], 60)})` : ''}`
  : Array.isArray(args)
  ? `${name}(${argsText(args)})`
  : `new ${name.slice(0, name.lastIndexOf('.'))}(${argsText(args.ctor)}).${name.slice(name.lastIndexOf('.') + 1)}(${argsText(args.args)})`);
