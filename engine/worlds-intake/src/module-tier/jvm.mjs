import {createHash} from 'node:crypto';
import {JVM_OPEN_FINDINGS} from '@thewrkr/worlds-worker/module-tier/jvm';

/**
 * JVM (Java and Kotlin) module-boundary discovery, lexical, from pinned source.
 *
 * A JVM module boundary is a call from a repository source file (the
 * importer) to a method of another class or interface (the specifier, its
 * source-level fully qualified name; the exportName is its simple name and
 * the operations are the methods called), or to a Kotlin top-level function
 * of another file (the specifier is its package, the exportName and the one
 * operation its name). A call is proven when its receiver is
 * - a name declared in scope with that type: a field, a constructor or
 *   method parameter, a typed local, a Java `var` or Kotlin `val`
 *   initialised by a constructor call, a Kotlin constructor property;
 * - the type itself (a static method, a Kotlin object or companion);
 * - nothing, for a Java static import or an imported Kotlin function;
 * and the type resolves through the file's single-type imports, its own
 * package or a fully qualified name. JDK and Kotlin standard library types,
 * types declared in the same file, and repository records, enums and
 * exceptions (data, not boundaries) are not candidates.
 *
 * What it sees but cannot prove opens the candidate with a named finding: a
 * method reference, an extension function of the type, a suspend function,
 * a Kotlin scope function over the receiver, a Kotlin property read, an
 * interface the repository registers as several Spring beans, a file whose
 * package is not its directory. What it cannot tie to a type at all is a
 * gap: reflection, receivers of inferred type, unresolved receivers, Spring
 * lookups by provider or name, calls inside Kotlin string templates.
 */
export const source = new URL(import.meta.url);
const CAPABILITIES = Object.freeze(['fail', 'observe', 'respond']);
const MAX_ANCHORS = 32;

const JAVA_KEYWORDS = new Set('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record yield sealed permits true false null'.split(' '));
const KOTLIN_KEYWORDS = new Set('as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while by catch constructor finally get import init set where actual abstract annotation companion const crossinline data enum expect external final infix inline inner internal lateinit noinline open operator out override private protected public reified sealed suspend tailrec vararg it'.split(' '));
const SPRING_STEREOTYPES = new Set(['Component', 'Service', 'Repository', 'Controller', 'RestController']);
const SPRING_LOOKUPS = new Set(['ObjectProvider', 'ObjectFactory', 'Provider', 'Lazy']);
const STANDARD = /^(?:java|javax|jdk|sun|kotlin)\./u;
const TYPE = String.raw`(?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*`;
const GENERIC = String.raw`<(?:[^<>;{}()]|<(?:[^<>;{}()]|<[^<>;{}()]*>)*>)*>`;

const GAPS = Object.freeze({
  'jvm-reflection': 'Reflection (Class.forName, getMethod, getDeclaredConstructor, Method.invoke, dynamic proxies, ServiceLoader) is used; the boundary it reaches is not lexically provable.',
  'jvm-receiver-type-unproven': 'A call is made on a receiver whose type is inferred (var or val from a call, an untyped lambda parameter, a chained call or element of a boundary type); it is not inventoried.',
  'jvm-receiver-unresolved': 'A call is made on a name declared nowhere in this file (an inherited field, a generated logger); its boundary is not inventoried.',
  'jvm-spring-unproven-bean': 'A Spring bean is looked up through a provider or by name; discovery cannot tie the lookup to one type.',
  'kotlin-string-template-call': 'A call inside a Kotlin string template is not inventoried.',
  'jvm-type-unresolved': 'A call is made on a type that only a wildcard import can name; its fully qualified name is not proven.',
});

export function discover({closure, read, mask}) {
  const units = closure.filter(file => /\.(?:java|kt)$/u.test(file)).sort().map(file => unit(file, read(file), mask));
  const index = typeIndex(units);
  const found = new Map(), gaps = new Map();
  for (const item of units) scan(item, index, found, gaps);
  const operationNames = new Set([...found.values()].flatMap(candidate => [...candidate.operations]));
  for (const item of units) chained(item, operationNames, gaps);
  const candidates = [...found.values()].filter(candidate => candidate.operations.size).map(candidate => ({
    tier: 'module', coordinate: candidate.coordinate, anchors: [...candidate.anchors.values()].slice(0, MAX_ANCHORS), operations: [...candidate.operations].sort(), capabilities: [...CAPABILITIES],
    completeness: candidate.findings.size || candidate.anchors.size > MAX_ANCHORS ? 'open' : 'exact',
    openFindings: [...candidate.findings].sort().map(code => ({code, detail: JVM_OPEN_FINDINGS[code]})).concat(candidate.anchors.size > MAX_ANCHORS ? [{code: 'jvm-anchor-limit', detail: JVM_OPEN_FINDINGS['jvm-anchor-limit']}] : []),
  }));
  const gapList = [...gaps.values()].map(gap => ({code: gap.code, detail: GAPS[gap.code], anchors: [...gap.anchors.values()].slice(0, MAX_ANCHORS)}));
  gapList.push({code: 'jvm-unseen-call-sites', detail: 'Calls on the result of another call, through a field of another object, through an interface the program implements itself, or from build-time generated code are not inventoried. The guest counts as an escape, then performs, any other call of a cut operation on the cut type in a loaded application class (method references too), except on a guest proxy (a Spring bean override). Reflection, MethodHandles, serializable method references and calls on an implementing class\'s type are not observed.', anchors: []});
  return {candidates, gaps: gapList};
}

// ---------------------------------------------------------------------------
// One source file: masked text, lines, blocks, imports, declarations.

function unit(file, bytes, mask) {
  const text = bytes.toString('utf8');
  const kotlin = file.endsWith('.kt');
  const templates = [];
  // Text blocks and raw strings first: the shared mask knows only one-line quotes.
  const blanked = text.replace(/"""[\s\S]*?"""/gu, (block, offset) => { if (kotlin && /\$\{[^}]*\(/u.test(block)) templates.push(offset); return `""${block.slice(2, -2).replace(/[^\n]/gu, ' ')}""`; });
  const {masked, literals} = mask(blanked);
  for (const literal of literals) if (kotlin && /\$\{[^}]*\(/u.test(literal.value ?? '')) templates.push(literal.start);
  const starts = [0];
  for (let at = 0; at < masked.length; at += 1) if (masked[at] === '\n') starts.push(at + 1);
  const line = offset => { let low = 0, high = starts.length - 1; while (low < high) { const mid = (low + high + 1) >> 1; if (starts[mid] <= offset) low = mid; else high = mid - 1; } return low + 1; };
  const blocks = pairs(masked, '{', '}'), parens = pairs(masked, '(', ')');
  const pkg = /^\s*package\s+([\w.]+)/mu.exec(masked)?.[1] ?? '';
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const item = {file, kotlin, text, masked, line, blocks, parens, pkg, digest, templates, keywords: kotlin ? KOTLIN_KEYWORDS : JAVA_KEYWORDS};
  item.imports = imports(item);
  item.types = typeDeclarations(item);
  return item;
}

function pairs(masked, open, close) {
  const out = [], stack = [];
  for (let at = 0; at < masked.length; at += 1) {
    if (masked[at] === open) stack.push(at);
    else if (masked[at] === close && stack.length) out.push({start: stack.pop(), end: at});
  }
  return out.sort((left, right) => left.start - right.start);
}
const innermost = (list, offset) => { let best = null; for (const item of list) if (item.start < offset && offset < item.end && (!best || item.start > best.start)) best = item; return best; };

function imports(item) {
  const types = new Map(), wildcards = [], statics = new Map(), functions = new Map();
  for (const match of item.masked.matchAll(/^\s*import\s+(static\s+)?([\w.]+?)(\.\*)?(?:\s+as\s+(\w+))?\s*;?\s*$/gmu)) {
    const [, isStatic, name, wildcard, alias] = match;
    if (isStatic) { if (!wildcard) statics.set(name.split('.').pop(), name.split('.').slice(0, -1).join('.')); continue; }
    if (wildcard) { wildcards.push(name); continue; }
    const simple = name.split('.').pop();
    if (/^[A-Z]/u.test(simple)) types.set(alias ?? simple, name);
    else if (item.kotlin) functions.set(alias ?? simple, {pkg: name.split('.').slice(0, -1).join('.'), name: simple});
  }
  return {types, wildcards, statics, functions};
}

function typeDeclarations(item) {
  const out = [];
  const pattern = item.kotlin
    ? /(?<![\w$.@:])(?:((?:(?:data|sealed|abstract|open|enum|annotation|inner|value|private|internal|public|protected|final|fun)\s+)*)(class|interface|object)\s+([A-Z_$][\w$]*)|companion\s+object(?:\s+([A-Z_$][\w$]*))?)/gu
    : /(?<![\w$.@])()(class|interface|enum|record|@\s*interface)\s+([A-Z_$][\w$]*)/gu;
  for (const match of item.masked.matchAll(pattern)) {
    const companion = item.kotlin && match[0].startsWith('companion');
    const name = companion ? (match[4] ?? 'Companion') : match[3];
    let kind = companion ? 'object' : match[2].replace(/\s+/gu, '');
    if (item.kotlin && /\benum\b/u.test(match[1] ?? '') && kind === 'class') kind = 'enum';
    const headerStart = match.index + match[0].length;
    const brace = item.blocks.find(block => block.start >= headerStart && !/[;]/u.test(item.masked.slice(headerStart, block.start)) && !/\n\s*\n/u.test(item.masked.slice(headerStart, block.start)) && (!item.kotlin || !/\b(?:fun|val|var|class|interface|object)\b/u.test(item.masked.slice(headerStart, block.start))));
    const header = item.masked.slice(headerStart, brace ? brace.start : (item.masked.indexOf('\n', headerStart) + 1 || item.masked.length));
    const preamble = item.masked.slice(Math.max(item.masked.lastIndexOf(';', match.index), item.masked.lastIndexOf('}', match.index), item.masked.lastIndexOf('{', match.index), 0), match.index);
    const annotations = new Set([...preamble.matchAll(/@\s*([\w.]+)/gu)].map(found => found[1].split('.').pop()));
    const supertypes = superTypes(item, header);
    out.push({name, kind, offset: match.index, body: brace ?? null, header, annotations, supertypes, data: item.kotlin && /\bdata\b/u.test(match[1] ?? ''), companion});
  }
  // Nesting: a declaration inside another's body is its member.
  for (const declaration of out) {
    const outer = out.filter(other => other !== declaration && other.body && other.body.start < declaration.offset && declaration.offset < other.body.end).sort((left, right) => right.body.start - left.body.start)[0];
    declaration.outer = outer ?? null;
  }
  for (const declaration of out) {
    const names = [];
    for (let at = declaration; at; at = at.outer) names.unshift(at.name);
    declaration.fqn = [item.pkg, ...names].filter(Boolean).join('.');
    declaration.members = declaration.body ? members(item, declaration) : {methods: new Set(), properties: new Set(), suspend: new Set(), beans: []};
  }
  return out;
}

function superTypes(item, header) {
  const out = [];
  const clean = header.replace(new RegExp(GENERIC, 'gu'), '');
  if (item.kotlin) {
    const at = clean.lastIndexOf(':', clean.length);
    if (at >= 0 && clean.lastIndexOf(')') < at) for (const part of clean.slice(at + 1).split(',')) { const name = /^\s*([\w.]+)/u.exec(part)?.[1]; if (name) out.push(name); }
    else { const after = /\)\s*:\s*([^{]*)$/u.exec(clean)?.[1]; if (after) for (const part of after.split(',')) { const name = /^\s*([\w.]+)/u.exec(part)?.[1]; if (name) out.push(name); } }
    return out;
  }
  for (const match of clean.matchAll(/\b(?:extends|implements)\s+([^{]*?)(?=\bimplements\b|\bpermits\b|$)/gu)) for (const part of match[1].split(',')) { const name = /^\s*([\w.]+)/u.exec(part)?.[1]; if (name) out.push(name); }
  return out;
}

function members(item, declaration) {
  const methods = new Set(), properties = new Set(), suspend = new Set(), beans = [];
  const body = declaration.body;
  const direct = offset => innermost(item.blocks, offset) === body;
  if (item.kotlin) {
    for (const match of item.masked.slice(body.start, body.end).matchAll(/(?<![\w$.])((?:@\s*[\w.]+(?:\([^)]*\))?\s+|(?:override|open|abstract|suspend|inline|operator|infix|private|public|protected|internal|final)\s+)*)fun\s+(?:<[^>]*>\s*)?(?:[\w.]+(?:<[^>]*>)?\??\.)?([a-zA-Z_]\w*)\s*\(/gu)) {
      const at = body.start + match.index + match[0].lastIndexOf('fun');
      if (!direct(at)) continue;
      methods.add(match[2]);
      if (/\bsuspend\b/u.test(match[1])) suspend.add(match[2]);
      if (/@\s*(?:\w+\s*\.\s*)*Bean\b/u.test(match[1])) { const close = innermost(item.parens, item.masked.indexOf('(', at) + 1); const type = close && /^\s*:\s*([\w.]+)/u.exec(item.masked.slice(close.end + 1))?.[1]; if (type) beans.push(type); }
    }
    for (const match of item.masked.slice(body.start, body.end).matchAll(/(?<![\w$.])(?:val|var)\s+([a-zA-Z_]\w*)/gu)) if (direct(body.start + match.index)) properties.add(match[1]);
    return {methods, properties, suspend, beans};
  }
  const segment = item.masked.slice(body.start, body.end);
  for (const match of segment.matchAll(new RegExp(String.raw`((?:@\s*[\w.]+(?:\s*\([^)]*\))?\s+)*)(?:(?:public|protected|private|static|final|abstract|default|synchronized|native|strictfp)\s+)*(?:${GENERIC}\s*)?(${TYPE})\s*(?:${GENERIC})?\s*(?:\[\s*\]\s*)*\s+([a-zA-Z_$][\w$]*)\s*\(`, 'gu'))) {
    const at = body.start + match.index + match[0].lastIndexOf(match[3]);
    if (!direct(at) || JAVA_KEYWORDS.has(match[3]) || (JAVA_KEYWORDS.has(match[2]) && !['void', 'int', 'long', 'boolean', 'double', 'float', 'short', 'byte', 'char'].includes(match[2])) || match[2] === 'new') continue;
    methods.add(match[3]);
    if (/@\s*(?:\w+\s*\.\s*)*Bean\b/u.test(match[1])) beans.push(match[2].replace(/\s+/gu, ''));
  }
  return {methods, properties, suspend, beans};
}

// ---------------------------------------------------------------------------
// The repository's types and functions, across the closure.

function typeIndex(units) {
  const types = new Map(), functions = new Map(), extensions = new Map();
  for (const item of units) {
    for (const declaration of item.types) types.set(declaration.fqn, {...declaration, file: item.file, unit: item});
    if (!item.kotlin) continue;
    for (const match of item.masked.matchAll(/(?<![\w$.])((?:(?:suspend|inline|private|public|internal|operator|infix)\s+)*)fun\s+(?:<[^>]*>\s*)?(?:([\w.]+)(?:<[^>]*>)?\??\.)?([a-zA-Z_]\w*)\s*\(/gu)) {
      const at = match.index + match[0].lastIndexOf('fun');
      const owner = item.types.find(declaration => declaration.body && declaration.body.start < at && at < declaration.body.end);
      if (match[2]) { const key = `${match[2].split('.').pop()}\0${match[3]}`; extensions.set(key, (extensions.get(key) ?? 0) + 1); }
      if (!owner && !match[2]) functions.set(`${item.pkg}\0${match[3]}`, {file: item.file, suspend: /\bsuspend\b/u.test(match[1])});
    }
  }
  // Every type a bean can be injected as: stereotyped classes (and their supertypes) and @Bean method return types.
  const beanCounts = new Map();
  const count = fqn => beanCounts.set(fqn, (beanCounts.get(fqn) ?? 0) + 1);
  for (const declaration of types.values()) {
    if ([...declaration.annotations].some(name => SPRING_STEREOTYPES.has(name))) for (const fqn of ancestry(declaration, types)) count(fqn);
    for (const bean of declaration.members.beans) { const fqn = resolveType(declaration.unit, bean, types); if (fqn) count(fqn); }
  }
  return {types, functions, extensions, beanCounts};
}

function ancestry(declaration, types, seen = new Set()) {
  if (seen.has(declaration.fqn)) return [];
  seen.add(declaration.fqn);
  const out = [declaration.fqn];
  for (const name of declaration.supertypes) {
    const fqn = resolveType(declaration.unit, name, types);
    if (!fqn) continue;
    const parent = types.get(fqn);
    if (parent) out.push(...ancestry(parent, types, seen).filter(item => !out.includes(item)));
    else if (!out.includes(fqn)) out.push(fqn);
  }
  return out;
}

/** The fully qualified name a type name denotes in `item`, or null. */
function resolveType(item, name, types) {
  const clean = name.replace(/\s+/gu, '');
  const [head, ...rest] = clean.split('.');
  if (!/^[A-Z]/u.test(head)) return clean.split('.').some(part => /^[A-Z]/u.test(part)) ? clean : null;
  const local = item.types.find(declaration => declaration.name === head && !declaration.outer);
  let base = local ? local.fqn : item.imports.types.get(head) ?? (types.has(item.pkg ? `${item.pkg}.${head}` : head) ? (item.pkg ? `${item.pkg}.${head}` : head) : null);
  if (!base) {
    const nested = item.types.find(declaration => declaration.name === head);
    if (nested) base = nested.fqn;
  }
  if (!base) {
    const wildcard = item.imports.wildcards.map(pkg => `${pkg}.${head}`).filter(fqn => types.has(fqn));
    if (wildcard.length === 1) base = wildcard[0];
  }
  return base ? [base, ...rest].join('.') : null;
}

// ---------------------------------------------------------------------------
// Declarations in scope and the calls they receive.

function declarations(item, index) {
  const out = [];
  const {masked, kotlin} = item;
  const add = (name, type, offset, kind) => {
    if (item.keywords.has(name)) return;
    const paren = innermost(item.parens, offset), block = innermost(item.blocks, offset);
    let scope = null;
    if (paren && (!block || paren.start > block.start)) {
      const after = masked.slice(paren.end + 1);
      const opening = /^\s*(?:throws\s+[\w.,\s]+)?(?::\s*[\w.<>?,\s]+?)?\s*\{/u.exec(after) ?? /^\s*:[^{=;]*\{/u.exec(after);
      const body = opening ? item.blocks.find(candidate => candidate.start === paren.end + 1 + opening[0].length - 1) : null;
      scope = body ? {start: body.start, end: body.end, field: false} : {start: paren.start, end: block ? block.end : masked.length, field: false};
      if (body && item.types.some(declaration => declaration.body === body)) scope.field = true;
    } else if (block && item.types.some(declaration => declaration.body === block)) scope = {start: block.start, end: block.end, field: true};
    else scope = {start: offset, end: block ? block.end : masked.length, field: false};
    out.push({name, type, offset, scope, kind});
  };
  const typeAt = (raw, offset) => {
    if (raw === null) return {unproven: true};
    const simple = raw.replace(/\s+/gu, '');
    if (SPRING_LOOKUPS.has(simple.split('.').pop())) return {lookup: true};
    return {name: simple, offset};
  };
  if (kotlin) {
    for (const match of masked.matchAll(new RegExp(String.raw`(?<![\w$.])(?:val|var)\s+([a-zA-Z_]\w*)\s*(?::\s*(${TYPE})\s*(?:${GENERIC})?\s*\??)?\s*(=)?`, 'gu'))) {
      let type = match[2] ?? null;
      if (!type && match[3]) {
        const init = new RegExp(String.raw`^\s*(${TYPE})\s*(?:${GENERIC})?\s*\(`, 'u').exec(masked.slice(match.index + match[0].length));
        type = init && /^[A-Z]/u.test(init[1].split('.').pop()) && resolveType(item, init[1], index.types) ? init[1] : null;
        if (!type) { add(match[1], {unproven: true}, match.index, 'val'); continue; }
      }
      if (!type && !match[3]) continue;
      add(match[1], typeAt(type, match.index), match.index, 'val');
    }
    for (const match of masked.matchAll(new RegExp(String.raw`(?<![\w$.]|(?:val|var)\s{1,8})([a-zA-Z_]\w*)\s*:\s*(${TYPE})\s*(?:${GENERIC})?\s*\??\s*(?=[,)=])`, 'gu')))
      add(match[1], typeAt(match[2], match.index), match.index, 'parameter');
    for (const match of masked.matchAll(/\{\s*([a-zA-Z_]\w*(?:\s*,\s*[a-zA-Z_]\w*)*)\s*->/gu)) for (const name of match[1].split(',')) add(name.trim(), {unproven: true}, match.index + 1, 'lambda');
    for (const match of masked.matchAll(/(?<![\w$.])(?:val|var)\s*\(([^)]*)\)/gu)) for (const name of match[1].split(',')) add(name.trim().split(/\s*:/u)[0], {unproven: true}, match.index, 'destructured');
    return out;
  }
  for (const match of masked.matchAll(new RegExp(String.raw`(?<![\w$.])(${TYPE})\s*(?:${GENERIC})?\s*(?:\[\s*\]\s*)*(?:\.\.\.\s*)?\s+([a-z_$][\w$]*)\s*(?=[=;,):]|$)`, 'gmu'))) {
    const type = match[1].replace(/\s+/gu, '');
    if (JAVA_KEYWORDS.has(type) && !['var', 'int', 'long', 'boolean', 'double', 'float', 'short', 'byte', 'char'].includes(type)) continue;
    if (/\b(?:new|return|throw|else|case)\s*$/u.test(masked.slice(Math.max(0, match.index - 8), match.index)) && type !== 'var') continue;
    if (type === 'var') {
      const init = new RegExp(String.raw`^\s*=\s*new\s+(${TYPE})\s*(?:${GENERIC})?\s*\(`, 'u').exec(masked.slice(match.index + match[0].length));
      add(match[2], init ? typeAt(init[1], match.index) : {unproven: true}, match.index, 'var');
      continue;
    }
    add(match[2], typeAt(type, match.index), match.index, 'declared');
  }
  for (const match of masked.matchAll(/(?<![\w$.])([a-z_$][\w$]*)\s*->/gu)) add(match[1], {unproven: true}, match.index, 'lambda');
  for (const match of masked.matchAll(/\(\s*([a-z_$][\w$]*(?:\s*,\s*[a-z_$][\w$]*)*)\s*\)\s*->/gu)) for (const name of match[1].split(',')) add(name.trim(), {unproven: true}, match.index + 1, 'lambda');
  return out;
}

function lookup(scopeDeclarations, name, offset, fieldsOnly = false) {
  // A local's scope starts at its declaration; a field's or parameter's is its whole body.
  const visible = scopeDeclarations.filter(item => item.name === name && item.scope.start <= offset && offset <= item.scope.end && (!fieldsOnly || item.scope.field));
  if (!visible.length) return null;
  const span = item => item.scope.end - item.scope.start;
  const best = Math.min(...visible.map(span));
  const closest = visible.filter(item => span(item) === best);
  const kinds = new Set(closest.map(item => JSON.stringify(item.type.name ?? item.type)));
  return kinds.size === 1 ? closest[0].type : {unproven: true};
}

function scan(item, index, found, gaps) {
  const {masked, kotlin, file} = item;
  const scope = declarations(item, index);
  const anchor = (start, end = start) => ({path: file, startLine: item.line(start), endLine: item.line(end), sourceDigest: item.digest});
  const gap = (code, at) => {
    const entry = gaps.get(`${code}\0${file}`) ?? {code, anchors: new Map()};
    const a = anchor(at);
    entry.anchors.set(`${a.startLine}`, a);
    gaps.set(`${code}\0${file}`, entry);
  };
  const ownTypes = new Set(item.types.map(declaration => declaration.fqn));
  const target = fqn => {
    if (!fqn || STANDARD.test(fqn) || ownTypes.has(fqn)) return null;
    const declared = index.types.get(fqn);
    if (declared && (declared.kind === 'record' || declared.kind === 'enum' || declared.data || declared.kind === '@interface' || declared.kind === 'annotation'
      || declared.supertypes.some(name => /(?:Exception|Error|Throwable)$/u.test(name)))) return null;
    return {fqn, declared};
  };
  const packageMismatch = item.pkg && !(`/${file}`.slice(0, -(file.split('/').pop().length + 1)).endsWith(`/${item.pkg.replaceAll('.', '/')}`));
  const candidate = (specifier, exportName) => {
    const coordinate = {kind: 'module', language: 'jvm', importer: file, specifier, exportName};
    const key = JSON.stringify(coordinate);
    if (!found.has(key)) found.set(key, {coordinate, anchors: new Map(), operations: new Set(), findings: new Set(packageMismatch ? ['jvm-package-directory'] : [])});
    return found.get(key);
  };
  const call = (resolved, operation, start, end) => {
    const typeName = resolved.fqn.split('.').pop();
    const entry = candidate(resolved.fqn, typeName);
    const a = anchor(start, end);
    entry.anchors.set(`${a.startLine}:${a.endLine}`, a);
    entry.operations.add(operation);
    const declared = resolved.declared;
    if (kotlin && declared && declared.members.suspend.has(operation)) entry.findings.add('kotlin-suspend-call');
    if (index.extensions.has(`${typeName}\0${operation}`) && !(declared?.members.methods.has(operation))) entry.findings.add('kotlin-extension-call');
    if (declared && declared.kind === 'interface' && (index.beanCounts.get(resolved.fqn) ?? 0) > 1) entry.findings.add('jvm-spring-unproven-bean');
    return entry;
  };
  const receiverType = (name, offset, fieldsOnly) => {
    const declared = lookup(scope, name, offset, fieldsOnly);
    if (!declared) return null;
    if (declared.unproven || declared.lookup) return declared;
    const fqn = resolveType(item, declared.name, index.types);
    return fqn ? {fqn} : {unresolvedType: true};
  };
  const isTypeName = (name, offset) => /^[A-Z]/u.test(name) && !lookup(scope, name, offset);

  // Receiver calls: name.method( and this.name.method( (Kotlin also ?. and !!.).
  const callPattern = kotlin ? /(?<![\w$.])(?:(this)\s*\.\s*)?([A-Za-z_$][\w$]*)\s*(?:\?\.|!!\.|\.)\s*([A-Za-z_$][\w$]*)\s*(\()/gu : /(?<![\w$.])(?:(this)\s*\.\s*)?([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*(\()/gu;
  for (const match of masked.matchAll(callPattern)) {
    const [, self, name, operation] = match;
    const start = match.index, end = match.index + match[0].length - 1;
    if (item.keywords.has(name) && name !== 'it' || name === 'super') continue;
    if (/^[a-z]/u.test(name) && kotlin && name === 'it') { gap('jvm-receiver-type-unproven', start); continue; }
    if (isTypeName(name, start) && !self) {
      if (/^(?:class|java)$/u.test(operation)) continue;
      const fqn = resolveType(item, name, index.types);
      if (!fqn) { if (item.imports.wildcards.length && !JAVA_LANG.has(name)) gap('jvm-type-unresolved', start); continue; }
      const declaredType = index.types.get(fqn);
      const companion = declaredType?.kind !== 'object' && declaredType ? [...index.types.values()].find(other => other.companion && other.outer?.fqn === fqn && other.members.methods.has(operation)) : null;
      const resolved = target(companion ? companion.fqn : fqn);
      if (resolved) call(resolved, operation, start, end);
      continue;
    }
    if (/^[A-Z]/u.test(name) && !self) continue;
    const type = receiverType(name, start, Boolean(self));
    if (!type) {
      if (/^[a-z_]/u.test(name) && !isPackagePrefix(masked, start)) gap('jvm-receiver-unresolved', start);
      continue;
    }
    if (type.lookup) { gap('jvm-spring-unproven-bean', start); continue; }
    if (type.unproven) { gap('jvm-receiver-type-unproven', start); continue; }
    if (type.unresolvedType) continue;
    const resolved = target(type.fqn);
    if (resolved) call(resolved, operation, start, end);
  }
  // Fully qualified static calls: com.acme.Type.method(.
  for (const match of masked.matchAll(/(?<![\w$.])((?:[a-z_][\w$]*\s*\.\s*)+[A-Z][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/gu)) {
    const fqn = match[1].replace(/\s+/gu, '');
    if (lookup(scope, fqn.split('.')[0], match.index)) continue;
    const resolved = target(fqn);
    if (resolved) call(resolved, match[2], match.index, match.index + match[0].length - 1);
  }
  // Method references open the candidate of their type.
  for (const match of masked.matchAll(/(?<![\w$.:])([A-Za-z_$][\w$]*)\s*::\s*([A-Za-z_$][\w$]*)/gu)) {
    const [, name, operation] = match;
    if (operation === 'new' || operation === 'class' || name === 'this' || name === 'super') continue;
    const fqn = isTypeName(name, match.index) ? resolveType(item, name, index.types) : receiverType(name, match.index, false)?.fqn;
    const resolved = target(fqn ?? null);
    if (!resolved) continue;
    call(resolved, operation, match.index, match.index + match[0].length - 1).findings.add('jvm-method-reference');
  }
  // Unqualified calls: Java static imports and Kotlin top-level functions of other files.
  for (const match of masked.matchAll(/(?<![\w$.:])([a-z_$][\w$]*)\s*\(/gu)) {
    const name = match[1];
    if (item.keywords.has(name) || /\bfun\s+(?:<[^>]*>\s*)?$/u.test(masked.slice(Math.max(0, match.index - 40), match.index))) continue;
    const start = match.index, end = match.index + match[0].length - 1;
    if (!kotlin) {
      const owner = item.imports.statics.get(name);
      const resolved = owner ? target(owner) : null;
      if (resolved) call(resolved, name, start, end);
      continue;
    }
    const imported = item.imports.functions.get(name);
    const pkg = imported ? imported.pkg : index.functions.has(`${item.pkg}\0${name}`) && index.functions.get(`${item.pkg}\0${name}`).file !== file ? item.pkg : null;
    const fn = pkg !== null ? index.functions.get(`${pkg}\0${imported?.name ?? name}`) : null;
    if (!fn || STANDARD.test(`${pkg}.`)) continue;
    const entry = candidate(pkg, imported?.name ?? name);
    const a = anchor(start, end);
    entry.anchors.set(`${a.startLine}:${a.endLine}`, a);
    entry.operations.add(imported?.name ?? name);
    if (fn.suspend) entry.findings.add('kotlin-suspend-call');
  }
  if (kotlin) {
    for (const match of masked.matchAll(/(?<![\w$.:])::\s*([a-z_]\w*)/gu)) {
      const imported = item.imports.functions.get(match[1]);
      const pkg = imported ? imported.pkg : index.functions.has(`${item.pkg}\0${match[1]}`) ? item.pkg : null;
      if (pkg === null || !index.functions.has(`${pkg}\0${imported?.name ?? match[1]}`) || index.functions.get(`${pkg}\0${imported?.name ?? match[1]}`).file === file) continue;
      const entry = candidate(pkg, imported?.name ?? match[1]);
      const a = anchor(match.index);
      entry.anchors.set(`${a.startLine}:${a.endLine}`, a);
      entry.operations.add(imported?.name ?? match[1]);
      entry.findings.add('jvm-method-reference');
    }
    // Scope functions and property reads on a typed receiver open that receiver's candidate.
    for (const match of masked.matchAll(/(?<![\w$.])(?:([A-Za-z_]\w*)\s*(?:\?\.|\.)\s*(apply|run)\s*\{|with\s*\(\s*([A-Za-z_]\w*)\s*\))/gu)) {
      const name = match[1] ?? match[3];
      const type = receiverType(name, match.index, false);
      const resolved = type?.fqn ? target(type.fqn) : null;
      const entry = resolved ? found.get(JSON.stringify({kind: 'module', language: 'jvm', importer: file, specifier: resolved.fqn, exportName: resolved.fqn.split('.').pop()})) : null;
      if (entry) entry.findings.add('kotlin-scope-function');
    }
    for (const match of masked.matchAll(/(?<![\w$.])([a-z_]\w*)\s*(?:\?\.|!!\.|\.)\s*([a-z_]\w*)\b(?!\s*[({])/gu)) {
      const type = receiverType(match[1], match.index, false);
      const resolved = type?.fqn ? target(type.fqn) : null;
      if (!resolved?.declared?.members.properties.has(match[2])) continue;
      const entry = found.get(JSON.stringify({kind: 'module', language: 'jvm', importer: file, specifier: resolved.fqn, exportName: resolved.fqn.split('.').pop()}));
      if (entry) entry.findings.add('kotlin-property-access');
    }
  }
  for (const match of masked.matchAll(/\bClass\s*\.\s*forName\s*\(|\.\s*(?:getMethod|getDeclaredMethod|getMethods|getDeclaredMethods|getConstructor|getDeclaredConstructor|getField|getDeclaredField)\s*\(|\bMethodHandles\s*\.\s*(?:lookup|privateLookupIn)\s*\(|\bProxy\s*\.\s*newProxyInstance\s*\(|\bServiceLoader\s*\.\s*load\s*\(/gu)) gap('jvm-reflection', match.index);
  for (const match of masked.matchAll(/(?<![\w$])getBean\s*\(/gu)) gap('jvm-spring-unproven-bean', match.index);
  for (const at of item.templates) gap('kotlin-string-template-call', at);
}

/** Calls on a chained receiver (a call result or an element) whose method name a candidate also calls: not proven. */
function chained(item, operations, gaps) {
  for (const match of item.masked.matchAll(/[)\]]\s*(?:\?\.|!!\.|\.)\s*([A-Za-z_$][\w$]*)\s*\(/gu)) {
    if (!operations.has(match[1])) continue;
    const entry = gaps.get(`jvm-receiver-type-unproven\0${item.file}`) ?? {code: 'jvm-receiver-type-unproven', anchors: new Map()};
    const line = item.line(match.index);
    entry.anchors.set(`${line}`, {path: item.file, startLine: line, endLine: line, sourceDigest: item.digest});
    gaps.set(`jvm-receiver-type-unproven\0${item.file}`, entry);
  }
}

function isPackagePrefix(masked, at) { return /^[a-z_][\w$]*(?:\s*\.\s*[a-z_][\w$]*)*\s*\.\s*[A-Z]/u.test(masked.slice(at)); }

const JAVA_LANG = new Set('Boolean Byte Character Class ClassLoader Double Enum Float Integer Iterable Long Math Number Object Process ProcessBuilder Runtime Short StackWalker StrictMath String StringBuilder StringBuffer System Thread ThreadLocal Throwable Void Record Exception RuntimeException Error'.split(' '));
