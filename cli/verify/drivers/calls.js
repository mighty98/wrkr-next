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
export const SKIP_DIR = /(?:^|\/)(?:node_modules|dist|build|coverage|vendor|out|\.next|\.nuxt|\.output)\//;
const TESTISH = /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|tests?|spec|specs|e2e|fixtures?|playwright)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$/;

/** A source file whose functions can be called (not a test, declaration, bundle or build output). */
export const isCallable = (p) => CODE.test(p) && !/\.d\.[cm]?ts$/.test(p) && !/\.min\.js$/.test(p) && !SKIP_DIR.test(p) && !TESTISH.test(p);
export const isSearchable = (p) => CODE.test(p) && !/\.d\.[cm]?ts$/.test(p) && !/\.min\.js$/.test(p) && !SKIP_DIR.test(p);

// ---------------------------------------------------------------------------------------------
// The diff

const STRING = /(['"])((?:\\.|(?!\1)[^\\\n]){1,60})\1/g;
const NUMBER = /(?<![\w.$])-?\d+(?:\.\d+)?(?![\w.])/g;

/** String and number literals written in a line of code. */
export function literalsIn(text) {
  const out = [];
  for (const m of String(text).matchAll(STRING)) out.push(m[2].replace(/\\(.)/g, '$1'));
  for (const m of String(text).replace(STRING, ' ').matchAll(NUMBER)) out.push(Number(m[0]));
  return out;
}

/** Changed line ranges of one file from a zero-context diff, both sides, and the literals the changed lines use. */
export function changedRanges(diff) {
  const head = [], base = [], hunks = [], literals = new Set(), words = new Set();
  for (const line of String(diff ?? '').split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      const bs = Number(m[1]), bc = m[2] === undefined ? 1 : Number(m[2]);
      const hs = Number(m[3]), hc = m[4] === undefined ? 1 : Number(m[4]);
      hunks.push({ base: [bs, bc], head: [hs, hc] });
      // A side with no lines (a pure deletion or insertion) is the gap between two lines.
      head.push(hc ? [hs, hs + hc - 1] : [hs, hs + 1]);
      base.push(bc ? [bs, bs + bc - 1] : [bs, bs + 1]);
      continue;
    }
    if (/^(?:\+\+\+|---) /.test(line)) continue;
    if (line[0] === '+' || line[0] === '-') {
      const code = line.slice(1).trim();
      if (/^(?:\/\/|\*|\/\*|# )/.test(code)) continue;
      for (const l of literalsIn(code)) literals.add(l);
      for (const w of code.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []) words.add(w);
    }
  }
  return { head, base, hunks, literals: [...literals].slice(0, 12), words };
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

const plainOf = (ts, n) => (ts.isParenthesizedExpression(n) ? plainOf(ts, n.expression) : n);
const isModuleExports = (ts, n) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'module' && n.name.text === 'exports';
const isExportsObject = (ts, n) => (ts.isIdentifier(n) && n.text === 'exports') || isModuleExports(ts, n);

/**
 * Every function of a module that has a name of its own, however deep it stands: [{ name, from, to }], places as
 * [line, column] from 1 and 0; `name` leads through the functions and classes around it. A function without a name
 * belongs to the one around it. `code` are the lines that hold more than comments and brackets.
 */
export function functionsOf(ts, text, fileName) {
  const sf = parse(ts, text, fileName), out = [], code = new Set(), times = new Map();
  const at = (pos) => { const { line, character } = sf.getLineAndCharacterOfPosition(pos); return [line + 1, character]; };
  const nameOf = (n) => {
    const p = n.parent;
    if (n.name) return propName(ts, n);
    if (ts.isConstructorDeclaration(n)) return 'constructor';
    if ((ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.initializer === n) return propName(ts, p);
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === n) return p.left.getText(sf);
    return ts.isExportAssignment(p) || hasMod(ts, n, ts.SyntaxKind.DefaultKeyword) ? 'default' : null;
  };
  const walk = (n, inside) => {
    let own = inside;
    if (!n.getChildCount(sf)) { if (n.end > n.getStart(sf) && !(n.kind >= ts.SyntaxKind.FirstPunctuation && n.kind <= ts.SyntaxKind.LastPunctuation)) for (let l = at(n.getStart(sf))[0], last = at(n.end)[0]; l <= last; l++) code.add(l); }
    const isFunction = ts.isFunctionLike(n) && n.body, name = isFunction || ts.isClassLike(n) ? nameOf(n) : null;
    if (name) {
      own = [...inside, name];
      if (isFunction) {
        // (two of one name in one place: told apart by their order)
        const full = own.join(' > '), k = (times.get(full) ?? 0) + 1;
        times.set(full, k);
        out.push({ name: k > 1 ? `${full} (${k})` : full, from: at(n.getStart(sf)), to: at(n.end) });
      }
    }
    for (const c of n.getChildren(sf)) walk(c, own);
  };
  walk(sf, []);
  return { functions: out, code };
}

/**
 * The callables of one module and the paths its exports reach them by. A path is the property chain
 * from the loaded module object: ['parse'] is mod.parse, [] is the module itself (module.exports = fn),
 * ['default'] an ES default export, ['utils', 'parse'] a member of an exported object.
 * Returns { sf, callables: Map(id -> { id, range, refs, line }), exported: [{ path, id }], topNames: Map(name -> range) }.
 */
export function scanModule(ts, text, fileName) {
  const sf = parse(ts, text, fileName);
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const rangeOf = (n) => [lineOf(n.getStart(sf)), lineOf(n.end)];
  const callables = new Map();
  const objects = new Map(); // local object name -> Map(key -> callable id)
  const classes = new Map(); // local class name -> Map(instance method -> callable id)
  const topNames = new Map(); // top-level non-function declarations (constants a function may read)
  const exported = [];
  const arityOf = (node) => { const fn = ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node) ? node.initializer : node; return fn?.parameters?.length ?? 0; };
  const add = (id, node) => { callables.set(id, { id, range: rangeOf(node), refs: refsIn(ts, node), line: lineOf(node.getStart(sf)), arity: arityOf(node) }); return id; };

  const objectMembers = (prefix, lit) => {
    const keys = new Map();
    for (const p of lit.properties) {
      const k = propName(ts, p);
      if (k == null) continue;
      if (ts.isMethodDeclaration(p) || (ts.isPropertyAssignment(p) && isFnNode(ts, p.initializer))) keys.set(k, add(`${prefix}.${k}`, p));
      else if (ts.isPropertyAssignment(p) && ts.isClassExpression(p.initializer)) keys.set(k, classOf(k, p.initializer));
      else if (ts.isShorthandPropertyAssignment(p)) keys.set(k, p.name.text);
      else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.initializer)) keys.set(k, p.initializer.text);
    }
    return keys;
  };
  const classMembers = (name, node) => {
    const keys = new Map();
    const inst = new Map();
    for (const m of node.members) {
      const k = propName(ts, m);
      if (k == null || !(ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m) && isFnNode(ts, m.initializer))) continue;
      // Static members can be called from the class; instance members only count as changed code
      // that a static member or an exported function may reach.
      if (hasMod(ts, m, ts.SyntaxKind.StaticKeyword)) keys.set(k, add(`${name}.${k}`, m));
      else if (!k.startsWith('#') && !(ts.isPrivateIdentifier?.(m.name))) inst.set(k, add(`${name}#${k}`, m));
      else add(`${name}#${k}`, m);
    }
    objects.set(name, keys);
    classes.set(name, inst);
  };
  // A class that is given out where it is written: by its own name, else by the one it is given out as.
  const classOf = (as, node) => { const name = node.name?.text ?? as, id = classes.has(name) ? `exports.${as}` : name; classMembers(id, node); return id; };
  // An exported name: a callable, or an object whose callable members are each reachable.
  const exportLocal = (path, local) => {
    if (callables.has(local)) exported.push({ path, id: local });
    const members = objects.get(local);
    if (members) for (const [k, id] of members) exportLocal([...path, k], id);
    // A class: its instance methods, called on an instance made the way the repo makes one.
    const inst = classes.get(local);
    if (inst) for (const [k, id] of inst) exported.push({ path, id, method: k, cls: local });
  };

  // First pass: declarations.
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) add(st.name.text, st);
    else if (ts.isClassDeclaration(st) && st.name) classMembers(st.name.text, st);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const init = d.initializer;
        if (isFnNode(ts, init)) add(d.name.text, d);
        else if (init && ts.isObjectLiteralExpression(init)) { objects.set(d.name.text, objectMembers(d.name.text, init)); topNames.set(d.name.text, rangeOf(d)); }
        else if (init && ts.isClassExpression(init)) classMembers(d.name.text, init);
        else topNames.set(d.name.text, rangeOf(d));
      }
    }
  }
  // Second pass: exports.
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name && hasMod(ts, st, ts.SyntaxKind.ExportKeyword)) {
      exportLocal(hasMod(ts, st, ts.SyntaxKind.DefaultKeyword) ? ['default'] : [st.name.text], st.name.text);
    } else if (ts.isVariableStatement(st) && hasMod(ts, st, ts.SyntaxKind.ExportKeyword)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) exportLocal([d.name.text], d.name.text);
    } else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const e of st.exportClause.elements) exportLocal([e.name.text], (e.propertyName ?? e.name).text);
    } else if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) {
      exportLocal(['default'], st.expression.text);
    } else if (ts.isExportAssignment(st) && ts.isClassExpression(plainOf(ts, st.expression))) {
      exportLocal(['default'], classOf('default', plainOf(ts, st.expression)));
    } else if (ts.isClassDeclaration(st) && !st.name) {
      exportLocal(['default'], classOf('default', st));
    } else if (ts.isExportAssignment(st) && isFnNode(ts, st.expression)) {
      exported.push({ path: ['default'], id: add('default', st.expression) });
    } else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = st.expression;
      if (isModuleExports(ts, left)) {
        if (ts.isIdentifier(right)) exportLocal([], right.text);
        else if (ts.isClassExpression(right)) exportLocal([], classOf('exports', right));
        else if (isFnNode(ts, right)) exported.push({ path: [], id: add('module.exports', right) });
        else if (ts.isObjectLiteralExpression(right)) for (const [k, local] of objectMembers('module.exports', right)) exportLocal([k], local);
      } else if (ts.isPropertyAccessExpression(left) && isExportsObject(ts, left.expression)) {
        const k = left.name.text;
        if (ts.isIdentifier(right)) exportLocal([k], right.text);
        else if (ts.isClassExpression(right)) exportLocal([k], classOf(k, right));
        else if (isFnNode(ts, right)) exported.push({ path: [k], id: add(`exports.${k}`, right) });
      }
    }
  }
  return { sf, callables, exported, topNames, classes };
}

/**
 * The exports a change reaches: an exported callable whose own lines changed, or one that calls
 * (within the module, up to `depth` calls deep) a callable or reads a top-level constant whose
 * lines changed. Returns [{ path, id, line, via: [changed ids] }].
 */
export function changedEntries(scan, ranges, { depth = 3 } = {}) {
  const { callables, exported, topNames } = scan;
  const changed = new Set([...callables.values()].filter((c) => overlaps(c.range, ranges)).map((c) => c.id));
  const changedNames = new Set([...topNames].filter(([, r]) => overlaps(r, ranges)).map(([n]) => n));
  // A callable that reads a changed constant changed too.
  for (const c of callables.values()) if ([...changedNames].some((n) => c.refs.has(n))) changed.add(c.id);
  if (!changed.size) return [];
  // An instance method is reached by its bare name (this.m(), x.m()); anything else by its id.
  const refersTo = (c, id) => (id.includes('#') ? c.refs.has(id.split('#')[1]) : c.refs.has(id));
  const reach = (id, seen = new Set(), d = 0) => {
    if (changed.has(id)) return [id];
    if (d >= depth || seen.has(id)) return [];
    seen.add(id);
    const c = callables.get(id);
    if (!c) return [];
    const via = [];
    for (const other of callables.values()) if (other.id !== id && refersTo(c, other.id)) via.push(...reach(other.id, seen, d + 1));
    return via;
  };
  const out = [];
  const seenPath = new Set();
  for (const e of exported) {
    const key = JSON.stringify([e.path, e.method ?? null]);
    if (seenPath.has(key)) continue;
    const via = [...new Set(reach(e.id))];
    if (!via.length) continue;
    seenPath.add(key);
    out.push({ path: e.path, id: e.id, line: callables.get(e.id)?.line ?? null, range: callables.get(e.id)?.range ?? null, arity: callables.get(e.id)?.arity ?? 0, via, ...(e.method ? { method: e.method, cls: e.cls } : {}), ...(e.owner ? { owner: e.owner } : {}) });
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
    const alt = [undefined, null];
    if (typeof v === 'string') {
      alt.push('', ...literals.filter((l) => typeof l === 'string' && l !== v));
      // Names, keys and headers are often matched by case: the same word in other cases.
      if (/[a-z]/i.test(v) && v.length <= 60) alt.push(v.toUpperCase(), v.toLowerCase(), v.toLowerCase().replace(/(^|[-_\s])([a-z])/g, (m, a, b) => a + b.toUpperCase()));
    }
    else if (typeof v === 'number') alt.push(0, v + 1, v - 1, ...literals.filter((l) => typeof l === 'number' && l !== v));
    else if (typeof v === 'boolean') alt.push(!v);
    else if (Array.isArray(v)) alt.push([]);
    else if (v && typeof v === 'object') alt.push({});
    return alt;
  };
  for (const args of originals) {
    for (let i = 0; i < Math.min(args.length, 4); i++) {
      const v = args[i];
      for (const alt of swaps(v)) push(args.map((a, j) => (j === i ? alt : a)), false);
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const k of Object.keys(v).filter((x) => x[0] !== '$').slice(0, 10)) {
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
export function valuesFromShape(shape, literals = [], { prefix = '', max = 32, falsy = false, none = false } = {}) {
  if (!shape?.k) return [];
  const strings = [...new Set(literals.filter((l) => typeof l === 'string' && l.length <= 40))].slice(0, 6);
  const numbers = [...new Set(literals.filter((l) => typeof l === 'number'))].slice(0, 4);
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
  const lists = leaves.slice(0, 32).map((leaf) => ({ leaf, alts: altsOf(leaf) }));
  const seen = new Set([JSON.stringify(base)]);
  // Every text a value of its own (its key's name): with one string in every field, code that
  // reads the wrong field (the url where the path was meant) answers the same as code that does not.
  // (Not in a one-value round, and only for plain values: `set` clones them.)
  if (out.length < max && !hasSymbol(base)) {
    let distinct = base;
    const used = new Set();
    for (const leaf of leaves.slice(0, 32)) {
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
  return literals.slice(0, 10).map((l) => [l]);
}

/**
 * Inputs for an instance method: an instance made as the repo makes one, then the method called as
 * the repo calls it; each varied on its own (the method's inputs on the first instance, and the
 * instance's inputs with the first method call). Returns [{ args: { ctor, args }, mined }].
 */
export function methodInputs(ctorMined, callMined, literals = [], { max = 80, arity = 0 } = {}) {
  const ctors = inputsFor(ctorMined.length ? ctorMined : [[]], literals, { max: 16 });
  // A method of an object usually looks up what the object holds: its keys are likely arguments.
  const keys = [...new Set(ctorMined.flatMap((args) => args.flatMap((a) => keysOf(a))))].slice(0, 12);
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
    return [...new Set(all)].filter((x) => x !== v).slice(0, 8);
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

/** How a call ended. */
export const outcomeOf = (r) => (!r ? 'none' : r.timeout ? 'timeout' : r.ok ? 'value' : 'error');

/** How two calls with the same input differ (the kinds are compareRuns'), or null. */
function kindOf(b, h) {
  const ob = outcomeOf(b), oh = outcomeOf(h);
  if (ob === 'value' && oh === 'value') return !same(b.value, h.value) ? 'value' : (b.printed ?? '') !== (h.printed ?? '') ? 'printed' : !same(b.effects ?? null, h.effects ?? null) ? 'effects' : null;
  if (ob === 'value' && oh === 'error') return 'throws';
  if (ob === 'value' && oh === 'timeout') return 'hangs';
  if (ob === 'error' && oh === 'value') return 'stopped-throwing';
  // Both failed: what they had asked for by then still counts.
  return ob === 'error' && oh === 'error' && !same(b.effects?.calls ?? null, h.effects?.calls ?? null) ? 'effects' : null;
}

/**
 * Compare one entry's results: base twice, head twice (each [result per input]). An input counts
 * only when both runs of each side agree (a value that differs between two runs of the same code,
 * a clock or a random id, says nothing about the change). Returns [{ input, kind, base, head, hard }]:
 *   kind 'value'  both returned, different values
 *        'throws' base returned, head throws
 *        'hangs'  base returned, head did not finish
 *        'printed' both returned the same, but printed something different
 *        'effects' both answered and printed the same, but asked the functions they were given for
 *                  different things, or left different files or arguments behind
 *        'stopped-throwing' base threw, head returns (a fix or a loosened check: never hard)
 * `hard` is set only for a crash or hang on an input the repo itself uses (a mined input).
 * Each input was called twice on the same objects; `second` says that the first time agreed.
 */
export function compareRuns({ inputs, base: [b1, b2], head: [h1, h2] }) {
  const out = [];
  for (let i = 0; i < inputs.length; i++) {
    const b = b1?.[i], h = h1?.[i];
    if (!b || !h) continue;
    if (!same(b, b2?.[i]) || !same(h, h2?.[i])) continue;
    // (A test that gives the two versions different things says nothing about this function.)
    if (!same(b.given, h.given) || !same(b.named, h.named)) continue;
    const kind = kindOf(b, h), input = b.given ? { ...inputs[i], args: { ...inputs[i].args, given: b.given, named: b.named } } : inputs[i];
    const second = !kind && b.again && h.again ? kindOf(b.again, h.again) : null;
    if (kind) out.push({ at: i, input, kind, base: b, head: h, hard: inputs[i].mined && (kind === 'throws' || kind === 'hangs') });
    else if (second) out.push({ at: i, input, kind: second, base: b.again, head: h.again, second: true, hard: false });
  }
  return out;
}

const clip = (s, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A short, readable rendering of a serialized value or argument list. */
export function show(v, n = 160) {
  const U = '\u0000undefined\u0000';
  const s = JSON.stringify(v, (k, x) => (x && typeof x === 'object' && typeof x.$ === 'string' && 'v' in x ? x.v : x && typeof x === 'object' && '$o' in x ? x.$o : x && typeof x === 'object' && '$t' in x ? x.$t : x && typeof x === 'object' && typeof x.$is === 'string' ? `\u0001${x.$is.split(':')[1]}\u0001` : x && typeof x === 'object' && typeof x.$f === 'string' ? `\u0001${x.$f}() that ${x.a.map(answerText).join(', then ')}\u0001` : x === undefined || (x && typeof x === 'object' && (x.$u === 1 || (x.$ === 'undefined' && Object.keys(x).length === 1))) ? U : x));
  return clip((s ?? 'undefined').split(JSON.stringify(U)).join('undefined').replace(/"\\u0001(.*?)\\u0001"/g, (m, t) => t.replace(/\\(["\\])/g, '$1')), n);
}
/** What a given function does when it is called, in words. */
function answerText(x) {
  const v = x && typeof x === 'object' && '$later' in x ? x.$later : x;
  return v && typeof v === 'object' && v.$throw === 1 ? 'fails' : v === false || v === null ? 'says no' : v === true ? 'says yes' : `answers ${show(v, 60)}`;
}
export function outcomeText(r) {
  if (!r) return 'did not run';
  if (r.timeout) return 'did not finish';
  if (!r.ok) return `threw ${r.error?.name ?? 'an error'}: ${clip(String(r.error?.message ?? ''), 120)}`;
  return `returned ${show(r.value)}`;
}
/** Where two serialized values first differ: { path, a, b } (path like .response.headers[0]), or null. */
export function firstDiff(a, b, path = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  const obj = (x) => x && typeof x === 'object';
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = firstDiff(a[i], b[i], `${path}[${i}]`); if (d) return d; }
    return { path, a, b };
  }
  if (obj(a) && obj(b) && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (!(k in a) || !(k in b)) return { path: `${path}.${k}`, a: k in a ? a[k] : { $: 'undefined' }, b: k in b ? b[k] : { $: 'undefined' } };
      const d = firstDiff(a[k], b[k], k === 'v' && '$' in a ? path : `${path}.${k}`);
      if (d) return d;
    }
  }
  return { path, a, b };
}

/** A value difference in words: where the answers part, and what each side has there. */
export function differenceText(base, head) {
  const d = firstDiff(base, head);
  if (!d) return null;
  // Two long texts (a written file, a rendered document): the part around where they first part.
  if (typeof d.a === 'string' && typeof d.b === 'string' && Math.max(d.a.length, d.b.length) > 100) {
    let i = 0;
    while (i < d.a.length && d.a[i] === d.b[i]) i++;
    const from = Math.max(0, i - 40);
    const cut = (s) => `${from ? '…' : ''}${s.slice(from, i + 60)}${s.length > i + 60 ? '…' : ''}`;
    return `${d.path ? `at ${d.path} ` : ''}it had ${show(cut(d.a), 140)} before and has ${show(cut(d.b), 140)} now`;
  }
  return `${d.path ? `at ${d.path} ` : ''}it had ${show(d.a, 120)} before and has ${show(d.b, 120)} now`;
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
  return base[i].call === head[i].call ? `call ${i + 1} of ${base[i].call}() was given ${show(base[i].with, 120)} before and is given ${show(head[i].with, 120)} now`
    : `it called ${base[i].call}() before ${head[i].call}(), and now the other way round`;
}

/** What two calls did beyond their answers (functions called, files written, arguments changed), in words. */
export function effectsText(base, head) {
  if (!same(base?.calls ?? [], head?.calls ?? [])) return callsText(base?.calls, head?.calls);
  const files = differenceText(base?.files ?? {}, head?.files ?? {});
  if (files) return `in the files it wrote, ${files}`;
  // An object it was given, changed: which field, and what it holds after the call.
  const left = firstDiff(base?.args ?? [], head?.args ?? []);
  const [, i, field] = /^\[(\d+)\]\.?(.*)$/.exec(left?.path ?? '') ?? [];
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
  const answer = (r) => (r.error !== undefined ? `failed: ${clip(String(r.error?.message ?? r.error), 100)}` : r.timeout ? 'did not finish' : `answered ${show(r.value, 100)}`);
  const state = firstDiff(b.state, h.state);
  const where = !same(b.asked, h.asked) ? callsText(b.asked, h.asked)
    : answer(b) !== answer(h) ? `the last one ${answer(b)} before and ${answer(h)} now`
      : state ? `after it, ${state.path.replace(/^\./, '') || 'the state'} is ${show(state.b, 100)} and was ${show(state.a, 100)} before` : 'they part here';
  return { steps, where };
}

/** What two runs printed, in words: the first line that differs. */
export function printedText(base = '', head = '') {
  const a = base.split('\n'), b = head.split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return `line ${i + 1} of what it prints was ${show(a[i] ?? '(nothing)', 120)} and is ${show(b[i] ?? '(nothing)', 120)} now`;
  }
  return null;
}

/** Arguments as they are written; the last ones that are not given are not. */
const argsText = (args, n) => args.slice(0, args.findLastIndex((a) => a !== undefined) + 1).map((a) => show(a, n)).join(', ');
export const callText = (name, args, n = 80) => (args?.$test
  ? `${name}(${[...args.given.map((a) => show(a, n)), ...Object.entries(args.named).map(([k, v]) => `${k}=${show(v, n)}`)].join(', ')}), ${args.$test.turn ? 'nearly ' : ''}as ${args.$test.name} calls it${args.$test.turn ? ` (with ${show(args.$test.turn[1], 60)} for ${show(args.values[args.$test.turn[0]], 60)})` : ''}`
  : Array.isArray(args)
  ? `${name}(${argsText(args, n)})`
  : `new ${name.slice(0, name.lastIndexOf('.'))}(${argsText(args.ctor, n)}).${name.slice(name.lastIndexOf('.') + 1)}(${argsText(args.args, n)})`);
