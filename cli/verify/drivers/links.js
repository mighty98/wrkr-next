// Links between the repo's own modules: a name a file imports (or re-exports) from another file of
// the repo must be a name that file exports. An ES module whose import names nothing in its target
// does not load at all (a SyntaxError when it is linked) and TypeScript does not compile it; a
// CommonJS `const { x } = require('./y')` gets undefined and throws where x is called. Code compiled
// to CommonJS (as tests and the call runner load it) hides the first: the name is just undefined.
//
// Static and exact: a link is checked only when its target is a file of the repo whose exports can
// be listed in full (no `export *` from outside, no `module.exports = something computed`). Only a
// link the change broke counts: one that resolves on base and not on head, both ways round:
//   - a changed file asks a module for a name it does not have (a rename on one side only);
//   - a changed module no longer exports a name another file of the repo still asks it for.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse, isSearchable } from './calls.js';

const EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const posixJoin = (...p) => join(...p).split('\\').join('/');
const git = (root, args) => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

/** One side of the repo: which files it has and their text. `rev` null is the working tree (head). */
export function sideOf(root, rev) {
  const listed = new Set((git(root, rev ? ['ls-tree', '-r', '--name-only', rev] : ['ls-files', '-co', '--exclude-standard']) ?? '').split('\n').filter(Boolean));
  const texts = new Map();
  return {
    has: (p) => listed.has(p) || (!rev && existsSync(join(root, p))),
    text(p) {
      if (!texts.has(p)) {
        let t = null;
        if (rev) t = git(root, ['show', `${rev}:${p}`]);
        else { try { t = readFileSync(join(root, p), 'utf8'); } catch { t = null; } }
        texts.set(p, t);
      }
      return texts.get(p);
    },
    files: listed,
  };
}

/** The repo file a relative specifier names, from `from` (a repo path), or null. */
export function resolveSpec(side, from, spec) {
  if (!/^\.\.?(?:\/|$)/.test(spec)) return null;
  const base = posixJoin(dirname(from), spec).replace(/^\.\//, '');
  const tries = [base, ...EXT.map((e) => base + e), ...EXT.map((e) => `${base}/index${e}`)];
  // TypeScript's ES-module style names the output: './x.js' is './x.ts' in the source.
  const m = /^(.*)\.(m|c)?js$/.exec(base);
  if (m) tries.push(...['.ts', '.tsx', '.mts', '.cts'].map((e) => m[1] + e));
  return tries.find((p) => side.has(p) && !/\.d\.[cm]?ts$/.test(p)) ?? null;
}

const isRequire = (ts, n) => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'require' && n.arguments.length === 1 && ts.isStringLiteral(n.arguments[0]);
const isModuleExports = (ts, n) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'module' && n.name.text === 'exports';
const hasMod = (ts, n, kind) => !!(ts.canHaveModifiers?.(n) ? ts.getModifiers(n) : n.modifiers)?.some((m) => m.kind === kind);
const keyOf = (ts, n) => (n && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)) ? n.text : null);

function bindingNames(ts, name, out) {
  if (ts.isIdentifier(name)) out.add(name.text);
  else for (const el of name.elements ?? []) if (!ts.isOmittedExpression(el)) bindingNames(ts, el.name, out);
}

/**
 * Every name a module exports, or null when that cannot be known in full. ES exports (types
 * included: an import of an interface is a fine import), `export *` from repo files followed, and
 * CommonJS `module.exports = { ... }` / `exports.x = ...`. `esm` says whether it has ES exports.
 */
export function exportsOf(ts, side, path, depth = 0, seen = new Set()) {
  if (depth > 8 || seen.has(path)) return null;
  seen.add(path);
  const text = side.text(path);
  if (text == null) return null;
  let sf;
  try { sf = parse(ts, text, path); } catch { return null; }
  const names = new Set();
  let esm = false, cjs = false, unknown = false;
  const locals = new Map(); // top-level `const x = { ... }`: its keys, for `module.exports = x`
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer && ts.isObjectLiteralExpression(d.initializer)) locals.set(d.name.text, d.initializer);
  }
  const objectKeys = (lit) => {
    const keys = [];
    for (const p of lit.properties) {
      if (ts.isSpreadAssignment(p)) return null;
      const k = ts.isShorthandPropertyAssignment(p) ? p.name.text : keyOf(ts, p.name);
      if (k == null) return null;
      keys.push(k);
    }
    return keys;
  };
  const counted = new Set(); // the `module.exports` / `exports` nodes read as exports
  for (const st of sf.statements) {
    if (hasMod(ts, st, ts.SyntaxKind.ExportKeyword)) {
      esm = true;
      if (hasMod(ts, st, ts.SyntaxKind.DefaultKeyword)) names.add('default');
      else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) bindingNames(ts, d.name, names);
      else if (st.name && (ts.isIdentifier(st.name) || ts.isStringLiteral(st.name))) names.add(st.name.text);
      continue;
    }
    if (ts.isExportDeclaration(st)) {
      esm = true;
      if (st.exportClause && ts.isNamedExports(st.exportClause)) for (const e of st.exportClause.elements) names.add(e.name.text);
      else if (st.exportClause && ts.isNamespaceExport?.(st.exportClause)) names.add(st.exportClause.name.text);
      else {
        // export * from '...': the target's names, except its default.
        const spec = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
        const target = spec ? resolveSpec(side, path, spec) : null;
        const more = target ? exportsOf(ts, side, target, depth + 1, seen) : null;
        if (!more) unknown = true;
        else for (const n of more.names) if (n !== 'default') names.add(n);
      }
      continue;
    }
    if (ts.isExportAssignment(st)) {
      if (st.isExportEquals) unknown = true;
      else { esm = true; names.add('default'); }
      continue;
    }
    if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = st.expression;
      if (isModuleExports(ts, left)) {
        cjs = true;
        counted.add(left);
        const lit = ts.isObjectLiteralExpression(right) ? right : ts.isIdentifier(right) ? locals.get(right.text) : null;
        const keys = lit ? objectKeys(lit) : null;
        if (!keys) unknown = true; else { names.clear(); for (const k of keys) names.add(k); }
        continue;
      }
      if (ts.isPropertyAccessExpression(left) && ((ts.isIdentifier(left.expression) && left.expression.text === 'exports') || isModuleExports(ts, left.expression))) {
        cjs = true;
        counted.add(left.expression);
        names.add(left.name.text);
        continue;
      }
    }
  }
  // Any other use of `exports` or `module.exports` (Object.assign, defineProperty, a loop): not known in full.
  const walk = (n) => {
    if (unknown) return;
    if (isModuleExports(ts, n)) { if (!counted.has(n)) unknown = true; return; }
    if (ts.isIdentifier(n) && n.text === 'exports') {
      const p = n.parent;
      // A property's name (x.exports, { exports: 1 }) or a declaration's: not the module's exports.
      const named = (ts.isPropertyAccessExpression(p) && p.name === n) || ((ts.isPropertyAssignment(p) || ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.name === n);
      if (!named && !counted.has(n)) unknown = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  if (unknown) return null;
  return { names, esm, cjs };
}

/**
 * The links one file makes to other files of the repo: [{ spec, name, line, kind: 'import' |
 * 're-export' | 'require' }]. Type-only imports are left out (they are gone at run time and a type
 * checker sees them); so are namespace imports (they name no member).
 */
export function linksOf(ts, text, path) {
  let sf;
  try { sf = parse(ts, text, path); } catch { return []; }
  const out = [];
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const walk = (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.importClause && !n.importClause.isTypeOnly) {
      const spec = n.moduleSpecifier.text;
      if (n.importClause.name) out.push({ spec, name: 'default', line: lineOf(n), kind: 'import' });
      const b = n.importClause.namedBindings;
      if (b && ts.isNamedImports(b)) for (const e of b.elements) if (!e.isTypeOnly) out.push({ spec, name: (e.propertyName ?? e.name).text, line: lineOf(e), kind: 'import' });
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && !n.isTypeOnly && n.exportClause && ts.isNamedExports(n.exportClause)) {
      for (const e of n.exportClause.elements) if (!e.isTypeOnly) out.push({ spec: n.moduleSpecifier.text, name: (e.propertyName ?? e.name).text, line: lineOf(e), kind: 're-export' });
    } else if (ts.isVariableDeclaration(n) && n.initializer && isRequire(ts, n.initializer) && ts.isObjectBindingPattern(n.name)) {
      for (const el of n.name.elements) {
        if (el.dotDotDotToken) continue;
        const k = el.propertyName ? keyOf(ts, el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : null;
        if (k) out.push({ spec: n.initializer.arguments[0].text, name: k, line: lineOf(el), kind: 'require' });
      }
    } else if (ts.isPropertyAccessExpression(n) && isRequire(ts, n.expression)) {
      out.push({ spec: n.expression.arguments[0].text, name: n.name.text, line: lineOf(n), kind: 'require' });
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out.filter((l) => /^\.\.?(?:\/|$)/.test(l.spec));
}

/**
 * Whether one link holds on one side: 'ok', 'broken' (the target is known in full and lacks the
 * name), or null (no such target, or its exports cannot be known).
 */
function holds(ts, side, from, link, cache) {
  const target = resolveSpec(side, from, link.spec);
  if (!target) return null;
  if (!cache.has(target)) cache.set(target, exportsOf(ts, side, target));
  const ex = cache.get(target);
  if (!ex) return null;
  // A default import of a CommonJS module is the module itself (esModuleInterop): always there.
  if (link.name === 'default' && !ex.esm) return 'ok';
  // An ES import of a CommonJS module that exports a function or class: its members are unknown.
  return ex.names.has(link.name) ? 'ok' : 'broken';
}

const what = (l) => (l.kind === 're-export' ? 're-exports' : l.kind === 'require' ? 'takes' : 'imports');

/**
 * The links a change broke: [{ file, line, name, target, kind, text }]. `files`: the changed repo
 * paths (status M or A). Each broken link resolves on base (or did not exist there) and is broken
 * on head; a link broken on both sides is not the change's doing.
 */
export function brokenLinks(ts, { root, mergeBase, files, maxImporters = 400 }) {
  const head = sideOf(root, null);
  const base = sideOf(root, mergeBase);
  const hc = new Map(), bc = new Map();
  const out = [];
  const seen = new Set();
  const report = (file, link, target, why) => {
    const key = `${file}\u0000${link.name}\u0000${target}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ file, line: link.line, name: link.name, target, kind: link.kind, text: `${what(link)} ${link.name === 'default' ? 'the default export' : `"${link.name}"`} from ${link.spec}, which ${why}` });
  };
  // A changed file asks for a name its target does not have.
  for (const file of files) {
    const text = head.text(file);
    if (text == null) continue;
    const before = base.has(file) ? base.text(file) : null;
    const old = new Set(before == null ? [] : linksOf(ts, before, file).map((l) => `${l.spec}\u0000${l.name}`));
    for (const link of linksOf(ts, text, file)) {
      if (holds(ts, head, file, link, hc) !== 'broken') continue;
      // The same link on base, and broken there too: older than the change.
      if (old.has(`${link.spec}\u0000${link.name}`) && holds(ts, base, file, link, bc) !== 'ok') continue;
      report(file, link, resolveSpec(head, file, link.spec), 'has no such export');
    }
  }
  // A changed module no longer exports a name the repo's files still ask it for.
  for (const file of files) {
    if (!base.has(file)) continue;
    const was = exportsOf(ts, base, file), is = exportsOf(ts, head, file);
    if (!was || !is) continue;
    const gone = [...was.names].filter((n) => !is.names.has(n));
    if (!gone.length) continue;
    // Files that may import it: those naming its base name (with no extension) in a string.
    const stem = file.split('/').pop().replace(/\.[^.]+$/, '');
    const stemDir = file.split('/').slice(-2, -1)[0];
    const needles = stem === 'index' && stemDir ? [stemDir] : [stem];
    const hits = new Set();
    for (const n of needles) for (const p of (git(root, ['grep', '-l', '-F', '-e', n]) ?? '').split('\n')) if (p && isSearchable(p) && p !== file) hits.add(p);
    for (const p of [...hits].slice(0, maxImporters)) {
      const text = head.text(p);
      if (text == null) continue;
      for (const link of linksOf(ts, text, p)) {
        if (!gone.includes(link.name) || resolveSpec(head, p, link.spec) !== file) continue;
        if (holds(ts, head, p, link, hc) !== 'broken') continue;
        report(p, link, file, 'no longer exports it');
      }
    }
  }
  return out;
}
