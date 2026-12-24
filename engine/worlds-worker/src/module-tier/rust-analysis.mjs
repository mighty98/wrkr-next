import path from 'node:path';
import {createHash} from 'node:crypto';
import {isKeyword, lex, matching, matchingAngle, parseItems, parseType, splitTop, typeText} from './rust-syntax.mjs';

/**
 * Rust module-boundary analysis (lexical, from pinned source), shared by
 * discovery (intake module-discovery/rust.mjs) and the installer that runs
 * inside the world's build (rust-install.mjs), so the installer installs
 * exactly what discovery proved.
 *
 * A Rust module boundary is a call from a file of the entry's crate to a
 * function, inherent method or trait method defined in another crate of the
 * repository (a path dependency or the package's own library):
 * - `billing::charge(..)`, `charge(..)` after `use billing::charge`, or an
 *   associated function `Type::new(..)` (exportName the function or type);
 * - a method call whose receiver's type the source fixes: a parameter, a
 *   `let` with a type or a constructor, `self`, a field of a struct of known
 *   type, a framework extractor (`State(s): State<T>`), through references,
 *   `Box`, `Rc`, `Arc` and extractors. On a repository struct the method is
 *   the type's own (exportName the type) or a trait's it implements; on
 *   `dyn Trait`, `impl Trait` or a generic bound it is the trait's
 *   (exportName the trait).
 * The anchors are the call lines (receiver to closing parenthesis).
 *
 * A candidate is exact only when the installer can replace the proven
 * function with a control: its arguments convert to canonical JSON, its
 * return converts from JSON (a failure becomes its `Result` error or a
 * panic), and nothing about the call is hidden from the source. Everything
 * else is an open candidate with a named finding, and code the adapter cannot
 * see (registry and git crates, other crates' internal calls) is a gap.
 */
export const RUST_CAPABILITIES = Object.freeze(['fail', 'observe', 'respond']);
const STD_ROOTS = new Set(['std', 'core', 'alloc']);
/** Standard macros whose arguments are ordinary expressions evaluated once, in order. */
const EXPRESSION_MACROS = new Set(['assert', 'assert_eq', 'assert_ne', 'debug_assert', 'debug_assert_eq', 'debug_assert_ne', 'dbg', 'eprint', 'eprintln', 'format', 'format_args', 'panic', 'print', 'println', 'todo', 'unimplemented', 'unreachable', 'vec', 'write', 'writeln']);
/** Attributes that do not rewrite the function they are on. */
const INERT_ATTRIBUTES = /^(?:allow|warn|deny|forbid|expect|doc|inline|must_use|cold|track_caller|deprecated|cfg|automatically_derived|rustfmt::.*|clippy::.*)$/u;
/** Runtime entry attributes known to keep the function body as written (they wrap it in an executor). */
const BODY_PRESERVING = new Set(['tokio::main', 'tokio::test', 'async_std::main', 'actix_web::main', 'actix_rt::main']);
/** Wrappers a method call sees through (auto-deref), and framework extractors holding the application state. */
const TRANSPARENT = new Set(['Box', 'Rc', 'Arc', 'State', 'Extension', 'Data']);
const EXTRACTORS = new Set(['State', 'Extension', 'Data']);
const INTEGERS = new Set(['i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize']);
const SCALARS = new Set([...INTEGERS, 'bool', 'char', 'f32', 'f64', 'String']);
const CONTAINERS = new Set(['Option', 'Vec', 'VecDeque', 'Box', 'Rc', 'Arc', 'BTreeSet', 'HashSet']);
const MAPS = new Set(['HashMap', 'BTreeMap']);

// ---------------------------------------------------------------------------
// Workspace: packages, crates and modules.

function createWorkspace({files, read, parseToml}) {
  const gaps = [];
  const fileSet = files instanceof Set ? files : new Set(files);
  const tomls = new Map();
  for (const file of [...fileSet].filter(item => path.posix.basename(item) === 'Cargo.toml' && !/(?:^|\/)(?:target|vendor|node_modules)\//u.test(item)).sort()) {
    try { tomls.set(path.posix.dirname(file), parseToml(read(file).toString('utf8'))); }
    catch { gaps.push({code: 'rust-manifest-unreadable', detail: `${file} is not valid TOML, so the crates it declares are not inventoried.`, anchors: []}); }
  }
  const packages = new Map();
  for (const [dir, toml] of tomls) {
    if (!toml.package || typeof toml.package.name !== 'string') continue;
    const libPath = path.posix.normalize(path.posix.join(dir, toml.lib?.path ?? 'src/lib.rs'));
    packages.set(dir, {dir, name: toml.package.name, libName: (toml.lib?.name ?? toml.package.name).replace(/-/gu, '_'), libRoot: fileSet.has(libPath) ? libPath : null, toml, deps: null});
  }
  const workspaceRoot = dir => {
    for (let current = dir; ; current = path.posix.dirname(current)) {
      if (tomls.get(current)?.workspace) return current;
      if (current === '.' || current === '/' || current === '') return null;
    }
  };
  const depsOf = pkg => {
    if (pkg.deps) return pkg.deps;
    const deps = new Map();
    const tables = [pkg.toml.dependencies ?? {}, ...Object.values(pkg.toml.target ?? {}).map(target => target?.dependencies ?? {})];
    for (const table of tables) for (const [key, raw] of Object.entries(table)) {
      let spec = typeof raw === 'string' ? {version: raw} : {...raw};
      let base = pkg.dir;
      if (spec.workspace === true) {
        const root = workspaceRoot(pkg.dir);
        const inherited = root === null ? undefined : tomls.get(root).workspace?.dependencies?.[key];
        spec = {...(typeof inherited === 'string' ? {version: inherited} : inherited ?? {}), ...spec};
        if (root !== null) base = root;
      }
      const target = typeof spec.path === 'string' ? packages.get(path.posix.normalize(path.posix.join(base, spec.path))) : undefined;
      const codeName = spec.package || !target ? key.replace(/-/gu, '_') : target.libName;
      deps.set(codeName, target ? {codeName, external: false, pkg: target} : {codeName, external: true, name: spec.package ?? key});
    }
    pkg.deps = deps;
    return deps;
  };
  const parsed = new Map();
  const parse = file => {
    if (!parsed.has(file)) {
      const bytes = read(file), text = bytes.toString('utf8'), tokens = lex(text);
      parsed.set(file, {file, bytes, text, tokens, items: parseItems(tokens), digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`});
    }
    return parsed.get(file);
  };
  const crates = new Map();
  /** The crate rooted at `root` of `pkg`: its module tree. */
  const crate = (pkg, root, kind) => {
    const key = `${pkg.dir}\0${root}`;
    if (crates.has(key)) return crates.get(key);
    const value = {key, pkg, root, kind, name: kind === 'lib' ? pkg.libName : 'crate', modules: [], deps: null};
    crates.set(key, value);
    const visit = (file, modulePath, dir, parent, items, unit) => {
      const module = {crate: value, path: modulePath, file, unit, items, parent, dir, uses: null};
      value.modules.push(module);
      for (const item of items) {
        if (item.kind !== 'mod' || testOnly(item)) continue;
        if (item.inline) { visit(file, [...modulePath, item.name], path.posix.join(dir, item.name), module, parseItems(unit.tokens, item.inline.open + 1, item.inline.close), unit); continue; }
        const explicit = attributeValue(item, 'path');
        const options = explicit ? [path.posix.normalize(path.posix.join(path.posix.dirname(file), explicit))] : [path.posix.join(dir, `${item.name}.rs`), path.posix.join(dir, item.name, 'mod.rs')];
        const child = options.find(option => fileSet.has(option));
        if (!child) continue;
        const childUnit = parse(child);
        const childDir = path.posix.basename(child) === 'mod.rs' ? path.posix.dirname(child) : path.posix.join(path.posix.dirname(child), path.posix.basename(child, '.rs'));
        visit(child, [...modulePath, item.name], childDir, module, childUnit.items, childUnit);
        item.module = value.modules.at(-1);
      }
      return module;
    };
    const unit = parse(root);
    visit(root, [value.name], path.posix.dirname(root), null, unit.items, unit);
    for (const module of value.modules) for (const item of module.items) if (item.kind === 'mod' && item.inline) item.module = value.modules.find(other => other.parent === module && other.path.at(-1) === item.name);
    return value;
  };
  /** The crates a crate's code names: its package's dependencies and, for a binary, its own package's library. */
  const crateDeps = value => {
    if (value.deps) return value.deps;
    const deps = new Map();
    for (const [name, dep] of depsOf(value.pkg)) deps.set(name, dep.external ? dep : {...dep, crate: dep.pkg.libRoot ? crate(dep.pkg, dep.pkg.libRoot, 'lib') : null});
    if (value.kind === 'bin' && value.pkg.libRoot) deps.set(value.pkg.libName, {codeName: value.pkg.libName, external: false, pkg: value.pkg, crate: crate(value.pkg, value.pkg.libRoot, 'lib')});
    value.deps = deps;
    return deps;
  };
  return {gaps, packages, tomls, parse, crate, crateDeps, fileSet};
}

function testOnly(item) { return item.attrs.some(attr => (attr.path === 'cfg' && attr.tokens.some(token => token.v === 'test')) || attr.path === 'test'); }
function attributeValue(item, name) {
  const attr = item.attrs.find(entry => entry.path === name);
  const literal = attr?.tokens.find(token => token.t === 'str');
  return literal ? literal.v.replace(/^"|"$/gu, '') : null;
}
function derives(item) { return new Set(item.attrs.filter(attr => attr.path === 'derive').flatMap(attr => attr.tokens.filter(token => token.t === 'id').map(token => token.v))); }

// ---------------------------------------------------------------------------
// Name resolution.

function usesOf(module) {
  module.uses ??= module.items.filter(item => item.kind === 'use' && !testOnly(item)).flatMap(item => item.tree);
  return module.uses;
}
function root(module) { let current = module; while (current.parent) current = current.parent; return current; }

function createResolver(workspace) {
  const resolveIn = (module, segments, depth = 0) => {
    if (depth > 24 || !segments.length) return null;
    const [first, ...rest] = segments;
    let current = first === 'crate' ? {kind: 'module', module: root(module)} : first === 'self' ? {kind: 'module', module} : first === 'super' ? {kind: 'module', module: module.parent ?? module} : lookup(module, first, depth, true);
    for (const name of rest) { if (!current) return null; current = member(current, name, depth); }
    return current;
  };
  const local = (module, name) => module.items.find(item => item.name === name && !['use', 'impl', 'macro-call', 'macro', 'extern-crate'].includes(item.kind) && !testOnly(item));
  const lookup = (module, name, depth, prelude) => {
    const item = local(module, name);
    if (item) return item.kind === 'mod' ? (item.module ? {kind: 'module', module: item.module} : null) : {kind: 'item', item, module};
    for (const use of usesOf(module)) if (!use.glob && (use.alias ?? use.path.at(-1)) === name && use.alias !== '_') return resolveIn(module, use.path, depth + 1);
    for (const use of usesOf(module).filter(entry => entry.glob)) {
      const target = resolveIn(module, use.path, depth + 1);
      if (target?.kind === 'module') { const found = lookup(target.module, name, depth + 1, false); if (found) return found; }
    }
    if (!prelude) return null;
    const dep = workspace.crateDeps(module.crate).get(name);
    if (dep) return dep.external ? {kind: 'external', crate: dep.name, path: [name]} : dep.crate ? {kind: 'module', module: dep.crate.modules[0]} : null;
    if (STD_ROOTS.has(name)) return {kind: 'std', path: [name]};
    return null;
  };
  const member = (current, name, depth) => {
    if (current.kind === 'module') return lookup(current.module, name, depth + 1, false);
    if (current.kind === 'item' && ['struct', 'enum', 'trait', 'type'].includes(current.item.kind)) return {kind: 'assoc', owner: current, name};
    if (current.kind === 'external' || current.kind === 'std') return {...current, path: [...current.path, name]};
    return null;
  };
  /** A type path resolved in `module`: a repository item, an external or std path, or null for a prelude or unknown name. */
  const resolveType = (module, type) => {
    if (type?.kind !== 'path') return null;
    const names = type.segments.map(segment => segment.name);
    return type.global ? lookupGlobal(module, names) : resolveIn(module, names);
  };
  const lookupGlobal = (module, names) => {
    const dep = workspace.crateDeps(module.crate).get(names[0]);
    if (STD_ROOTS.has(names[0])) return {kind: 'std', path: names};
    if (!dep) return null;
    if (dep.external) return {kind: 'external', crate: dep.name, path: names};
    return dep.crate ? resolveIn(dep.crate.modules[0], ['crate', ...names.slice(1)]) : null;
  };
  return {resolveIn, resolveType, lookupGlobal, local};
}

function specifierOf(module) { return module.path.join('::'); }

// ---------------------------------------------------------------------------
// Discovery.

/**
 * Analyses the entry's crate. Returns the inventory body parts
 * (`candidates`, `gaps`) and, per candidate, what the installer patches
 * (`installs`, keyed by coordinate).
 */
export function analyzeRustEntry({entryPath, closure, files, read, parseToml}) {
  const workspace = createWorkspace({files, read, parseToml});
  const gaps = [...workspace.gaps];
  const resolver = createResolver(workspace);
  const pkg = [...workspace.packages.values()].filter(item => entryPath === item.dir || entryPath.startsWith(item.dir === '.' ? '' : `${item.dir}/`)).sort((left, right) => right.dir.length - left.dir.length)[0];
  if (!pkg) return {candidates: [], gaps: [...gaps, {code: 'rust-crate-unproven', detail: `No Cargo package declares ${entryPath}, so its module boundaries are not inventoried.`, anchors: []}], installs: new Map()};
  const entryCrate = workspace.crate(pkg, entryPath, entryPath === pkg.libRoot ? 'lib' : 'bin');
  const inClosure = new Set(closure);
  const context = {workspace, resolver, entryCrate, impls: null};
  const found = new Map();
  const externals = new Map();
  for (const module of entryCrate.modules) {
    if (!inClosure.has(module.file)) continue;
    for (const {fn, impl, trait} of functionsOf(module.items)) scanBody(context, module, fn, impl ?? trait ?? null, found, externals);
    for (const item of module.items) if (item.kind === 'macro' && !testOnly(item)) scanMacroDefinition(context, module, item, found);
  }
  for (const [name, anchors] of [...externals].sort(([left], [right]) => left < right ? -1 : 1))
    gaps.push({code: 'rust-external-crate', detail: `Calls into the crate ${name} are not module candidates: its source is not part of the repository, so no signature can be proven and no cut installed.`, anchors: [...anchors.values()].slice(0, 32)});
  for (const dep of [...workspace.crateDeps(entryCrate).values()].filter(item => !item.external && item.crate)) {
    const inner = [...workspace.crateDeps(dep.crate).values()].filter(item => !item.external).map(item => item.codeName);
    if (inner.length) gaps.push({code: 'rust-library-calls-unscanned', detail: `Calls the crate ${dep.codeName} makes into ${inner.sort().join(', ')} are not inventoried: only the entry's crate is scanned for call sites.`, anchors: []});
  }
  const candidates = [], installs = new Map();
  for (const entry of found.values()) {
    const findings = [...entry.findings.values()].sort((left, right) => left.code < right.code ? -1 : left.code > right.code ? 1 : left.detail < right.detail ? -1 : 1).slice(0, 16);
    const coordinate = {kind: 'module', language: 'rust', importer: entry.importer, specifier: entry.specifier, exportName: entry.exportName};
    candidates.push({tier: 'module', coordinate, anchors: [...entry.anchors.values()].slice(0, 32), operations: [...entry.operations.keys()].sort(), capabilities: [...RUST_CAPABILITIES], completeness: findings.length ? 'open' : 'exact', openFindings: findings});
    if (!findings.length) installs.set(coordinateKey(coordinate), {kind: entry.kind, target: entry.target, operations: entry.operations, sites: [...entry.sites]});
  }
  return {candidates, gaps, installs, workspace, entryCrate};
}

export function coordinateKey(coordinate) { return [coordinate.importer, coordinate.specifier, coordinate.exportName].join('\0'); }

/** Every function with a body among `items`, with its enclosing impl or trait. */
function functionsOf(items, owner = {}) {
  const out = [];
  for (const item of items) {
    if (testOnly(item)) continue;
    if (item.kind === 'fn' && item.body) out.push({fn: item, ...owner});
    if (item.kind === 'impl') out.push(...functionsOf(item.items, {impl: item}));
    if (item.kind === 'trait') out.push(...functionsOf(item.items, {trait: item}));
  }
  return out;
}

function anchorOf(unit, startLine, endLine) { return {path: unit.file, startLine, endLine, sourceDigest: unit.digest}; }

function entryOf(found, importer, target, kind) {
  const specifier = specifierOf(target.module);
  const exportName = target.item.name;
  const key = [importer, specifier, exportName].join('\0');
  if (!found.has(key)) found.set(key, {importer, specifier, exportName, kind, target, anchors: new Map(), operations: new Map(), findings: new Map(), sites: []});
  return found.get(key);
}
function addFinding(entry, code, detail) { entry.findings.set(`${code}\0${detail}`, {code, detail}); }

/** Records one call site of `operation` on `target`, with what it takes to install it. */
function record(context, found, module, unit, call) {
  const {target, kind, operation, startLine, endLine, finding, start, end} = call;
  const entry = entryOf(found, module.file, target, kind);
  entry.anchors.set(`${startLine}:${endLine}`, anchorOf(unit, startLine, endLine));
  if (!entry.operations.has(operation)) entry.operations.set(operation, validateOperation(context, target, kind, operation, entry));
  const checked = entry.operations.get(operation);
  if (finding) addFinding(entry, finding.code, finding.detail);
  entry.sites.push({file: unit.file, start, end, operation, async: checked?.async ?? false, startLine, endLine});
}

/** The bindings a body introduces, in order: {name, at (token index), type, init: [from, to] | null, known}. */
function bindingsOf(tokens, open, close) {
  const out = [];
  for (let at = open + 1; at < close; at += 1) {
    const token = tokens[at];
    if (token.t === 'id' && token.v === 'let' && !token.raw) {
      let end = at + 1, colon = -1, equals = -1;
      for (; end < close; end += 1) {
        const item = tokens[end];
        if (item.t !== 'p') continue;
        if (['(', '[', '{'].includes(item.v)) { end = matching(tokens, end); continue; }
        if (item.v === '<') { end = matchingAngle(tokens, end); continue; }
        if (item.v === ':' && colon < 0 && equals < 0) colon = end;
        else if (item.v === '=' && equals < 0) equals = end;
        else if (item.v === ';') break;
      }
      const patternEnd = colon > 0 ? colon : equals > 0 ? equals : end;
      const pattern = tokens.slice(at + 1, patternEnd).filter(item => !(item.t === 'id' && item.v === 'mut'));
      const type = colon > 0 ? parseType(tokens, colon + 1, equals > 0 ? equals : end) : null;
      if (pattern.length === 1 && pattern[0].t === 'id') out.push({name: pattern[0].v, at, type, init: equals > 0 ? [equals + 1, end] : null, known: true});
      else for (const [index, item] of pattern.entries()) if (item.t === 'id' && !isKeyword(item) && !['(', '{', '::'].includes(pattern[index + 1]?.v)) out.push({name: item.v, at, type: null, init: null, known: false});
    } else if (token.t === 'p' && token.v === '|' && ['(', ',', '=', '{', ';', '=>', 'move'].includes(tokens[at - 1]?.v)) {
      let end = at + 1;
      while (end < close && !(tokens[end].t === 'p' && tokens[end].v === '|')) { if (['(', '[', '{'].includes(tokens[end].v) && tokens[end].t === 'p') end = matching(tokens, end); end += 1; }
      for (const [from, to] of splitTop(tokens, at + 1, end)) {
        const colon = tokens.slice(from, to).findIndex(item => item.t === 'p' && item.v === ':');
        const names = tokens.slice(from, colon >= 0 ? from + colon : to).filter(item => item.t === 'id' && !isKeyword(item));
        if (names.length === 1) out.push({name: names[0].v, at, type: colon >= 0 ? parseType(tokens, from + colon + 1, to) : null, init: null, known: colon >= 0});
        else for (const name of names) out.push({name: name.v, at, type: null, init: null, known: false});
      }
      at = end;
    } else if (token.t === 'id' && token.v === 'for' && !token.raw) {
      let end = at + 1;
      while (end < close && !(tokens[end].t === 'id' && tokens[end].v === 'in')) end += 1;
      for (const item of tokens.slice(at + 1, end)) if (item.t === 'id' && !isKeyword(item)) out.push({name: item.v, at, type: null, init: null, known: false});
    }
  }
  return out;
}

/** The innermost macro invocation around token `at`, or null. */
function macroAround(macros, at) { return macros.filter(item => at > item.open && at < item.close).sort((left, right) => (left.close - left.open) - (right.close - right.open))[0] ?? null; }

function scanBody(context, module, fn, owner, found, externals) {
  const unit = module.unit, tokens = unit.tokens;
  const {open, close} = fn.body;
  const bindings = bindingsOf(tokens, open, close);
  const macros = [];
  for (let at = open + 1; at < close; at += 1) {
    if (tokens[at].t === 'id' && tokens[at + 1]?.v === '!' && tokens[at + 1].t === 'p' && ['(', '[', '{'].includes(tokens[at + 2]?.v) && tokens[at + 2].t === 'p') {
      let start = at;
      while (tokens[start - 1]?.v === '::' && tokens[start - 2]?.t === 'id') start -= 2;
      macros.push({name: tokens[at].v, start, at, open: at + 2, close: matching(tokens, at + 2)});
    }
  }
  const scope = {module, fn, owner, bindings, tokens};
  const rewriting = [...fn.attrs, ...(owner?.attrs ?? [])].find(attr => !INERT_ATTRIBUTES.test(attr.path) && !BODY_PRESERVING.has(attr.path));
  for (let at = open + 1; at < close; at += 1) {
    const token = tokens[at], previous = tokens[at - 1];
    const macro = macroAround(macros, at);
    const inMacro = rewriting ? {code: 'rust-macro-call', detail: `The call is inside ${fn.name}, which #[${rewriting.path}] may rewrite; the adapter cannot see its expansion.`}
      : macro && !EXPRESSION_MACROS.has(macro.name) ? {code: 'rust-macro-call', detail: `The call is inside the ${macro.name}! macro, whose expansion the adapter cannot see.`} : null;
    // Path expressions: `a::b::c`, `::a::b`, `Type::method`.
    const pathStart = (token.t === 'id' && !isKeyword(token)) || (token.t === 'id' && ['crate', 'self', 'super', 'Self'].includes(token.v)) || (token.t === 'p' && token.v === '::' && tokens[at + 1]?.t === 'id');
    if (pathStart && !(previous?.t === 'p' && ['.', '::'].includes(previous.v)) && !(previous?.t === 'id' && ['fn', 'struct', 'enum', 'trait', 'mod', 'type', 'impl', 'use', 'macro_rules', 'let', 'const', 'static'].includes(previous.v)) && previous?.t !== 'lt') {
      const segments = [];
      let cursor = at;
      const global = token.t === 'p';
      if (global) cursor += 1;
      while (tokens[cursor]?.t === 'id') {
        segments.push(tokens[cursor].v);
        cursor += 1;
        if (tokens[cursor]?.v === '::' && tokens[cursor + 1]?.v === '<') cursor = matchingAngle(tokens, cursor + 1) + 1;
        if (tokens[cursor]?.v === '::' && tokens[cursor + 1]?.t === 'id') { cursor += 1; continue; }
        break;
      }
      const next = tokens[cursor];
      const local = segments.length === 1 && !global && (bindings.some(binding => binding.name === segments[0] && binding.at < at) || fn.params.some(param => param.name === segments[0] || param.wrapper?.bindings.includes(segments[0])));
      const field = segments.length === 1 && next?.t === 'p' && next.v === ':';
      if (segments.length && !local && !field && segments[0] !== 'self') {
        const resolved = global ? context.resolver.lookupGlobal(module, segments) : context.resolver.resolveIn(module, segments);
        const exported = next?.t === 'p' && next.v === '!' ? exportedMacro(context, module, segments) : null;
        if (exported) {
          const entry = entryOf(found, module.file, exported, 'macro');
          entry.anchors.set(`${token.l}:${token.l}`, anchorOf(unit, token.l, token.l));
          entry.operations.set(exported.item.name, null);
          addFinding(entry, 'rust-macro-call', `${segments.join('::')}! is a macro of ${exported.module.crate.name}: its expansion is not a function the adapter can replace.`);
        } else if (resolved?.kind === 'external') { const anchors = externals.get(resolved.crate) ?? new Map(); anchors.set(token.l, anchorOf(unit, token.l, token.l)); externals.set(resolved.crate, anchors); }
        else if (resolved && resolved.kind !== 'std') {
          const isCall = next?.t === 'p' && next.v === '(';
          const isMacro = next?.t === 'p' && next.v === '!';
          const target = callTarget(context, resolved);
          const call = target && target.target.module.crate !== context.entryCrate ? target : null;
          if (call && isCall) {
            const close = matching(tokens, cursor);
            record(context, found, module, unit, {...call, startLine: token.l, endLine: tokens[close].l, start: at, end: close, finding: inMacro});
          } else if (call && !isCall && !isMacro && !(next?.t === 'p' && next.v === '{')) {
            record(context, found, module, unit, {...call, startLine: token.l, endLine: tokens[cursor - 1].l, start: at, end: cursor - 1,
              finding: {code: 'rust-function-pointer', detail: `${segments.join('::')} is used as a function value, so calls through that value are not proven call sites.`}});
          }
        }
      }
      if (segments.length) { at = Math.max(at, cursor - 1); continue; }
    }
    // Method calls: `receiver.name(..)` or `receiver.name::<..>(..)`.
    if (token.t === 'p' && token.v === '.' && tokens[at + 1]?.t === 'id' && tokens[at + 1].v !== 'await') {
      const name = tokens[at + 1].v;
      let cursor = at + 2;
      if (tokens[cursor]?.v === '::' && tokens[cursor + 1]?.v === '<') cursor = matchingAngle(tokens, cursor + 1) + 1;
      if (!(tokens[cursor]?.t === 'p' && tokens[cursor].v === '(')) continue;
      const close = matching(tokens, cursor);
      const called = receiverChain(tokens, at) ? null : callReceiver(context, module, tokens, at);
      const chain = receiverChain(tokens, at) ?? (called ? {names: [], start: called.start} : null);
      const receiver = called ? called.typed : chain ? receiverType(context, scope, chain.names, chain.start) : null;
      const methodCall = receiver ? methodTarget(context, receiver, name) : null;
      if (methodCall && methodCall !== 'none') record(context, found, module, unit, {...methodCall, startLine: tokens[chain.start].l, endLine: tokens[close].l, start: chain.start, end: close, finding: inMacro});
      else if (!receiver) {
        for (const trait of importedTraitsWith(context, module, name)) {
          record(context, found, module, unit, {target: trait, kind: 'trait', operation: name, startLine: tokens[at + 1].l, endLine: tokens[close].l, start: at, end: close,
            finding: {code: 'rust-dyn-trait-dispatch-unproven', detail: `The receiver of .${name}() has no type the source fixes, so the call is not proven to dispatch to ${trait.item.name}.`}});
        }
      }
    }
  }
}

/** The #[macro_export] macro of a repository crate a macro invocation names, or null. */
function exportedMacro(context, module, segments) {
  let names = segments;
  if (names.length === 1) {
    const use = usesOf(module).find(entry => !entry.glob && (entry.alias ?? entry.path.at(-1)) === names[0]);
    if (!use) return null;
    names = use.path;
  }
  const dep = context.workspace.crateDeps(module.crate).get(names[0]);
  if (!dep || dep.external || !dep.crate || names.length !== 2) return null;
  for (const owner of dep.crate.modules) {
    const item = owner.items.find(entry => entry.kind === 'macro' && entry.name === names[1] && entry.attrs.some(attr => attr.path === 'macro_export'));
    if (item) return {kind: 'item', item, module: dep.crate.modules[0]};
  }
  return null;
}

/** Calls inside a macro_rules! body of the entry's crate are only seen through the macro's expansions. */
function scanMacroDefinition(context, module, item, found) {
  const tokens = module.unit.tokens;
  for (let at = item.body.open + 1; at < item.body.close; at += 1) {
    if (tokens[at].t !== 'id' || tokens[at - 1]?.v === '::' || tokens[at - 1]?.v === '.' || tokens[at - 1]?.v === '$') continue;
    const segments = [];
    let cursor = at;
    while (tokens[cursor]?.t === 'id') { segments.push(tokens[cursor].v); cursor += 1; if (tokens[cursor]?.v === '::' && tokens[cursor + 1]?.t === 'id') { cursor += 1; continue; } break; }
    if (segments.length > 1 && tokens[cursor]?.v === '(') {
      const resolved = context.resolver.resolveIn(module, segments);
      const call = resolved ? callTarget(context, resolved) : null;
      if (call) record(context, found, module, module.unit, {...call, startLine: tokens[at].l, endLine: tokens[matching(tokens, cursor)].l, start: at, end: matching(tokens, cursor),
        finding: {code: 'rust-macro-call', detail: `The call is inside the definition of the ${item.name}! macro, so its call sites are the macro's expansions, which the adapter cannot see.`}});
    }
    at = cursor - 1;
  }
}

/** What a resolved path calls: a free function, an inherent method of a repository type, or a trait method. */
function callTarget(context, resolved) {
  if (resolved.kind === 'item' && resolved.item.kind === 'fn') return {target: resolved, kind: 'function', operation: resolved.item.name};
  if (resolved.kind !== 'assoc') return null;
  const owner = resolved.owner;
  if (owner.item.kind === 'trait') return traitMethod(owner, resolved.name) ? {target: owner, kind: 'trait', operation: resolved.name} : null;
  if (owner.item.kind === 'struct' || owner.item.kind === 'enum') {
    if (inherentMethod(context, owner, resolved.name)) return {target: owner, kind: 'method', operation: resolved.name};
    const traits = implementedTraits(context, owner).filter(trait => traitMethod(trait, resolved.name));
    if (traits.length === 1) return {target: traits[0], kind: 'trait', operation: resolved.name};
  }
  return null;
}

/** The receiver of the method call whose `.` is at `dot`: a chain `a.b.c` of names, or null. */
function receiverChain(tokens, dot) {
  const names = [];
  let at = dot - 1;
  while (at >= 0 && tokens[at].t === 'id' && (!isKeyword(tokens[at]) || tokens[at].v === 'self')) {
    names.unshift(tokens[at].v);
    if (tokens[at - 1]?.t === 'p' && tokens[at - 1].v === '.') { at -= 2; continue; }
    break;
  }
  if (!names.length || (tokens[at - 1]?.t === 'p' && ['::', '.'].includes(tokens[at - 1].v))) return null;
  return {names, start: at};
}

/** The type of a receiver chain at token `at`, as {type, module, generics} or null. */
function receiverType(context, scope, names, at) {
  let current = variableType(context, scope, names[0], at, 0);
  for (const field of names.slice(1)) {
    if (!current) return null;
    const struct = structOf(context, current);
    const declared = struct?.item.fields?.find(item => item.name === field);
    if (!declared) return null;
    current = {type: declared.type, module: struct.module, generics: []};
  }
  return current;
}

function variableType(context, scope, name, at, depth) {
  if (depth > 6) return null;
  const {module, fn, owner, bindings, tokens} = scope;
  const generics = [...(fn.generics ?? []), ...(owner?.generics ?? [])].filter(item => item.kind === 'type');
  const where = [...(fn.where ?? []), ...(owner?.where ?? [])];
  const withScope = type => type ? {type, module, generics, where, selfType: owner?.kind === 'impl' ? owner.selfType : null} : null;
  if (name === 'self') {
    if (owner?.kind === 'impl') return withScope(owner.selfType);
    return null;
  }
  const binding = bindings.filter(item => item.name === name && item.at < at).at(-1);
  if (binding) {
    if (!binding.known) return null;
    if (binding.type) return withScope(binding.type);
    return binding.init ? initType(context, scope, binding.init, depth) : null;
  }
  const param = fn.params.find(item => item.name === name);
  if (param) return withScope(param.type);
  const wrapped = fn.params.find(item => item.wrapper?.bindings.length === 1 && item.wrapper.bindings[0] === name && EXTRACTORS.has(item.wrapper.name));
  if (wrapped?.type?.kind === 'path' && wrapped.type.segments.at(-1).name === wrapped.wrapper.name && wrapped.type.segments.at(-1).args.length === 1) return withScope(wrapped.type.segments.at(-1).args[0]);
  return null;
}

/** The type a `let` initializer fixes: a constructor or literal of a known type, a wrapper of one, or another variable. */
function initType(context, scope, [from, to], depth) {
  const {module, tokens} = scope;
  let at = from;
  while (tokens[at]?.v === '&' || tokens[at]?.v === 'mut') at += 1;
  const segments = [];
  let cursor = at;
  while (tokens[cursor]?.t === 'id') { segments.push(tokens[cursor].v); cursor += 1; if (tokens[cursor]?.v === '::' && tokens[cursor + 1]?.t === 'id') { cursor += 1; continue; } break; }
  if (!segments.length) return null;
  const next = tokens[cursor];
  const typed = type => ({type, module, generics: [], where: []});
  if (segments.length === 1 && cursor === to) return variableType(context, scope, segments[0], from, depth + 1);
  if (segments.length === 2 && TRANSPARENT.has(segments[0]) && segments[1] === 'new' && next?.v === '(') {
    const close = matching(tokens, cursor);
    return close === to - 1 || close === to ? initType(context, scope, [cursor + 1, close], depth + 1) : null;
  }
  const resolved = context.resolver.resolveIn(module, segments);
  if (resolved?.kind === 'item' && ['struct', 'enum'].includes(resolved.item.kind) && (next?.v === '{' || cursor === to)) return typed(pathType(segments));
  if (next?.v === '(' && matching(tokens, cursor) >= to - 1) return callType(context, module, segments, resolved);
  return null;
}

const pathType = names => ({kind: 'path', global: false, segments: names.map(name => ({name, args: []}))});
/** The repository type a call of a path returns: a constructor returning Self, or a function returning a named type. */
function callType(context, module, segments, resolved) {
  if (resolved?.kind === 'assoc' && ['struct', 'enum'].includes(resolved.owner.item.kind)) {
    const ret = inherentMethod(context, resolved.owner, resolved.name)?.fn.ret?.type;
    const returnsSelf = ret?.kind === 'path' && ret.segments.length === 1 && (ret.segments[0].name === 'Self' || ret.segments[0].name === resolved.owner.item.name) && !ret.segments[0].args.length;
    return returnsSelf ? {type: pathType(segments.slice(0, -1)), module, generics: [], where: []} : null;
  }
  if (resolved?.kind === 'item' && resolved.item.kind === 'fn' && resolved.item.ret?.type?.kind === 'path' && !resolved.item.generics.some(param => param.kind !== 'lifetime'))
    return {type: resolved.item.ret.type, module: resolved.module, generics: [], where: []};
  return null;
}
/** The receiver `path(..).method(..)`: the call's start and the type it returns, or null. */
function callReceiver(context, module, tokens, dot) {
  if (!(tokens[dot - 1]?.t === 'p' && tokens[dot - 1].v === ')')) return null;
  let open = dot - 1, depth = 0;
  for (; open >= 0; open -= 1) {
    const token = tokens[open];
    if (token.t !== 'p') continue;
    if ([')', ']', '}'].includes(token.v)) depth += 1;
    else if (['(', '[', '{'].includes(token.v)) { depth -= 1; if (!depth) break; }
  }
  const segments = [];
  let at = open - 1;
  while (tokens[at]?.t === 'id') { segments.unshift(tokens[at].v); if (tokens[at - 1]?.v === '::' && tokens[at - 2]?.t === 'id') { at -= 2; continue; } break; }
  if (!segments.length || ['.', '::'].includes(tokens[at - 1]?.v)) return null;
  const typed = callType(context, module, segments, context.resolver.resolveIn(module, segments));
  return typed ? {typed, start: at} : null;
}

/** Strips references and the wrappers a method call sees through. */
function peel(type) {
  let current = type;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (current.kind === 'ref') { current = current.type; continue; }
    const last = current.kind === 'path' ? current.segments.at(-1) : null;
    if (last && TRANSPARENT.has(last.name) && last.args.length === 1 && last.args[0].kind) { current = last.args[0]; continue; }
    break;
  }
  return current;
}

/** The repository struct a receiver value has, or null. */
function structOf(context, typed) {
  const type = peel(typed.type);
  const selfType = type?.kind === 'path' && type.segments.length === 1 && type.segments[0].name === 'Self' ? typed.selfType : type;
  const resolved = context.resolver.resolveType(typed.module, selfType);
  return resolved?.kind === 'item' && resolved.item.kind === 'struct' ? resolved : null;
}

/** The repository traits a type expression's bounds name (dyn, impl, a generic parameter). */
function boundTraits(context, typed, type) {
  let bounds = null;
  if (type.kind === 'dyn' || type.kind === 'impl') bounds = type.bounds;
  else if (type.kind === 'path' && type.segments.length === 1 && !type.segments[0].args.length) {
    const name = type.segments[0].name;
    const params = (typed.generics ?? []).filter(item => item.name === name);
    const clauses = (typed.where ?? []).filter(item => item.type?.kind === 'path' && item.type.segments.length === 1 && item.type.segments[0].name === name);
    if (params.length || clauses.length) bounds = [...params.flatMap(item => item.bounds ?? []), ...clauses.flatMap(item => item.bounds)];
  }
  if (bounds === null) return null;
  return bounds.filter(bound => bound.path).map(bound => context.resolver.resolveType(typed.module, bound.path)).filter(item => item?.kind === 'item' && item.item.kind === 'trait');
}

/** The cut target of `.name()` on a receiver of known type, or 'none' when the method is not a repository boundary. */
function methodTarget(context, typed, name) {
  const type = peel(typed.type);
  if (!type) return null;
  const bounds = boundTraits(context, typed, type);
  if (bounds) {
    const owners = uniqueTraits(bounds.flatMap(trait => withSupertraits(context, trait)).filter(trait => traitMethod(trait, name)));
    return owners.length === 1 ? {target: owners[0], kind: 'trait', operation: name} : 'none';
  }
  const selfType = type.kind === 'path' && type.segments.length === 1 && type.segments[0].name === 'Self' ? typed.selfType : type;
  const resolved = context.resolver.resolveType(typed.module, selfType);
  if (resolved?.kind !== 'item' || !['struct', 'enum'].includes(resolved.item.kind)) return resolved ? 'none' : null;
  const local = resolved.module.crate === context.entryCrate;
  if (!local && inherentMethod(context, resolved, name)) return {target: resolved, kind: 'method', operation: name};
  const traits = implementedTraits(context, resolved).filter(trait => trait.module.crate !== context.entryCrate && traitMethod(trait, name));
  return traits.length === 1 ? {target: traits[0], kind: 'trait', operation: name} : 'none';
}

function uniqueTraits(traits) { const seen = new Set(); return traits.filter(trait => { const key = `${trait.module.file}\0${trait.item.name}`; if (seen.has(key)) return false; seen.add(key); return true; }); }
function withSupertraits(context, trait, depth = 0) {
  if (depth > 8) return [trait];
  return [trait, ...(trait.item.supertraits ?? []).filter(bound => bound.path).map(bound => context.resolver.resolveType(trait.module, bound.path)).filter(item => item?.kind === 'item' && item.item.kind === 'trait').flatMap(item => withSupertraits(context, item, depth + 1))];
}

/** Repository traits imported by name into `module` that declare `name`. */
function importedTraitsWith(context, module, name) {
  const out = [];
  for (const use of usesOf(module)) {
    if (use.glob) continue;
    const resolved = context.resolver.resolveIn(module, use.path);
    if (resolved?.kind === 'item' && resolved.item.kind === 'trait' && resolved.module.crate !== context.entryCrate && traitMethod(resolved, name)) out.push(resolved);
  }
  return uniqueTraits(out);
}

function traitMethod(trait, name) { return trait.item.items.find(item => item.kind === 'fn' && item.name === name) ?? null; }

/** Every repository crate of the build: the entry's crate and every crate it reaches through path dependencies. */
function buildCrates(context) {
  if (context.crates) return context.crates;
  const out = [], seen = new Set();
  const visit = crate => {
    if (!crate || seen.has(crate.key)) return;
    seen.add(crate.key);
    out.push(crate);
    for (const dep of context.workspace.crateDeps(crate).values()) if (!dep.external) visit(dep.crate);
  };
  visit(context.entryCrate);
  context.crates = out;
  return out;
}

/** Every impl block of the build, with its trait and self type resolved. */
function allImpls(context) {
  if (context.impls) return context.impls;
  const impls = [];
  for (const crate of buildCrates(context)) for (const module of crate.modules) {
    const visit = items => {
      for (const item of items) {
        if (testOnly(item)) continue;
        if (item.kind === 'impl' && !item.negative) {
          const generics = item.generics.filter(param => param.kind === 'type').map(param => param.name);
          const blanket = item.selfType?.kind === 'path' && item.selfType.segments.length === 1 && generics.includes(item.selfType.segments[0].name);
          impls.push({module, item, trait: item.trait ? context.resolver.resolveType(module, item.trait) : null, self: blanket ? {kind: 'blanket'} : context.resolver.resolveType(module, item.selfType)});
        }
      }
    };
    visit(module.items);
  }
  context.impls = impls;
  return impls;
}
const same = (left, right) => left?.kind === 'item' && right?.kind === 'item' && left.item === right.item;

function inherentMethod(context, owner, name) {
  for (const impl of allImpls(context)) {
    if (impl.trait || !same(impl.self, owner)) continue;
    const fn = impl.item.items.find(item => item.kind === 'fn' && item.name === name);
    if (fn) return {fn, impl};
  }
  return null;
}
function implementedTraits(context, owner) {
  return uniqueTraits(allImpls(context).filter(impl => impl.trait?.kind === 'item' && impl.trait.item.kind === 'trait' && (same(impl.self, owner))).map(impl => impl.trait));
}

// ---------------------------------------------------------------------------
// What an exact cut needs: the signature converts and nothing hides the call.

/** Checks one operation of a target; adds findings to `entry` and returns {async, functions} for the installer. */
function validateOperation(context, target, kind, operation, entry) {
  if (kind === 'macro') return null;
  const add = (code, detail) => addFinding(entry, code, detail);
  const where = `${target.item.name}${kind === 'function' ? '' : `::${operation}`}`;
  let definitions = [];
  if (kind === 'function') definitions = [{fn: target.item, module: target.module, impl: null, generics: []}];
  if (kind === 'method') {
    const found = inherentMethod(context, target, operation);
    if (found) definitions = [{fn: found.fn, module: found.impl.module, impl: found.impl, selfType: found.impl.item.selfType, generics: found.impl.item.generics}];
    if (target.item.generics.some(param => param.kind !== 'lifetime')) add('rust-generic-function', `${target.item.name} is generic, so a call's argument and return types are not fixed by the source.`);
  }
  let declaration = null;
  if (kind === 'trait') {
    declaration = traitMethod(target, operation);
    if (target.item.generics.some(param => param.kind !== 'lifetime')) add('rust-generic-function', `The trait ${target.item.name} is generic, so a call's argument and return types are not fixed by the source.`);
    if (target.item.attrs.some(attr => !INERT_ATTRIBUTES.test(attr.path))) attributeFinding(add, target.item, `the trait ${target.item.name}`);
    const impls = allImpls(context).filter(impl => same(impl.trait, target));
    for (const impl of impls) {
      const fn = impl.item.items.find(item => item.kind === 'fn' && item.name === operation);
      if (impl.item.attrs.some(attr => !INERT_ATTRIBUTES.test(attr.path))) attributeFinding(add, impl.item, `an impl of ${target.item.name}`);
      if (fn) definitions.push({fn, module: impl.module, impl, selfType: impl.item.selfType, generics: []});
    }
    if (declaration?.body && impls.some(impl => !impl.item.items.some(item => item.kind === 'fn' && item.name === operation))) definitions.push({fn: declaration, module: target.module, impl: null, generics: [], selfType: null});
    for (const crate of buildCrates(context)) for (const module of crate.modules) for (const item of module.items) {
      if (item.kind === 'macro' && module.unit.tokens.slice(item.body.open, item.body.close).some(token => token.t === 'id' && token.v === target.item.name) && module.unit.tokens.slice(item.body.open, item.body.close).some(token => token.t === 'id' && token.v === 'impl'))
        add('rust-trait-impl-unproven', `The macro ${item.name}! in ${module.file} may implement ${target.item.name}; implementations a macro generates are not seen, so dispatch to them is not proven.`);
      if (derives(item).has(target.item.name)) add('rust-trait-impl-unproven', `${item.name} derives ${target.item.name}; a derived implementation is not seen, so dispatch to it is not proven.`);
    }
    if (!declaration) return null;
  }
  const signature = declaration ?? definitions[0]?.fn;
  if (!signature) return null;
  const module = declaration ? target.module : definitions[0].module;
  const selfType = kind === 'trait' ? null : definitions[0]?.selfType ?? null;
  const fn = signature;
  if (fn.qualifiers?.unsafe || fn.qualifiers?.extern) add('rust-unsafe-extern', `${where} is ${fn.qualifiers.unsafe ? 'unsafe' : 'an extern function'}; the adapter does not replace unsafe or foreign functions.`);
  if (fn.qualifiers?.const) add('rust-const-function', `${where} is a const fn; a control cannot answer a call evaluated at compile time.`);
  if (fn.generics.some(param => param.kind !== 'lifetime') || definitions.some(item => item.generics.some(param => param.kind !== 'lifetime') && kind === 'method'))
    add('rust-generic-function', `${where} has type parameters, so a call's argument and return types are not fixed by the source.`);
  for (const definition of definitions) if (definition.fn.attrs.some(attr => !INERT_ATTRIBUTES.test(attr.path))) attributeFinding(add, definition.fn, where);
  const typeScope = {module, selfType, selfModule: definitions[0]?.module ?? module};
  const generic = [...entry.findings.values()].some(finding => finding.code === 'rust-generic-function');
  for (const param of generic ? [] : fn.params) {
    if (param.self) continue;
    if (!param.name) { add('rust-parameter-pattern', `A parameter of ${where} is a pattern, not a name, so its value cannot be passed to the control.`); continue; }
    if (param.type?.kind === 'ref' && param.type.mutable) add('rust-mutable-argument', `${where} takes ${param.name} by mutable reference; a control cannot write back into the caller's value.`);
    if (containsImpl(param.type)) { add('rust-generic-function', `${where} takes ${param.name}: ${typeText(param.type)}, an anonymous generic.`); continue; }
    const result = convertible(context, typeScope, param.type, 'to', new Map());
    if (!result.ok) add('rust-type-unconvertible', `${where} takes ${param.name}: ${typeText(param.type)}, which does not convert to JSON (${result.reason}).`);
  }
  for (const definition of definitions) {
    for (const [index, param] of definition.fn.params.entries()) if (!param.self && !param.name && fn.params[index]?.name) add('rust-parameter-pattern', `An implementation of ${where} binds a parameter with a pattern, so its value cannot be passed to the control.`);
  }
  const ret = fn.ret?.type ?? {kind: 'tuple', items: []};
  let returns = null;
  if (ret.kind === 'impl') {
    const future = ret.bounds.some(bound => bound.path?.segments.at(-1).name === 'Future');
    add(future ? 'rust-async-runtime-unknown' : 'rust-impl-trait-return', future ? `${where} returns impl Future; only an async fn's future is answered by the guest.` : `${where} returns ${typeText(ret)}, an opaque type a control cannot build.`);
  } else if (generic) {
    returns = null;
  } else if (isBoxedFuture(ret)) add('rust-async-runtime-unknown', `${where} returns a boxed future; only an async fn's future is answered by the guest.`);
  else {
    returns = returnShape(context, typeScope, ret);
    if (!returns.ok) add('rust-type-unconvertible', `${where} returns ${typeText(ret)}, which cannot be built from a controlled outcome (${returns.reason}).`);
  }
  return {async: Boolean(fn.qualifiers?.async), definitions, declaration, returns, module, needs: [...(entry.findings.size ? [] : collectNeeds(context, typeScope, fn, returns))]};
}

function attributeFinding(add, item, where) {
  const attr = item.attrs.find(entry => !INERT_ATTRIBUTES.test(entry.path));
  if (/(?:^|::)async_trait$/u.test(attr.path)) add('rust-async-runtime-unknown', `#[${attr.path}] on ${where} rewrites async methods into boxed futures the guest does not answer.`);
  else add('rust-macro-call', `#[${attr.path}] on ${where} is an attribute macro or tool attribute that may rewrite the function; the adapter cannot see its expansion.`);
}
function containsImpl(type) {
  if (!type) return false;
  if (type.kind === 'impl') return true;
  if (type.kind === 'ref' || type.kind === 'array' || type.kind === 'slice') return containsImpl(type.type);
  if (type.kind === 'tuple') return type.items.some(containsImpl);
  if (type.kind === 'path') return type.segments.some(segment => segment.args.some(arg => arg.kind && containsImpl(arg)));
  return false;
}
function isBoxedFuture(type) {
  const text = typeText(type);
  return /\bFuture\b/u.test(text) || /\bBoxFuture\b/u.test(text);
}

/** The repository type item a path names in a scope, expanding `Self`. */
function repositoryType(context, scope, type) {
  if (type?.kind !== 'path') return null;
  if (type.segments.length === 1 && type.segments[0].name === 'Self' && scope.selfType) return context.resolver.resolveType(scope.selfModule, scope.selfType);
  return context.resolver.resolveType(scope.module, type);
}

/** The std type a path names, by its last segment, when the path is std's or an unshadowed prelude name. */
function stdName(context, scope, type) {
  if (type?.kind !== 'path') return null;
  const resolved = context.resolver.resolveType(scope.module, type);
  if (resolved === null) return type.segments.length === 1 ? type.segments[0].name : null;
  if (resolved.kind === 'std') return type.segments.at(-1).name;
  return null;
}

/** Whether a type converts to (`to`) or from (`from`) JSON: {ok, reason}. */
function convertible(context, scope, type, direction, seen) {
  const fail = reason => ({ok: false, reason});
  if (!type) return fail('its type is not readable');
  switch (type.kind) {
    case 'ref': return direction === 'to' ? convertible(context, scope, type.type, direction, seen) : fail('a borrowed value cannot be built from JSON');
    case 'tuple': for (const item of type.items) { const result = convertible(context, scope, item, direction, seen); if (!result.ok) return result; } return {ok: true};
    case 'array': return convertible(context, scope, type.type, direction, seen);
    case 'slice': return direction === 'to' ? convertible(context, scope, type.type, direction, seen) : fail('a slice cannot be built from JSON');
    case 'path': break;
    default: return fail(`${typeText(type)} has no JSON form`);
  }
  const last = type.segments.at(-1);
  const args = last.args.filter(arg => arg.kind);
  const repo = repositoryType(context, scope, type);
  if (repo?.kind === 'item' && repo.item.kind === 'type') return aliasConvertible(context, repo, type, direction, seen);
  if (repo?.kind === 'item' && (repo.item.kind === 'struct' || repo.item.kind === 'enum')) return userTypeConvertible(context, repo, direction, seen);
  if (repo && repo.kind !== 'std') return fail(repo.kind === 'external' ? `${typeText(type)} is defined outside the repository` : `${typeText(type)} is not a data type`);
  const name = stdName(context, scope, type);
  if (name === 'str') return direction === 'to' ? {ok: true} : fail('a borrowed str cannot be built from JSON');
  if (SCALARS.has(name) && !args.length) return {ok: true};
  if (CONTAINERS.has(name) && args.length === 1) return convertible(context, scope, args[0], direction, seen);
  if (MAPS.has(name) && args.length === 2) {
    const key = args[0].kind === 'ref' ? (direction === 'to' && stdName(context, scope, args[0].type) === 'str' ? 'str' : null) : stdName(context, scope, args[0]);
    if (!(key === 'str' || key === 'String' || key === 'char' || key === 'bool' || INTEGERS.has(key))) return fail(`the map key ${typeText(args[0])} is not a string, character, boolean or integer`);
    return convertible(context, scope, args[1], direction, seen);
  }
  return fail(`${typeText(type)} is not a type the guest converts`);
}

function aliasConvertible(context, alias, used, direction, seen) {
  const expanded = expandAlias(alias, used);
  if (!expanded) return {ok: false, reason: `the alias ${alias.item.name} is generic in a way the adapter does not expand`};
  return convertible(context, {module: alias.module, selfType: null, selfModule: alias.module}, expanded, direction, seen);
}
/** Substitutes a type alias's parameters with the arguments it is used with. */
function expandAlias(alias, used) {
  const params = alias.item.generics.filter(param => param.kind === 'type').map(param => param.name);
  const args = used.segments.at(-1).args.filter(arg => arg.kind);
  if (params.length !== args.length || !alias.item.type) return params.length ? null : alias.item.type;
  const map = new Map(params.map((name, index) => [name, args[index]]));
  const substitute = type => {
    if (!type) return type;
    if (type.kind === 'path' && type.segments.length === 1 && map.has(type.segments[0].name) && !type.segments[0].args.length) return map.get(type.segments[0].name);
    if (type.kind === 'path') return {...type, segments: type.segments.map(segment => ({...segment, args: segment.args.map(arg => arg.kind ? substitute(arg) : arg)}))};
    if (type.kind === 'ref' || type.kind === 'array' || type.kind === 'slice') return {...type, type: substitute(type.type)};
    if (type.kind === 'tuple') return {...type, items: type.items.map(substitute)};
    return type;
  };
  return substitute(alias.item.type);
}

function typeKey(target) { return `${target.module.file}\0${target.item.name}\0${target.item.start}`; }
/** A repository struct or enum: converted by serde_json when it derives serde and its crate depends on serde_json, else by a generated impl. */
function userTypeConvertible(context, target, direction, seen) {
  const key = `${typeKey(target)}\0${direction}`;
  if (seen.has(key)) return {ok: true};
  seen.set(key, true);
  const item = target.item;
  if (item.generics.length) return {ok: false, reason: `${item.name} is generic`};
  const serdeTrait = direction === 'to' ? 'Serialize' : 'Deserialize';
  const serdeJson = context.workspace.crateDeps(target.module.crate).has('serde_json');
  if (derives(item).has(serdeTrait) && serdeJson) return {ok: true};
  const serdeAttributes = [...item.attrs, ...(item.fields ?? []).flatMap(field => field.attrs), ...(item.variants ?? []).flatMap(variant => variant.attrs)].some(attr => attr.path === 'serde');
  if (serdeAttributes) return {ok: false, reason: `serde attributes shape ${item.name}'s JSON and its crate does not derive ${serdeTrait} with serde_json available`};
  const scope = {module: target.module, selfType: null, selfModule: target.module};
  if (item.kind === 'enum') {
    if (item.variants.some(variant => variant.shape !== 'unit')) return {ok: false, reason: `${item.name} is an enum with data, which needs serde_json`};
    return {ok: true};
  }
  for (const field of item.fields) {
    const result = convertible(context, scope, field.type, direction, seen);
    if (!result.ok) return {ok: false, reason: `${item.name}.${field.name}: ${result.reason}`};
  }
  return {ok: true};
}

/** How a function's return is built: {ok, kind: 'plain'|'result', error: 'from-failure'|'anyhow'}. */
function returnShape(context, scope, ret) {
  let type = ret;
  let typeScope = scope;
  for (let depth = 0; depth < 4; depth += 1) {
    const repo = repositoryType(context, typeScope, type);
    if (repo?.kind === 'item' && repo.item.kind === 'type') {
      const expanded = expandAlias(repo, type);
      if (!expanded) return {ok: false, reason: `the alias ${repo.item.name} is not expandable`};
      type = expanded;
      typeScope = {module: repo.module, selfType: null, selfModule: repo.module};
      continue;
    }
    break;
  }
  const resolved = type.kind === 'path' ? context.resolver.resolveType(typeScope.module, type) : null;
  const last = type.kind === 'path' ? type.segments.at(-1) : null;
  const args = last?.args.filter(arg => arg.kind) ?? [];
  const isResult = last?.name === 'Result' && (resolved === null || resolved.kind === 'std' || resolved.kind === 'external');
  if (!isResult) {
    const result = convertible(context, typeScope, type, 'from', new Map());
    return result.ok ? {ok: true, kind: 'plain', type, scope: typeScope} : result;
  }
  let ok = args[0], error = args[1];
  if (resolved?.kind === 'external' && resolved.crate === 'anyhow' && args.length === 1) error = {kind: 'path', global: true, segments: [{name: 'anyhow', args: []}, {name: 'Error', args: []}]};
  if (resolved?.kind === 'std' && resolved.path.includes('io') && args.length === 1) error = {kind: 'path', global: true, segments: [{name: 'std', args: []}, {name: 'io', args: []}, {name: 'Error', args: []}]};
  if (!ok || !error) return {ok: false, reason: 'its Result has no error type the source fixes'};
  const value = convertible(context, typeScope, ok, 'from', new Map());
  if (!value.ok) return value;
  const failure = failureShape(context, typeScope, error);
  return failure.ok ? {ok: true, kind: 'result', type: ok, error: failure.error, failureType: failure.type ?? null, scope: typeScope} : failure;
}

/** How a configured failure message becomes the error type. */
function failureShape(context, scope, error) {
  const text = typeText(error).replace(/\s+/gu, ' ');
  const name = stdName(context, scope, error);
  if (name === 'String') return {ok: true, error: 'from-failure'};
  if (/^(?:std::)?(?:boxed::)?Box<dyn (?:std::)?(?:error::)?Error(?: \+ Send \+ Sync)?(?: \+ 'static)?>$/u.test(text)) return {ok: true, error: 'from-failure'};
  if (/^(?:::)?(?:std::)?io::Error$/u.test(text)) return {ok: true, error: 'from-failure'};
  const resolved = repositoryType(context, scope, error);
  if (resolved?.kind === 'external' && resolved.crate === 'anyhow' && resolved.path.at(-1) === 'Error') {
    return context.workspace.crateDeps(scope.module.crate).has('anyhow') ? {ok: true, error: 'anyhow'} : {ok: false, reason: 'anyhow::Error needs the anyhow crate'};
  }
  if (resolved?.kind === 'item' && ['struct', 'enum'].includes(resolved.item.kind) && !resolved.item.generics.length) {
    const from = fromStringImpl(context, resolved);
    if (from) return {ok: true, error: 'from-failure', type: {target: resolved, from}};
    return {ok: false, reason: `${resolved.item.name} has no From<String> or From<&str> implementation the source proves`};
  }
  return {ok: false, reason: `the error type ${text} cannot carry a configured failure message`};
}
function fromStringImpl(context, target) {
  for (const impl of allImpls(context)) {
    const trait = impl.item.trait;
    if (!same(impl.self, target) || trait?.kind !== 'path' || trait.segments.at(-1).name !== 'From' || !(impl.trait === null || impl.trait.kind === 'std')) continue;
    const arg = trait.segments.at(-1).args.find(item => item.kind);
    if (arg?.kind === 'path' && arg.segments.at(-1).name === 'String' && stdName(context, {module: impl.module}, arg) === 'String') return 'string';
    if (arg?.kind === 'ref' && !arg.mutable && stdName(context, {module: impl.module}, arg.type) === 'str') return 'str';
  }
  return null;
}

/** The repository types the installer must give ToJson, FromJson or FromFailure impls. */
function collectNeeds(context, scope, fn, returns) {
  const needs = new Map();
  const visit = (typeScope, type, direction) => {
    if (!type) return;
    if (type.kind === 'ref' || type.kind === 'array' || type.kind === 'slice') return visit(typeScope, type.type, direction);
    if (type.kind === 'tuple') return type.items.forEach(item => visit(typeScope, item, direction));
    if (type.kind !== 'path') return;
    for (const arg of type.segments.at(-1).args) if (arg.kind) visit(typeScope, arg, direction);
    const repo = repositoryType(context, typeScope, type);
    if (repo?.kind === 'item' && repo.item.kind === 'type') { const expanded = expandAlias(repo, type); return visit({module: repo.module, selfType: null, selfModule: repo.module}, expanded, direction); }
    if (repo?.kind !== 'item' || !['struct', 'enum'].includes(repo.item.kind)) return;
    const key = typeKey(repo);
    const need = needs.get(key) ?? {target: repo, to: false, from: false, failure: null};
    if (need[direction]) return;
    need[direction] = true;
    needs.set(key, need);
    const serdeTrait = direction === 'to' ? 'Serialize' : 'Deserialize';
    need.serde ??= {};
    need.serde[direction] = derives(repo.item).has(serdeTrait) && context.workspace.crateDeps(repo.module.crate).has('serde_json');
    if (!need.serde[direction] && repo.item.kind === 'struct') for (const field of repo.item.fields) visit({module: repo.module, selfType: null, selfModule: repo.module}, field.type, direction);
  };
  for (const param of fn.params) if (!param.self) visit(scope, param.type, 'to');
  if (returns?.ok) visit(returns.scope, returns.type, 'from');
  if (returns?.failureType) {
    const key = typeKey(returns.failureType.target);
    const need = needs.get(key) ?? {target: returns.failureType.target, to: false, from: false, failure: null};
    need.failure = returns.failureType.from;
    needs.set(key, need);
  }
  return needs.values();
}

export {createWorkspace};
