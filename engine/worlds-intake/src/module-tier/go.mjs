import path from 'node:path';
import {createHash} from 'node:crypto';

/**
 * Go module-boundary discovery (lexical, from pinned source).
 *
 * A Go module boundary is a call from a repository file to an exported
 * symbol of another, non-standard-library package:
 * - a package-level function `alias.Func(...)` (exportName `Func`);
 * - a method called on a value whose declared type is a named type of that
 *   package, `v.Method(...)` or `x.field.Method(...)` where `v` or `field` is
 *   declared `pkg.Type` or `*pkg.Type` (exportName `Type`, the methods are the
 *   operations).
 * The anchors are the call lines. The build-overlay installer type-checks
 * every anchored call before it rewrites it, so a call it cannot confirm is
 * refused rather than guessed. What discovery can see but not prove is an open
 * candidate: the symbol used as a function or method value, an explicitly
 * instantiated generic, a receiver name declared with two different types, or
 * a symbol that is also used as a type. Dot and unnamed imports, and import
 * paths whose package name the source does not fix, are gaps.
 */
export const source = new URL(import.meta.url);
const CAPABILITIES = Object.freeze(['fail', 'observe', 'respond']);

export function discover({closure, files, read, mask}) {
  const goFiles = closure.filter(file => file.endsWith('.go') && !file.endsWith('_test.go'));
  const modules = goModules(files, read);
  const found = new Map(), gaps = [];
  const texts = new Map(goFiles.map(file => [file, read(file)]));
  // Typed names (params, fields, vars) are collected per package directory: a field is declared in one file and used in another.
  const typedByDirectory = new Map();
  const scans = goFiles.map(file => {
    const bytes = texts.get(file), text = bytes.toString('utf8'), {masked, literals} = mask(text);
    const imports = importsOf(file, text, masked, literals, modules, files, read, gaps, bytes);
    const typed = typedByDirectory.get(path.posix.dirname(file)) ?? new Map();
    typedByDirectory.set(path.posix.dirname(file), typed);
    for (const [alias, importPath] of imports) {
      for (const match of masked.matchAll(new RegExp(`(?<![\\w.])([A-Za-z_]\\w*)(\\s*,\\s*[A-Za-z_]\\w*)*\\s+(?:\\*\\s*)?${escape(alias)}\\.([A-Z]\\w*)\\b(?!\\s*[({.\\[])`, 'gu'))) {
        const names = [match[1], ...(match[0].slice(match[1].length).split(new RegExp(`\\s+(?:\\*\\s*)?${escape(alias)}\\.`))[0].split(',').slice(1).map(item => item.trim()))];
        for (const name of names) {
          if (['var', 'const', 'type', 'func', 'return', 'case', 'chan', 'map', 'range', 'go', 'defer', 'else', 'interface', 'struct', imports.has(name) ? name : ''].includes(name)) continue;
          const type = `${importPath}\0${match[3]}`;
          const prior = typed.get(name);
          typed.set(name, prior === undefined || prior === type ? type : null);
        }
      }
    }
    return {file, bytes, text, masked, imports};
  });
  for (const {file, bytes, masked, imports} of scans) {
    const typed = typedByDirectory.get(path.posix.dirname(file));
    const values = [], typeUses = new Set();
    for (const [alias, importPath] of imports)
      for (const match of masked.matchAll(new RegExp(`(?<![\\w.])${escape(alias)}\\.([A-Z]\\w*)\\b`, 'gu'))) {
        const after = masked.slice(match.index + match[0].length), before = masked.slice(0, match.index).replace(/\s+$/u, '');
        const line = lineAt(masked, match.index), name = match[1];
        const key = coordinate(file, importPath, name);
        if (/^\s*\(/u.test(after)) { add(found, key, anchor(file, bytes, line), name); continue; }
        if (/^\s*\[[^\]\n]*\]\s*\(/u.test(after)) { open(found, key, anchor(file, bytes, line), name, 'go-generic-instantiation', `${alias}.${name} is instantiated with explicit type arguments; the installer does not rewrite generic instantiations.`); continue; }
        if (/^\s*\./u.test(after)) continue; // a member of a package-level variable or a qualified type expression; not a call of this symbol
        if (/^\s*\{/u.test(after) || (/(?:[*\]\w]|\bchan)$/u.test(before) && !/\b(?:return|go|defer)$/u.test(before))) { typeUses.add(id(key)); continue; }
        values.push({key, line, code: 'go-function-value', detail: `${alias}.${name} is used as a value, so calls through that value are not proven call sites.`});
      }
    // Method calls on typed names: `v.Method(`, `x.v.Method(`.
    for (const [name, type] of typed ?? []) {
      if (imports.has(name)) continue;
      for (const match of masked.matchAll(new RegExp(`(?<![\\w])${escape(name)}\\.([A-Z]\\w*)\\b`, 'gu'))) {
        const after = masked.slice(match.index + match[0].length), line = lineAt(masked, match.index);
        if (type === null) {
          if (/^\s*\(/u.test(after)) gaps.push({code: 'go-receiver-type-ambiguous', detail: `${name} is declared with more than one type in its package, so the receiver of ${name}.${match[1]} is not proven.`, anchors: [anchor(file, bytes, line)]});
          continue;
        }
        const [importPath, typeName] = type.split('\0');
        const key = coordinate(file, importPath, typeName);
        if (/^\s*\(/u.test(after)) add(found, key, anchor(file, bytes, line), match[1]);
        else if (!/^\s*\./u.test(after) && !/^\s*[=:]?=(?!=)/u.test(after)) values.push({key, line, member: match[1], code: 'go-method-value', detail: `${name}.${match[1]} is used as a method value, so calls through it are not proven call sites.`});
      }
    }
    // A value use opens a candidate only for a symbol or method that is also called: otherwise it is a variable, constant or field.
    for (const value of values) {
      const item = found.get(id(value.key));
      if (item && item.operations.has(value.member ?? value.key.exportName)) open(found, value.key, anchor(file, bytes, value.line), value.member ?? value.key.exportName, value.code, value.detail);
    }
    for (const key of typeUses) if (found.has(key)) found.get(key).typeUse = true;
  }
  const candidates = [...found.values()].map(item => {
    const findings = [...item.findings.values()];
    if (item.typeUse && item.calledAsFunction) findings.push({code: 'go-symbol-kind-unproven', detail: `${item.exportName} is both called and used as a type, so a call may be a type conversion.`});
    return {
      tier: 'module', coordinate: {kind: 'module', language: 'go', importer: item.importer, specifier: item.specifier, exportName: item.exportName},
      anchors: [...item.anchors.values()], operations: [...item.operations].sort(), capabilities: [...CAPABILITIES],
      completeness: findings.length ? 'open' : 'exact', openFindings: findings.sort((left, right) => left.code < right.code ? -1 : left.code > right.code ? 1 : 0),
    };
  });
  gaps.push({code: 'go-unseen-call-sites', detail: 'Calls discovery cannot see lexically (through interfaces of the program\'s own types, embedded fields, closures returned by other packages) are not inventoried; the installer counts any other call of a cut symbol in an importer it rewrites as an escape.', anchors: []});
  gaps.push({code: 'external-code-unscanned', detail: 'Standard-library and third-party code outside the repository is not scanned; calls it makes to a cut symbol are not redirected.', anchors: []});
  return {candidates, gaps};

  function add(store, key, at, operation) {
    const item = entry(store, key);
    item.anchors.set(`${at.path}:${at.startLine}`, at);
    item.operations.add(operation);
    if (operation === key.exportName) item.calledAsFunction = true;
  }
  function open(store, key, at, operation, code, detail) {
    const item = entry(store, key);
    item.anchors.set(`${at.path}:${at.startLine}`, at);
    item.operations.add(operation);
    item.findings.set(code, {code, detail});
  }
  function entry(store, key) {
    if (!store.has(id(key))) store.set(id(key), {...key, anchors: new Map(), operations: new Set(), findings: new Map(), typeUse: false, calledAsFunction: false});
    return store.get(id(key));
  }
}

function coordinate(importer, specifier, exportName) { return {importer, specifier, exportName}; }
function id(key) { return `${key.importer}\0${key.specifier}\0${key.exportName}`; }

/** go.mod files of the repository: directory -> module path. */
function goModules(files, read) {
  const modules = [];
  for (const file of files) if (path.posix.basename(file) === 'go.mod') {
    const module = /^\s*module\s+(\S+)/mu.exec(read(file).toString('utf8'))?.[1];
    if (module) modules.push({directory: path.posix.dirname(file), module});
  }
  return modules.sort((left, right) => right.directory.length - left.directory.length);
}

/** Local name -> import path of the non-standard imports of one file. */
function importsOf(file, text, masked, literals, modules, files, read, gaps, bytes) {
  const imports = new Map();
  const declarations = [];
  for (const match of masked.matchAll(/(?:^|\n)[ \t]*import[ \t]*\(([^)]*)\)/gu)) declarations.push({start: match.index, end: match.index + match[0].length});
  for (const match of masked.matchAll(/(?:^|\n)[ \t]*import[ \t]+(?![ \t]*\()[^\n]*/gu)) declarations.push({start: match.index, end: match.index + match[0].length});
  for (const literal of literals) {
    if (literal.dynamic || !declarations.some(range => literal.start >= range.start && literal.start < range.end)) continue;
    const lineStart = masked.lastIndexOf('\n', literal.start - 1) + 1;
    const prefix = masked.slice(lineStart, literal.start).replace(/^[ \t]*import[ \t]*\(?/u, '').trim();
    const importPath = literal.value, line = lineAt(masked, literal.start);
    if (!importPath.split('/')[0].includes('.')) continue; // standard library: the process and network tiers own it
    if (prefix === '_') continue;
    if (prefix === '.') { gaps.push({code: 'go-dot-import', detail: `${importPath} is dot-imported, so its symbols are called unqualified and their call sites are not proven.`, anchors: [anchor(file, bytes, line)]}); continue; }
    let name = /^[A-Za-z_]\w*$/u.test(prefix) ? prefix : null;
    if (!name) name = localPackageName(importPath, modules, files, read) ?? conventionalName(importPath);
    if (!name) { gaps.push({code: 'go-import-name-unproven', detail: `The package name of ${importPath} is not fixed by its path or an alias, so calls into it are not inventoried.`, anchors: [anchor(file, bytes, line)]}); continue; }
    imports.set(name, importPath);
  }
  return imports;
}

function localPackageName(importPath, modules, files, read) {
  for (const {directory, module} of modules) {
    if (importPath !== module && !importPath.startsWith(module + '/')) continue;
    const target = path.posix.join(directory, importPath.slice(module.length).replace(/^\//u, ''));
    const file = [...files].filter(item => path.posix.dirname(item) === target && item.endsWith('.go') && !item.endsWith('_test.go')).sort()[0];
    if (!file) return null;
    return /^\s*package\s+([A-Za-z_]\w*)/mu.exec(read(file).toString('utf8').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, ''))?.[1] ?? null;
  }
  return null;
}
/** The package name an import path fixes by convention: its last element, without a major-version suffix. */
function conventionalName(importPath) {
  const parts = importPath.split('/');
  let last = parts.at(-1);
  if (/^v[0-9]+$/u.test(last) && parts.length > 1) last = parts.at(-2);
  last = last.replace(/\.v[0-9]+$/u, '');
  return /^[A-Za-z_]\w*$/u.test(last) ? last : null;
}

function anchor(file, bytes, line) { return {path: file, startLine: line, endLine: line, sourceDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`}; }
function lineAt(text, index) { let line = 1; for (let at = text.indexOf('\n'); at !== -1 && at < index; at = text.indexOf('\n', at + 1)) line += 1; return line; }
function escape(value) { return value.replace(/[$()*+.?[\\\]^{|}]/gu, '\\$&'); }
