import path from 'node:path';
import {createHash} from 'node:crypto';

/**
 * .NET (C#) module-boundary discovery (lexical, from pinned source).
 *
 * A .NET module boundary is a call from a repository file (the importer) to a
 * method of a type declared in the repository's C# source (the project of the
 * entry and the projects it references), other than the importer's own type:
 * - a static call `Type.Method(...)` (or through `using static`);
 * - an instance call `x.Method(...)` where `x` is declared with that type (a
 *   field, property, parameter, primary-constructor parameter or local, or
 *   `var x = new Type(...)` / `GetRequiredService<Type>()`), or `new Type(...).Method(...)`;
 * - an extension method of a repository static class.
 * The coordinate's specifier is the namespace-qualified type, its exportName
 * the type name, and its operations the methods called; the anchors are the
 * call lines. The startup-hook installer re-finds every anchored call in the
 * compiled IL through the portable PDB and refuses what it cannot redirect.
 *
 * A service interface registered in the generic host's container
 * (Add{Singleton,Scoped,Transient}<IService, ...>(), TryAdd*, the typeof form)
 * whose every call in the closure is in one importer, on a receiver injected
 * into a container-built type (constructor or primary-constructor parameter, a
 * field set from one, or a minimal-API handler parameter), is installed by
 * replacing the registration instead: its anchors also name the registration
 * lines, which is how the installer tells the two methods apart.
 *
 * What discovery sees but cannot prove is an open candidate (a method group
 * used as a delegate value, reflection over a repository type, a generic or
 * by-reference method, an inherited member, a value-type receiver) or a gap
 * (a receiver whose type it cannot read, `dynamic`, reflection over an unknown
 * type, types from package or framework assemblies).
 */
export const source = new URL(import.meta.url);
const CAPABILITIES = Object.freeze(['fail', 'observe', 'respond']);
const ANCHOR_LIMIT = 32;
const KEYWORDS = new Set(['abstract', 'as', 'async', 'await', 'base', 'bool', 'break', 'byte', 'case', 'catch', 'char', 'checked', 'class', 'const', 'continue', 'decimal', 'default', 'delegate', 'do', 'double', 'else', 'enum', 'event', 'explicit', 'extern', 'false', 'finally', 'fixed', 'float', 'for', 'foreach', 'goto', 'if', 'implicit', 'in', 'int', 'interface', 'internal', 'is', 'lock', 'long', 'namespace', 'new', 'null', 'object', 'operator', 'out', 'override', 'params', 'private', 'protected', 'public', 'readonly', 'record', 'ref', 'return', 'sbyte', 'sealed', 'short', 'sizeof', 'stackalloc', 'static', 'string', 'struct', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'uint', 'ulong', 'unchecked', 'unsafe', 'ushort', 'using', 'var', 'virtual', 'void', 'volatile', 'while', 'yield', 'nameof', 'when', 'where', 'get', 'set', 'init', 'value', 'global', 'partial', 'required', 'file', 'scoped', 'dynamic']);
const HOST_BUILDER = /\bHost\s*\.\s*(?:CreateApplicationBuilder|CreateDefaultBuilder|CreateEmptyApplicationBuilder)\s*\(|\bWebApplication\s*\.\s*(?:CreateBuilder|CreateSlimBuilder|CreateEmptyBuilder)\s*\(|\bnew\s+HostBuilder\s*\(/u;

export function discover({entryPath, closure, files, read}) {
  const importers = closure.filter(file => file.endsWith('.cs'));
  const declarationFiles = new Set(importers);
  for (const file of referencedSources(entryPath, files, read)) declarationFiles.add(file);
  const units = new Map([...declarationFiles].sort().map(file => [file, parseUnit(file, read(file))]));
  const types = collectTypes([...units.values()]);
  const globalUsings = [...units.values()].filter(unit => importers.includes(unit.file)).flatMap(unit => unit.usings.filter(item => item.global));
  const context = {types, globalUsings};
  const closureUnits = importers.map(file => units.get(file));
  const hostBuilt = closureUnits.some(unit => HOST_BUILDER.test(unit.masked));
  const registrations = closureUnits.flatMap(unit => registrationsOf(unit, context));
  const constructed = new Set(closureUnits.flatMap(unit => [...unit.masked.matchAll(/\bnew\s+([A-Za-z_][\w.]*)\s*(?:<[^<>()]*>)?\s*[({]/gu)].map(match => resolveType(unit, match[1], match.index, context)).filter(Boolean)));
  const containerBuilt = new Set(registrations.filter(item => !item.keyed).flatMap(item => [item.service, item.implementation]).filter(Boolean));
  const found = new Map(), gaps = [];
  for (const unit of closureUnits) scanUnit(unit, context, found, gaps, {containerBuilt, constructed});
  // A registered service interface called on injected receivers from one importer only is replaced in the container.
  const byService = new Map();
  for (const item of found.values()) byService.set(item.specifier, [...(byService.get(item.specifier) ?? []), item]);
  for (const [specifier, items] of byService) {
    const type = types.get(specifier);
    const registered = registrations.filter(item => item.service === specifier && !item.keyed);
    if (!hostBuilt || type?.kind !== 'interface' || !registered.length || items.length !== 1) continue;
    const [item] = items;
    if (item.findings.size || !item.injected || item.uninjected) continue;
    for (const registration of registered) item.registrations.set(`${registration.file}:${registration.line}`, anchor(units.get(registration.file), registration.line));
  }
  const candidates = [...found.values()].map(item => {
    const anchors = [...item.anchors.values(), ...item.registrations.values()];
    const findings = new Map(item.findings);
    if (anchors.length > ANCHOR_LIMIT) findings.set('dotnet-anchor-limit', `${item.specifier} is called on more than ${ANCHOR_LIMIT} lines of ${item.importer}; a cut must name every call site.`);
    return {
      tier: 'module', coordinate: {kind: 'module', language: 'dotnet', importer: item.importer, specifier: item.specifier, exportName: item.exportName},
      anchors: dedupeAnchors(anchors).slice(0, ANCHOR_LIMIT), operations: [...item.operations].sort(), capabilities: [...CAPABILITIES],
      completeness: findings.size ? 'open' : 'exact', openFindings: [...findings].map(([code, detail]) => ({code, detail})).slice(0, 16),
    };
  });
  return {candidates, gaps: mergeGaps(gaps)};
}

// ---------------------------------------------------------------------------
// Projects and lexical units.

/** The C# files of the projects the entry's project references, transitively. */
function referencedSources(entryPath, files, read) {
  const projectOf = file => { for (let directory = path.posix.dirname(file); ; directory = path.posix.dirname(directory)) { const found = [...files].filter(item => path.posix.dirname(item) === directory && /\.csproj$/u.test(item)).sort(); if (found.length) return found[0]; if (directory === '.' || directory === '/') return null; } };
  const start = projectOf(entryPath);
  const seen = new Set(start ? [start] : []), queue = start ? [start] : [], sources = [];
  while (queue.length && seen.size <= 32) {
    const project = queue.shift();
    for (const match of read(project).toString('utf8').matchAll(/<ProjectReference\s+Include\s*=\s*"([^"]+)"/gu)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(project), match[1].replaceAll('\\', '/')));
      if (target.startsWith('..') || !files.has(target) || seen.has(target)) continue;
      seen.add(target); queue.push(target);
      const root = path.posix.dirname(target);
      for (const file of [...files].filter(item => item.endsWith('.cs') && (root === '.' || item.startsWith(`${root}/`)) && !/(?:^|\/)(?:bin|obj)\//u.test(item.slice(root === '.' ? 0 : root.length + 1))).sort()) sources.push(file);
    }
  }
  return sources;
}

function parseUnit(file, bytes) {
  const text = bytes.toString('utf8');
  const masked = maskCSharp(text);
  const lineStarts = [0];
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) lineStarts.push(at + 1);
  const lineOf = offset => { let low = 0, high = lineStarts.length - 1; while (low < high) { const mid = (low + high + 1) >> 1; if (lineStarts[mid] <= offset) low = mid; else high = mid - 1; } return low + 1; };
  const braces = matchBraces(masked);
  const unit = {file, bytes, text, masked, lineOf, braces, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, namespaces: [], usings: [], types: []};
  const fileScoped = /(?:^|[;}\s])namespace\s+([A-Za-z_][\w.]*)\s*;/u.exec(masked);
  for (const match of masked.matchAll(/(?<![\w.])namespace\s+([A-Za-z_][\w.]*)\s*\{/gu)) {
    const open = match.index + match[0].length - 1;
    unit.namespaces.push({name: match[1], start: open, end: braces.get(open) ?? masked.length});
  }
  unit.fileNamespace = fileScoped?.[1] ?? null;
  for (const match of masked.matchAll(/(?<![\w.])(global\s+)?using\s+(static\s+)?(?:([A-Za-z_]\w*)\s*=\s*)?([A-Za-z_][\w.]*(?:\s*<[^;]*>)?)\s*;/gu))
    unit.usings.push({global: Boolean(match[1]), static: Boolean(match[2]), alias: match[3] ?? null, target: match[4].replace(/\s+/gu, ''), at: match.index, line: lineOf(match.index)});
  for (const match of masked.matchAll(/(?<![\w.])((?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|unsafe|new|file|ref)\s+)*)(class|interface|struct|enum|record(?:\s+(?:class|struct))?)\s+([A-Za-z_]\w*)\s*(<[^<>{};()]*>)?/gu)) {
    let at = match.index + match[0].length, primary = null;
    while (at < masked.length && /\s/u.test(masked[at])) at += 1;
    if (masked[at] === '(') { const close = matchParen(masked, at); primary = {start: at + 1, end: close}; at = close + 1; }
    let header = at;
    while (header < masked.length && masked[header] !== '{' && masked[header] !== ';') header += 1;
    const bases = masked.slice(at, header).replace(/\bwhere\b[\s\S]*$/u, '').replace(/^\s*:/u, '').split(',').map(item => item.trim().replace(/\s*\(.*$/su, '').replace(/<.*$/su, '')).filter(Boolean);
    const body = masked[header] === '{' ? {start: header, end: braces.get(header) ?? masked.length} : null;
    const kind = match[2].startsWith('record') ? (match[2].includes('struct') ? 'struct' : 'class') : match[2];
    unit.types.push({name: match[3], kind, generic: Boolean(match[4]), static: /\bstatic\b/u.test(match[1]), declaredAt: match.index, primary, body, bases, line: lineOf(match.index)});
  }
  for (const type of unit.types) {
    const outer = unit.types.filter(other => other !== type && other.body && other.body.start < type.declaredAt && type.declaredAt < other.body.end).sort((left, right) => right.body.start - left.body.start)[0] ?? null;
    type.outer = outer;
  }
  for (const type of unit.types) {
    const chain = [];
    for (let current = type; current; current = current.outer) chain.unshift(current.name);
    const namespace = namespaceAt(unit, type.declaredAt);
    type.fqn = [namespace, ...chain].filter(Boolean).join('.');
    type.exportName = chain.join('.');
    type.members = type.body ? membersOf(unit, type) : new Map();
  }
  return unit;
}

function namespaceAt(unit, offset) {
  const blocks = unit.namespaces.filter(item => item.start < offset && offset < item.end).map(item => item.name);
  return [unit.fileNamespace, ...blocks].filter(Boolean).join('.');
}

/** The methods declared directly in a type's body. */
function membersOf(unit, type) {
  const members = new Map();
  const depth = depthAt(unit, type.body.start) + 1;
  const body = unit.masked.slice(type.body.start + 1, type.body.end);
  for (const match of body.matchAll(/(?<![\w.$])([A-Za-z_]\w*)\s*(<[^<>()]*(?:<[^<>()]*>[^<>()]*)*>)?\s*\(/gu)) {
    const at = type.body.start + 1 + match.index;
    if (depthAt(unit, at) !== depth || KEYWORDS.has(match[1]) || match[1] === type.name) continue;
    const before = unit.masked.slice(0, at).replace(/\s+$/u, '');
    if (!/[\w>\]?)]$/u.test(before) || /(?:\bnew|\breturn|\bawait|=|\.|\bthrow|\bnameof|\bis|\bas)$/u.test(before)) continue;
    const start = Math.max(before.lastIndexOf(';'), before.lastIndexOf('}'), before.lastIndexOf('{'), before.lastIndexOf(']'));
    const modifiers = before.slice(start + 1);
    if (/=/u.test(modifiers)) continue;
    const open = at + match[0].length - 1, close = matchParen(unit.masked, open);
    const parameters = unit.masked.slice(open + 1, close);
    const prior = members.get(match[1]) ?? {static: false, generic: false, byRef: false, extension: false, lines: []};
    prior.static ||= /\bstatic\b/u.test(modifiers) || type.static;
    prior.generic ||= Boolean(match[2]);
    prior.byRef ||= /(?:^|,)\s*(?:\[[^\]]*\]\s*)*(?:ref|out|in)\s/u.test(parameters);
    prior.extension ||= /^\s*this\s/u.test(parameters);
    prior.lines.push(unit.lineOf(at));
    members.set(match[1], prior);
  }
  return members;
}

function collectTypes(units) {
  const types = new Map();
  for (const unit of units) for (const type of unit.types) {
    const prior = types.get(type.fqn);
    if (!prior) { types.set(type.fqn, {fqn: type.fqn, name: type.name, exportName: type.exportName, kind: type.kind, generic: type.generic, static: type.static, bases: [...type.bases], members: new Map(type.members), declarations: [{unit, type}]}); continue; }
    // A partial type: its parts share one member table.
    for (const [name, member] of type.members) prior.members.set(name, prior.members.has(name) ? {...prior.members.get(name), static: prior.members.get(name).static || member.static, generic: prior.members.get(name).generic || member.generic, byRef: prior.members.get(name).byRef || member.byRef} : member);
    prior.bases.push(...type.bases);
    prior.declarations.push({unit, type});
  }
  return types;
}

/** The repository type a type name means at `offset` of a unit, or null. */
function resolveType(unit, name, offset, {types, globalUsings}) {
  const cleaned = name.replace(/\s+/gu, '').replace(/^global::/u, '').replace(/\?$/u, '');
  if (types.has(cleaned)) return cleaned;
  const usings = [...unit.usings, ...globalUsings];
  const [head, ...rest] = cleaned.split('.');
  const alias = usings.find(item => item.alias === head);
  if (alias) { const target = [alias.target, ...rest].join('.'); return types.has(target) ? target : null; }
  // Nested types of the enclosing types, then the namespace chain, then the imported namespaces.
  const scopes = [];
  for (let type = enclosingType(unit, offset); type; type = type.outer) scopes.push(type.fqn);
  const namespace = namespaceAt(unit, offset).split('.').filter(Boolean);
  for (let length = namespace.length; length >= 0; length -= 1) scopes.push(namespace.slice(0, length).join('.'));
  const found = new Set();
  for (const scope of scopes) { const candidate = scope ? `${scope}.${cleaned}` : cleaned; if (types.has(candidate)) { found.add(candidate); break; } }
  if (!found.size) for (const item of usings.filter(item => !item.alias && !item.static)) { const candidate = `${item.target}.${cleaned}`; if (types.has(candidate)) found.add(candidate); }
  if (!found.size) for (const item of usings.filter(item => item.static)) { const candidate = `${item.target}.${cleaned}`; if (types.has(candidate)) found.add(candidate); }
  return found.size === 1 ? [...found][0] : null;
}

function enclosingType(unit, offset) {
  return unit.types.filter(type => type.body && type.body.start < offset && offset < type.body.end).sort((left, right) => right.body.start - left.body.start)[0] ?? null;
}

// ---------------------------------------------------------------------------
// Dependency injection.

function registrationsOf(unit, context) {
  const out = [];
  for (const match of unit.masked.matchAll(/\.\s*(Try)?Add(Keyed)?(Singleton|Scoped|Transient)\s*<\s*([A-Za-z_][\w.]*)\s*(?:,\s*([A-Za-z_][\w.]*)\s*)?>\s*\(/gu))
    out.push({file: unit.file, line: unit.lineOf(match.index), keyed: Boolean(match[2]), service: resolveType(unit, match[4], match.index, context), implementation: match[5] ? resolveType(unit, match[5], match.index, context) : null});
  for (const match of unit.masked.matchAll(/\.\s*(Try)?Add(Singleton|Scoped|Transient)\s*\(\s*typeof\s*\(\s*([A-Za-z_][\w.]*)\s*\)\s*(?:,\s*typeof\s*\(\s*([A-Za-z_][\w.]*)\s*\))?/gu))
    out.push({file: unit.file, line: unit.lineOf(match.index), keyed: false, service: resolveType(unit, match[3], match.index, context), implementation: match[4] ? resolveType(unit, match[4], match.index, context) : null});
  for (const match of unit.masked.matchAll(/\.\s*AddHostedService\s*<\s*([A-Za-z_][\w.]*)\s*>\s*\(/gu))
    out.push({file: unit.file, line: unit.lineOf(match.index), keyed: false, service: null, implementation: resolveType(unit, match[1], match.index, context)});
  return out;
}

// ---------------------------------------------------------------------------
// Calls.

/** Names declared in a unit with a type, and how each declaration receives its value. */
function declarationsOf(unit, context) {
  const names = new Map();
  const add = (name, type, how) => { const list = names.get(name) ?? []; list.push({type, how}); names.set(name, list); };
  const {masked} = unit;
  const pattern = /(?<![\w.$])((?:global::)?[A-Za-z_][\w]*(?:\s*\.\s*[A-Za-z_]\w*)*)(\s*<[^<>;(){}=]*(?:<[^<>;(){}=]*>[^<>;(){}=]*)*>)?(\s*\[\s*\])?(\s*\?)?\s+([A-Za-z_]\w*)\s*(?==(?!=)|;|,|\)|=>|\{)/gu;
  for (const match of masked.matchAll(pattern)) {
    const typeName = match[1].replace(/\s+/gu, ''), name = match[5];
    if (KEYWORDS.has(typeName) && typeName !== 'dynamic') continue;
    if (KEYWORDS.has(name)) continue;
    if (typeName === 'dynamic') { add(name, 'dynamic', 'dynamic'); continue; }
    const before = masked.slice(0, match.index).replace(/\s+$/u, '');
    if (/(?:\breturn|\bnew|\bawait|\bthrow|\bis|\bas|\.|\bcase|\bgoto)$/u.test(before)) continue;
    const type = match[2] || match[3] ? null : resolveType(unit, typeName, match.index, context);
    add(name, type ?? 'external', declarationKind(unit, match.index, name));
  }
  for (const match of masked.matchAll(/\bvar\s+([A-Za-z_]\w*)\s*=\s*(?:new\s+([A-Za-z_][\w.]*)\s*(?:<[^<>()]*>)?\s*[({]|[\w.\s]*?\bGet(?:Required)?Service\s*<\s*([A-Za-z_][\w.]*)\s*>\s*\(\s*\)|(?:\(\s*([A-Za-z_][\w.]*)\s*\)))?/gu)) {
    const typeName = match[2] ?? match[3] ?? match[4] ?? null;
    add(match[1], typeName ? resolveType(unit, typeName, match.index, context) ?? 'external' : 'unknown', match[3] ? 'locator' : 'local');
  }
  return names;
}

/** primary | constructor | field | handler | local: where a declaration at `offset` gets its value. */
function declarationKind(unit, offset, name) {
  const type = enclosingType(unit, offset);
  for (const candidate of unit.types) if (candidate.primary && candidate.primary.start <= offset && offset < candidate.primary.end) return {kind: 'primary', owner: candidate};
  const opens = [];
  for (let at = offset, depth = 0; at >= 0; at -= 1) {
    const char = unit.masked[at];
    if (char === ')') depth += 1;
    else if (char === '(') { if (depth === 0) { opens.push(at); break; } depth -= 1; }
    else if ((char === ';' || char === '{' || char === '}') && depth === 0) break;
  }
  if (opens.length) {
    const open = opens[0], close = matchParen(unit.masked, open);
    const before = unit.masked.slice(0, open).replace(/\s+$/u, '');
    const after = unit.masked.slice(close + 1, close + 8);
    if (type && new RegExp(`(?<![\\w.])${type.name}$`, 'u').test(before)) return {kind: 'constructor', owner: type};
    if (/^\s*=>/u.test(after) && /\bMap(?:Get|Post|Put|Delete|Patch|Methods|Fallback)?\s*\([^;]*$/u.test(unit.masked.slice(Math.max(0, open - 400), open).replace(/[\s\S]*;/u, '')) && /\basync\s*$|,\s*$/u.test(before)) return {kind: 'handler', owner: null};
    if (/\[FromServices\]\s*$/u.test(unit.masked.slice(open, offset))) return {kind: 'handler', owner: null};
    return {kind: 'parameter', owner: type};
  }
  if (type && depthAt(unit, offset) === depthAt(unit, type.body.start) + 1) {
    const initializer = /^\s*=\s*([A-Za-z_]\w*)\s*;/u.exec(unit.masked.slice(offset + unit.masked.slice(offset).indexOf(name) + name.length));
    return {kind: 'field', owner: type, initializer: initializer?.[1] ?? null};
  }
  return {kind: 'local', owner: type};
}

function scanUnit(unit, context, found, gaps, {containerBuilt, constructed}) {
  const {masked, file} = unit;
  const declarations = declarationsOf(unit, context);
  const methodOwners = new Map();
  for (const type of context.types.values()) for (const name of type.members.keys()) methodOwners.set(name, [...(methodOwners.get(name) ?? []), type]);
  const extensions = new Map();
  for (const type of context.types.values()) if (type.static) for (const [name, member] of type.members) if (member.extension) extensions.set(name, [...(extensions.get(name) ?? []), type]);
  const injected = (name, owner) => {
    const list = declarations.get(name) ?? [];
    if (!list.length) return false;
    return list.every(({how}) => {
      if (how.kind === 'handler') return true;
      if (how.kind === 'primary' || how.kind === 'constructor') return containerBuilt.has(how.owner.fqn) && !constructed.has(how.owner.fqn);
      if (how.kind === 'field') {
        const source = how.initializer ?? new RegExp(`(?<![\\w.])(?:this\\s*\\.\\s*)?${name}\\s*=\\s*([A-Za-z_]\\w*)\\s*;`, 'u').exec(masked)?.[1];
        return Boolean(source) && source !== name && injected(source, owner);
      }
      return false;
    });
  };
  const lineAnchor = offset => anchor(unit, unit.lineOf(offset));
  const entry = type => {
    const key = `${file}\0${type.fqn}`;
    if (!found.has(key)) found.set(key, {importer: file, specifier: type.fqn, exportName: type.exportName, anchors: new Map(), registrations: new Map(), operations: new Set(), findings: new Map(), injected: false, uninjected: false});
    return found.get(key);
  };
  const record = (type, name, offset, receiver) => {
    const item = entry(type);
    const line = unit.lineOf(offset);
    item.anchors.set(line, lineAnchor(offset));
    item.operations.add(name);
    const member = type.members.get(name);
    if (type.generic) item.findings.set('dotnet-generic-type', `${type.fqn} is generic; the installer does not redirect calls on generic type instances.`);
    if (member?.generic) item.findings.set('dotnet-generic-method', `${type.fqn}.${name} is a generic method; the installer does not redirect generic method instantiations.`);
    if (member?.byRef) item.findings.set('dotnet-byref-parameter', `${type.fqn}.${name} takes a ref, out or in parameter; a controlled answer cannot write through it.`);
    if (!member) item.findings.set('dotnet-inherited-member', `${name} is not declared by ${type.fqn} itself; the compiled call names the declaring base type, not this one.`);
    if (type.kind === 'struct' && member && !member.static) item.findings.set('dotnet-value-type-receiver', `${type.fqn} is a value type; calls on a value-type receiver are not redirected.`);
    if (receiver === null || receiver === undefined) return;
    if (injected(receiver)) item.injected = true; else item.uninjected = true;
  };
  const self = offset => enclosingType(unit, offset)?.fqn ?? null;
  const ownerOf = (offset) => { let type = enclosingType(unit, offset); const out = new Set(); for (; type; type = type.outer) out.add(type.fqn); return out; };
  // Member access: receiver.Name( or receiver.Name (a method group) or receiver.Name<...>(.
  for (const match of masked.matchAll(/(\??)\.\s*([A-Za-z_]\w*)\s*(<[^<>()]*(?:<[^<>()]*>[^<>()]*)*>)?(\s*\()?/gu)) {
    const name = match[2], call = Boolean(match[4]), at = match.index;
    if (!methodOwners.has(name) && !extensions.has(name)) continue;
    const receiver = receiverBefore(masked, at);
    if (receiver === null) {
      if (!call) continue;
      const owners = extensions.get(name);
      if (owners?.length === 1 && (methodOwners.get(name) ?? []).every(type => owners.includes(type))) { if (!ownerOf(at).has(owners[0].fqn)) record(owners[0], name, at, null); continue; }
      gaps.push({code: 'dotnet-receiver-unresolved', detail: `A call to ${name}, a method name of repository type(s) ${methodOwners.get(name)?.map(type => type.fqn).join(', ') ?? extensions.get(name).map(type => type.fqn).join(', ')}, on a receiver whose type is not readable from source.`, anchors: [lineAnchor(at)]});
      continue;
    }
    let type = null, symbol = null, typeOnly = false;
    if (receiver.kind === 'new') type = resolveType(unit, receiver.text, at, context);
    else {
      const chain = receiver.text.replace(/^this\./u, '');
      const local = !chain.includes('.') ? declarations.get(chain) : null;
      if (local) {
        const kinds = new Set(local.map(item => item.type));
        if (kinds.has('dynamic')) { gaps.push({code: 'dotnet-dynamic', detail: `${chain} is dynamic; a dynamic call is bound at run time and is not inventoried.`, anchors: [lineAnchor(at)]}); continue; }
        const repo = [...kinds].filter(kind => !['external', 'unknown'].includes(kind));
        if (repo.length === 1 && kinds.size === 1) { type = repo[0]; symbol = chain; }
        else if (repo.length || (kinds.has('unknown') && methodOwners.has(name))) { if (call || repo.length) gaps.push({code: 'dotnet-receiver-unresolved', detail: `${chain} is declared with more than one type or without one; the call of ${name} on it is not inventoried.`, anchors: [lineAnchor(at)]}); continue; }
      } else if (!receiver.text.startsWith('this.') || chain.includes('.')) {
        type = resolveType(unit, chain, at, context);
        typeOnly = Boolean(type);
      }
    }
    const repoType = type ? context.types.get(type) : null;
    if (repoType && repoType.members.has(name)) {
      if (ownerOf(at).has(repoType.fqn)) continue;
      if (typeOnly && !repoType.members.get(name).static) continue;
      if (!call) { if (!/\bnameof\s*\(\s*$/u.test(masked.slice(Math.max(0, at - 80), at - receiver.text.length))) { record(repoType, name, at, symbol); entry(repoType).findings.set('dotnet-delegate-value', `${repoType.fqn}.${name} is used as a method group (a delegate value); a delegate invocation is not a redirectable call site.`); } continue; }
      if (match[3]) { record(repoType, name, at, symbol); entry(repoType).findings.set('dotnet-generic-method', `${repoType.fqn}.${name} is called with explicit type arguments; generic method instantiations are not redirected.`); continue; }
      record(repoType, name, at, symbol);
      continue;
    }
    if (call && extensions.has(name) && !(repoType && repoType.members.has(name))) {
      const owners = extensions.get(name);
      if (owners.length === 1 && !ownerOf(at).has(owners[0].fqn)) record(owners[0], name, at, null);
      else if (owners.length > 1) gaps.push({code: 'dotnet-receiver-unresolved', detail: `${name} is an extension method of several repository types; the call is not inventoried.`, anchors: [lineAnchor(at)]});
      continue;
    }
    if (repoType && call) record(repoType, name, at, symbol);
    else if (!repoType && call && local(declarations, receiver) === 'unknown') gaps.push({code: 'dotnet-receiver-unresolved', detail: `A call to ${name}, a method name of repository type(s) ${(methodOwners.get(name) ?? []).map(item => item.fqn).join(', ')}, on a receiver whose type is not readable from source.`, anchors: [lineAnchor(at)]});
  }
  // Unqualified calls through `using static`.
  for (const using of unit.usings.filter(item => item.static)) {
    const type = context.types.get(using.target);
    if (!type) continue;
    for (const [name, member] of type.members) {
      if (!member.static) continue;
      for (const match of masked.matchAll(new RegExp(`(?<![\\w.$])${name}\\s*\\(`, 'gu'))) if (self(match.index) !== type.fqn && !isDeclaration(masked, match.index)) record(type, name, match.index, null);
    }
  }
  // Reflection over repository types.
  for (const match of masked.matchAll(/\btypeof\s*\(\s*([A-Za-z_][\w.]*)\s*\)\s*\.\s*(?:GetMethod|GetMethods|GetMember|InvokeMember)\s*\(/gu)) {
    const type = context.types.get(resolveType(unit, match[1], match.index, context) ?? '');
    const literal = /^\s*"([A-Za-z_]\w*)"/u.exec(unit.text.slice(match.index + match[0].length))?.[1];
    if (type && literal) { record(type, literal, match.index, null); entry(type).findings.set('dotnet-reflection', `${type.fqn}.${literal} is reached through reflection; a reflective invoke is not a redirectable call site.`); }
    else gaps.push({code: 'dotnet-reflection', detail: 'A method is looked up by reflection on a type or name not fixed in source; what it calls is not inventoried.', anchors: [lineAnchor(match.index)]});
  }
  for (const match of masked.matchAll(/\.\s*GetType\s*\(\s*\)\s*\.\s*(?:GetMethod|InvokeMember)\s*\(|\bActivator\s*\.\s*CreateInstance\s*\(|\bType\s*\.\s*GetType\s*\(/gu))
    gaps.push({code: 'dotnet-reflection', detail: 'A method is looked up by reflection on a type or name not fixed in source; what it calls is not inventoried.', anchors: [lineAnchor(match.index)]});
  // Types from assemblies the repository does not hold.
  const namespaces = new Set([...context.types.values()].map(type => type.fqn.split('.').slice(0, -1).join('.')).flatMap(name => name.split('.').map((_, index, parts) => parts.slice(0, index + 1).join('.'))));
  for (const using of unit.usings.filter(item => !item.static && !item.alias)) {
    if (/^(?:System|Microsoft)(?:\.|$)/u.test(using.target) || namespaces.has(using.target)) continue;
    gaps.push({code: 'dotnet-package-types', detail: `Types of ${using.target} come from an assembly the repository's source does not hold; calls into it are not module candidates.`, anchors: [anchor(unit, using.line)]});
  }
}

function local(declarations, receiver) {
  const list = declarations.get(receiver.text.replace(/^this\./u, ''));
  return list?.every(item => item.type === 'unknown') ? 'unknown' : null;
}

function isDeclaration(masked, at) {
  const before = masked.slice(0, at).replace(/\s+$/u, '');
  return /[\w>\]?]$/u.test(before) && !/(?:\breturn|\bawait|\bnew|=|\(|,|\bthrow|&&|\|\||!|\?|:)$/u.test(before) && !/[+\-*/%<>]$/u.test(before);
}

/** The receiver expression right before a `.` at `at`: an identifier chain, `this.x`, or `new T(...)`; null when it is something else. */
function receiverBefore(masked, at) {
  let end = at;
  while (end > 0 && /\s/u.test(masked[end - 1])) end -= 1;
  if (masked[end - 1] === '?') end -= 1;
  if (masked[end - 1] === ')') {
    let depth = 0, start = end - 1;
    for (; start >= 0; start -= 1) { if (masked[start] === ')') depth += 1; else if (masked[start] === '(') { depth -= 1; if (depth === 0) break; } }
    const created = /\bnew\s+([A-Za-z_][\w.]*)\s*(?:<[^<>()]*>)?\s*$/u.exec(masked.slice(Math.max(0, start - 200), start));
    if (created) return {kind: 'new', text: created[1]};
    const parenthesized = /^\(\s*new\s+([A-Za-z_][\w.]*)\s*\(/u.exec(masked.slice(start, end));
    return parenthesized ? {kind: 'new', text: parenthesized[1]} : null;
  }
  const chain = /((?:[A-Za-z_]\w*\s*\.\s*)*[A-Za-z_]\w*)$/u.exec(masked.slice(Math.max(0, end - 300), end));
  if (!chain) return null;
  const before = masked.slice(0, end - chain[0].length).replace(/\s+$/u, '');
  if (/[)\]"]$/u.test(before)) return null;
  if (before.endsWith('.') || before.endsWith('?')) return null;
  const text = chain[1].replace(/\s+/gu, '');
  if (KEYWORDS.has(text.split('.')[0]) && !text.startsWith('this.')) return null;
  return {kind: 'chain', text};
}

// ---------------------------------------------------------------------------
// Lexical helpers.

/**
 * Masks C# source: comments and string or char contents become spaces
 * (newlines kept), interpolation holes of $"..." strings stay code. Offsets
 * are unchanged, so lines and positions map to the original text.
 */
export function maskCSharp(text) {
  const out = text.split('');
  const blank = (from, to) => { for (let at = from; at < to; at += 1) if (out[at] !== '\n') out[at] = ' '; };
  const scanCode = (start, stopAtBrace) => {
    let at = start, depth = 0;
    while (at < text.length) {
      const char = text[at], next = text[at + 1];
      if (stopAtBrace && char === '}' && depth === 0) return at;
      if (char === '{') depth += 1;
      if (char === '}') depth -= 1;
      if (char === '/' && next === '/') { const end = text.indexOf('\n', at); const stop = end < 0 ? text.length : end; blank(at, stop); at = stop; continue; }
      if (char === '/' && next === '*') { const end = text.indexOf('*/', at + 2); const stop = end < 0 ? text.length : end + 2; blank(at, stop); at = stop; continue; }
      if (char === '#' && /^[ \t]*$/u.test(text.slice(text.lastIndexOf('\n', at - 1) + 1, at))) { const end = text.indexOf('\n', at); const stop = end < 0 ? text.length : end; blank(at, stop); at = stop; continue; }
      if (char === '\'') { let end = at + 1; while (end < text.length && text[end] !== '\'' && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1; blank(at + 1, end); at = end + 1; continue; }
      const prefix = /^(\$*)(@?)(\$*)"/u.exec(text.slice(at, at + 8));
      if (prefix && (char === '"' || char === '$' || char === '@') && !/[\w]/u.test(text[at - 1] ?? '')) {
        const dollars = prefix[1].length + prefix[3].length, verbatim = prefix[2] === '@';
        at = scanString(at + prefix[0].length - 1, dollars, verbatim);
        continue;
      }
      at += 1;
    }
    return at;
  };
  const scanString = (quote, dollars, verbatim) => {
    let quotes = 1;
    while (text[quote + quotes] === '"') quotes += 1;
    if (quotes >= 3) {
      const close = '"'.repeat(quotes), open = '{'.repeat(Math.max(dollars, 1));
      let at = quote + quotes;
      while (at < text.length && !text.startsWith(close, at)) {
        if (dollars && text.startsWith(open, at) && text[at + open.length] !== '{') { blank(quote + quotes, at); const end = scanCode(at + open.length, true); at = end + open.length; quote = at - quotes; continue; }
        at += 1;
      }
      blank(quote + quotes, at);
      return at + quotes;
    }
    if (quotes === 2) return quote + 2;
    let at = quote + 1, from = at;
    while (at < text.length) {
      const char = text[at];
      if (verbatim && char === '"' && text[at + 1] === '"') { at += 2; continue; }
      if (char === '"') break;
      if (!verbatim && char === '\\') { at += 2; continue; }
      if (!verbatim && char === '\n') break;
      if (dollars && char === '{') {
        if (text[at + 1] === '{') { at += 2; continue; }
        blank(from, at);
        const end = scanCode(at + 1, true);
        at = end + 1; from = at;
        continue;
      }
      at += 1;
    }
    blank(from, at);
    return at + 1;
  };
  scanCode(0, false);
  return out.join('');
}

function matchBraces(masked) {
  const pairs = new Map(), stack = [];
  for (let at = 0; at < masked.length; at += 1) {
    if (masked[at] === '{') stack.push(at);
    else if (masked[at] === '}' && stack.length) pairs.set(stack.pop(), at);
  }
  return pairs;
}

function matchParen(masked, open) {
  for (let at = open, depth = 0; at < masked.length; at += 1) {
    if (masked[at] === '(') depth += 1;
    else if (masked[at] === ')') { depth -= 1; if (depth === 0) return at; }
  }
  return masked.length;
}

const depthCache = new WeakMap();
function depthAt(unit, offset) {
  let depths = depthCache.get(unit);
  if (!depths) {
    depths = new Int32Array(unit.masked.length + 1);
    let depth = 0;
    for (let at = 0; at < unit.masked.length; at += 1) { depths[at] = depth; if (unit.masked[at] === '{') depth += 1; else if (unit.masked[at] === '}') depth -= 1; }
    depths[unit.masked.length] = depth;
    depthCache.set(unit, depths);
  }
  return depths[offset];
}

function anchor(unit, line) { return {path: unit.file, startLine: line, endLine: line, sourceDigest: unit.digest}; }

function dedupeAnchors(anchors) {
  const seen = new Map();
  for (const item of anchors) seen.set(`${item.path}\0${item.startLine}`, item);
  return [...seen.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : left.startLine - right.startLine);
}

function mergeGaps(gaps) {
  const merged = new Map();
  for (const gap of gaps) {
    const key = `${gap.code}\0${gap.detail}`;
    const prior = merged.get(key) ?? {code: gap.code, detail: gap.detail.slice(0, 500), anchors: []};
    prior.anchors.push(...gap.anchors);
    merged.set(key, prior);
  }
  return [...merged.values()].map(gap => ({...gap, anchors: dedupeAnchors(gap.anchors).slice(0, ANCHOR_LIMIT)}));
}
