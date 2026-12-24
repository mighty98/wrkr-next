import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {BOUNDARY_INVENTORY_LIMITS, sealBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {processWorldPlanJsonSchema} from '@thewrkr/worlds-contracts/process-world';
import {discoverRubyFileLoads} from '@thewrkr/worlds-intake/ruby/ruby-module-discovery';

/**
 * Deterministic process-boundary discovery for one committed entry file.
 *
 * It reads source at an exact revision and proposes every process boundary it
 * can prove lexically: argv, named env reads, stdin, stdout/stderr, exit,
 * literal file reads and writes, wall/monotonic clock reads and pseudo/secure
 * randomness, and the runtime's own randomness where a runtime guest cuts it.
 * Each candidate is anchored to the source lines that prove it.
 * Comments are ignored; a call whose name or path is computed becomes an
 * inventory gap, never a guessed boundary. Third-party code is not scanned and
 * is recorded as a gap. The world author may only cut what this returns.
 */
export const PROCESS_DISCOVERY_VERSION = '1.0.0';
export const PROCESS_DISCOVERY_LIMITS = Object.freeze({files: 400, bytes: 4 * 1024 * 1024});
const LANGUAGES = Object.freeze({
  '.py': 'python', '.js': 'ecmascript', '.mjs': 'ecmascript', '.cjs': 'ecmascript', '.ts': 'ecmascript', '.mts': 'ecmascript', '.cts': 'ecmascript',
  '.go': 'go', '.rs': 'rust', '.java': 'jvm', '.kt': 'jvm', '.rb': 'ruby', '.php': 'php', '.cs': 'dotnet',
});
const COMMENT_STYLE = Object.freeze({python: 'hash', ruby: 'hash', ecmascript: 'c', go: 'c', rust: 'c', jvm: 'c', php: 'c', dotnet: 'c'});

/** The language adapter that owns an entry file, or 'container' for a Dockerfile. */
export function processEntryLanguage(entryPath) {
  if (typeof entryPath !== 'string') return null;
  if (/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/u.test(entryPath)) return 'container';
  return LANGUAGES[path.posix.extname(entryPath)] ?? null;
}

/**
 * Coordinate kinds the process tier can install for an entry language, and
 * the mechanism that installs each. Most runtimes read the clock and
 * randomness through libc, where the preloaded guest cuts them. Where a
 * runtime reads them around that guest, a runtime guest installs the cut
 * runtime-natively:
 * - Go reads the clock through the vDSO and randomness through raw
 *   syscalls; the Go build overlay guest compiles the cuts into time.Now,
 *   crypto/rand.Reader, the system randomness Go 1.24+ key generation reads
 *   around it and the auto-seeded math/rand sources. It also seeds the
 *   runtime's internal randomness (map order, select, maphash, sync.Map),
 *   giving each goroutine a stream of its own, installed as its own
 *   mechanism.
 * - Node and .NET draw cryptographic randomness from an OpenSSL DRBG; the
 *   OpenSSL RAND provider guest replaces it (Node's Math.random is seeded by
 *   the V8 seed flag), and on a Node whose OpenSSL cannot load providers the
 *   Node crypto guest answers the JavaScript crypto functions. A .NET random
 *   cut uses a runtime guest for RandomNumberGenerator or Guid.NewGuid. The
 *   OpenSSL provider controls cryptographic bytes; admitted application GUID
 *   calls are redirected through verified portable-PDB anchors to a separate
 *   seeded stream, so framework tracing cannot advance it. Other .NET random
 *   APIs and random devices remain the preloaded guest's.
 * - JVM service threads read the monotonic clock, and java.util.Random seeds
 *   itself from it; the java agent guest answers the program's own
 *   System.nanoTime calls and Random's seed.
 */
export function processWorldMechanisms(language, candidates = []) {
  const base = {process: 'process-input', filesystem: 'filesystem-overlay'};
  if (language === 'go') return Object.freeze({...base, clock: 'runtime-clock', random: 'runtime-random', 'random:runtime': 'runtime-internal-random'});
  if (language === 'jvm') return Object.freeze({...base, clock: 'runtime-clock', random: 'runtime-random'});
  const runtimeRandom = language === 'ecmascript' || (language === 'dotnet' && candidates.some(candidate => candidate.coordinate.kind === 'random' && candidate.operations.some(operation => operation.startsWith('RandomNumberGenerator') || operation === 'Guid.NewGuid')));
  return Object.freeze({...base, clock: 'preload-clock', random: runtimeRandom ? 'runtime-random' : 'preload-random'});
}

/** Reads one revision of a git checkout as discovery source. */
export function gitProcessSource(repository, revision) {
  if (!/^[a-f0-9]{40,64}$/u.test(revision ?? '')) throw new Error('Process discovery requires an exact revision');
  const files = execFileSync('git', ['-C', repository, 'ls-tree', '-r', '--name-only', '-z', revision], {maxBuffer: 64 * 1024 * 1024}).toString('utf8').split('\0').filter(Boolean);
  return {files, read: file => execFileSync('git', ['-C', repository, 'show', `${revision}:${file}`], {maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']})};
}

/**
 * Discovers the process boundaries of `entryPath` and returns the sealed
 * inventory, the mechanisms its adapter can install and the entry language.
 */
export function discoverProcessBoundaries({repository, revision, entryPath, source, adapter}) {
  const language = processEntryLanguage(entryPath);
  if (!language) throw Object.assign(new Error('Process discovery supports a committed source entry or Dockerfile'), {code: 'PROCESS_ENTRY_UNSUPPORTED'});
  const files = new Set(source.files);
  if (!files.has(entryPath)) throw Object.assign(new Error('Process entry is not a committed file at this revision'), {code: 'PROCESS_ENTRY_MISSING'});
  const found = new Map(), gaps = [];
  const closure = language === 'container' ? {files: [entryPath], capped: false, goModuleMissing: false} : sourceClosure(language, entryPath, files, source);
  gaps.push(...(closure.gaps ?? []));
  const texts = new Map();
  for (const file of closure.files) texts.set(file, source.read(file));
  if (language === 'container') containerBoundaries(entryPath, texts.get(entryPath), found, gaps, source, files);
  else for (const [file, bytes] of texts) scanFile(language, file, bytes, found, gaps);
  if (!found.size || ![...found.values()].some(item => item.coordinate.kind === 'process' && item.coordinate.channel === 'exit')) {
    const text = texts.get(entryPath).toString('utf8');
    add(found, {kind: 'process', channel: 'exit', name: null}, anchorAt(entryPath, texts.get(entryPath), entryLine(language, text)), ['exit'], ['observe']);
  }
  if (closure.capped) gaps.push({code: 'scan-capped', detail: `The source closure exceeded ${PROCESS_DISCOVERY_LIMITS.files} files or ${PROCESS_DISCOVERY_LIMITS.bytes} bytes; boundaries in unscanned files are not inventoried.`, anchors: []});
  if (language !== 'container') gaps.push({code: 'external-code-unscanned', detail: 'Standard-library and third-party code outside the repository is not scanned; boundaries it crosses are observed only at run time.', anchors: []});
  if (closure.goModuleMissing) gaps.push({code: 'go-module-undeclared', detail: 'No go.mod encloses the entry, so its imports cannot be resolved to repository packages; only the entry\'s own package directory is scanned.', anchors: [anchorAt(entryPath, texts.get(entryPath), 1)]});
  if (language === 'go') gaps.push(
    {code: 'go-runtime-randomness-unlineaged', detail: 'Goroutines that the runtime, a timer callback (time.AfterFunc) or a finalizer starts have no lineage, so the runtime randomness cut does not answer their map, select, maphash and sync.Map draws; where the source uses runtime randomness those draws are escapes.', anchors: []},
    {code: 'go-runtime-randomness-scheduling', detail: 'Runtime randomness is answered per goroutine lineage, so a goroutine whose own path depends on scheduling (which worker takes a job, which goroutine first touches a shared sync.Map) still draws a scheduling-dependent sequence, as does key generation under GODEBUG=fips140=on and a stepping clock read by concurrent goroutines. A result that depends on them differs between the determinism runs and is refused.', anchors: []});
  if (language === 'jvm') gaps.push({code: 'jvm-runtime-internal-clock', detail: 'Only System.nanoTime call sites in program classes and java.util.Random seeds are cut. The JDK keeps the real monotonic clock, as answering it from the world would stall its timed waits: java.util.concurrent, Thread, Object.wait, Process, NIO and java.net.http timeouts and what they return (awaitNanos, getDelay); System.nanoTime by reflection or a looked-up MethodHandle; and the Set.of and Map.of order salt, read at JVM boot. A result that depends on them differs between the runs and is refused.', anchors: []});
  if (language === 'ecmascript' && [...found.values()].some(item => item.coordinate.kind === 'random')) gaps.push({code: 'node-legacy-openssl-randomness', detail: 'On a Node whose OpenSSL predates 3 (Node 16 and earlier) the Node crypto guest answers randomBytes, randomFill, randomUUID, randomInt and getRandomValues, but key generation, Diffie-Hellman, signature and encryption padding and TLS draw from OpenSSL\'s own generator, which mixes thread identity and time into what the world seeds: there a random cut with key generation or Diffie-Hellman operations is not installed, and a result that depends on the rest is refused when the determinism runs differ.', anchors: []});
  if (language === 'dotnet' && [...found.values()].some(item => item.operations.has('Guid.NewGuid'))) gaps.push({code: 'dotnet-guid-call-site-scope', detail: 'Application GUID control requires a direct dotnet DLL launcher, .NET 8+, matching portable PDB source checksums and redirectable calls. Reflection, delegates, external code and unscanned sources are not covered. Concurrent calls share an application stream; scheduling-dependent outputs must still agree across fresh instances. Instrumented behavior does not establish native parity.', anchors: []});
  if (language === 'container') gaps.push({code: 'container-entry-opaque', detail: 'Only a literal Dockerfile build lineage to one committed C translation unit is scanned. Other image code, included headers, and direct syscalls remain outside source discovery.', anchors: [anchorAt(entryPath, texts.get(entryPath), 1)]});
  const candidates = [...found.values()].map(item => {
    const finding = uncontrollable(language, item.coordinate, item.operations, item.anchors.size);
    return {
      tier: item.coordinate.kind === 'filesystem' ? 'filesystem' : 'process', coordinate: item.coordinate, anchors: firstAnchors(item.anchors.values()),
      operations: [...item.operations].sort(), capabilities: [...item.capabilities].sort(), completeness: finding ? 'open' : 'exact',
      openFindings: finding ? [finding] : [],
    };
  });
  const inventory = sealBoundaryInventory({source: {repository, revision}, entry: {path: entryPath, symbol: null}, adapter, candidates, gaps: dedupeGaps(gaps)});
  return Object.freeze({inventory, mechanisms: processWorldMechanisms(language, inventory.candidates), language, closure: Object.freeze([...closure.files])});
}

/**
 * Clock and random boundaries that a language runtime reads around any cut the
 * process tier can install. They stay open findings instead of cuts.
 */
function uncontrollable(language, coordinate, operations, anchorCount) {
  if (language === 'dotnet' && coordinate.kind === 'random' && operations.has('Guid.NewGuid')) {
    if (anchorCount > BOUNDARY_INVENTORY_LIMITS.anchors) return {code: 'dotnet-guid-anchor-limit', detail: `Application GUID control requires every call-site anchor; this boundary exceeds the ${BOUNDARY_INVENTORY_LIMITS.anchors}-anchor inventory limit.`};
    if (operations.size !== 1) return {code: 'dotnet-guid-mixed-operations', detail: 'Application GUID calls and other random APIs share this boundary. Separately authenticated operation anchors are required before this mixed boundary can be controlled.'};
  }
  return null;
}

/** Identity of the process-world adapter: the code that discovers and installs its cuts, and its conformance vectors. */
export function processWorldAdapterIdentity({implementationFiles, conformanceDirectory}) {
  const hash = createHash('sha256');
  for (const file of [...implementationFiles].sort()) hash.update(path.basename(file)).update('\0').update(readBytes(file)).update('\0');
  const conformance = createHash('sha256');
  for (const name of listJson(conformanceDirectory)) conformance.update(name).update('\0').update(readBytes(path.join(conformanceDirectory, name))).update('\0');
  return Object.freeze({id: 'process-world', version: PROCESS_DISCOVERY_VERSION, implementationDigest: `sha256:${hash.digest('hex')}`, conformanceDigest: `sha256:${conformance.digest('hex')}`});
}

// ---------------------------------------------------------------------------
// Source closure: the entry plus repository-local code it reaches.

/** The entry plus the repository-local files of its language it reaches (shared with module discovery). */
export function processSourceClosure(language, entryPath, files, source) { return sourceClosure(language, entryPath, files, source); }
function sourceClosure(language, entryPath, files, source) {
  const result = [], seen = new Set(), queue = [entryPath], gaps = [];
  let bytes = 0, capped = false;
  const goModuleFile = language === 'go' ? path.posix.join(nearest(entryPath, files, ['go.mod']), 'go.mod') : null;
  const goModule = goModuleFile && files.has(goModuleFile) ? path.posix.dirname(goModuleFile) : null;
  const context = {files, goModule, goModulePath: goModule === null ? null : /^\s*module\s+(\S+)/mu.exec(source.read(goModuleFile).toString('utf8'))?.[1] ?? null};
  const visit = file => { if (!seen.has(file) && files.has(file)) { seen.add(file); queue.push(file); } };
  seen.add(entryPath);
  const sameLanguage = file => processEntryLanguage(file) === language;
  const tree = (root, test) => [...files].filter(file => (root === '.' || file.startsWith(root + '/')) && test(file) && !/(?:^|\/)(?:node_modules|vendor|target|bin|obj|build|dist|\.venv|venv|__pycache__|testdata)\//u.test(file)).sort();
  if (language === 'go') for (const file of tree(path.posix.dirname(entryPath), file => file.endsWith('.go') && !file.endsWith('_test.go') && path.posix.dirname(file) === path.posix.dirname(entryPath))) visit(file);
  if (language === 'rust') { const crate = nearest(entryPath, files, ['Cargo.toml']); for (const file of tree(path.posix.join(crate, 'src').replace(/^\.\//u, ''), file => file.endsWith('.rs'))) visit(file); }
  if (language === 'jvm') { const root = /^(.*?src\/main\/(?:java|kotlin))\//u.exec(entryPath)?.[1] ?? path.posix.dirname(entryPath); for (const file of tree(root, file => /\.(?:java|kt)$/u.test(file))) visit(file); }
  if (language === 'dotnet') { const project = nearestMatching(entryPath, files, /\.(?:cs|fs)proj$/u); for (const file of tree(project, file => file.endsWith('.cs'))) visit(file); }
  while (queue.length) {
    const file = queue.shift();
    const bytes0 = source.read(file);
    bytes += bytes0.length;
    if (result.length >= PROCESS_DISCOVERY_LIMITS.files || bytes > PROCESS_DISCOVERY_LIMITS.bytes) { capped = true; break; }
    result.push(file);
    if (language === 'ruby') {
      const discovery = discoverRubyFileLoads(bytes0.toString('utf8'));
      for (const item of discovery.loads.filter(item => item.kind === 'require_relative')) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), item.value));
        if (path.posix.isAbsolute(target) || target === '..' || target.startsWith('../')) continue;
        const local = [target, target + '.rb'].find(candidate => files.has(candidate));
        if (local && sameLanguage(local)) visit(local);
      }
      for (const gap of discovery.gaps) gaps.push({code: gap.code, detail: gap.detail, anchors: gap.lines.map(line => anchorAt(file, bytes0, line))});
    } else {
      const {literals} = mask(language, bytes0.toString('utf8'));
      for (const local of localReferences(language, file, literals, context)) if (sameLanguage(local)) visit(local);
    }
  }
  return {files: result.sort(), capped, gaps, goModuleMissing: language === 'go' && goModule === null};
}

function localReferences(language, file, literals, {files, goModule, goModulePath}) {
  const directory = path.posix.dirname(file), out = [];
  const resolveAny = candidates => candidates.map(candidate => path.posix.normalize(candidate)).find(candidate => !candidate.startsWith('..') && files.has(candidate));
  for (const {context, value} of literals) {
    let hit;
    if (language === 'ecmascript' && value.startsWith('.') && /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)$/u.test(context))
      hit = resolveAny(['', '.js', '.mjs', '.cjs', '.ts', '.mts', '/index.js', '/index.ts', '/index.mjs'].map(suffix => path.posix.join(directory, value) + suffix));
    if (language === 'php' && /\b(?:require|include)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*)?$/u.test(context)) hit = resolveAny([path.posix.join(/__DIR__/u.test(context) ? directory : '.', value.replace(/^\//u, ''))]);
    if (language === 'go' && goModulePath && (value === goModulePath || value.startsWith(goModulePath + '/'))) {
      const target = path.posix.join(goModule, value.slice(goModulePath.length).replace(/^\//u, ''));
      for (const candidate of [...files].filter(item => path.posix.dirname(item) === target && item.endsWith('.go') && !item.endsWith('_test.go')).sort()) out.push(candidate);
    }
    if (hit) out.push(hit);
  }
  if (language === 'python') out.push(...pythonReferences(file, literals.text, files));
  return out;
}

function pythonReferences(file, text, files) {
  const out = [], directory = path.posix.dirname(file);
  const roots = [directory];
  for (let current = directory; current !== '.' && files.has(path.posix.join(current, '__init__.py')); current = path.posix.dirname(current)) roots.push(path.posix.dirname(current));
  roots.push('.');
  const module = (base, dotted) => { const stem = path.posix.join(base, ...dotted.split('.')); return [stem + '.py', stem + '/__init__.py'].map(candidate => path.posix.normalize(candidate)).find(candidate => files.has(candidate)); };
  const first = part => part.trim().replace(/^\(/u, '').split(/\s+/u)[0];
  for (const match of text.matchAll(/^[ \t]*(?:from[ \t]+(\.*)([A-Za-z_][\w.]*)?[ \t]+import[ \t]+([^\n#]+)|import[ \t]+([^\n#]+))/gmu)) {
    if (match[4]) { for (const part of match[4].split(',')) { const hit = roots.map(root => module(root, first(part))).find(Boolean); if (hit) out.push(hit); } continue; }
    const dots = match[1].length, name = match[2] ?? '';
    let bases = roots;
    if (dots) { let base = directory; for (let level = 1; level < dots; level += 1) base = path.posix.dirname(base); bases = [base]; }
    if (name) { const hit = bases.map(base => module(base, name)).find(Boolean); if (hit) out.push(hit); }
    for (const part of match[3].split(',')) {
      const child = first(part);
      if (!/^[A-Za-z_]\w*$/u.test(child)) continue;
      const hit = bases.map(base => module(base, name ? `${name}.${child}` : child)).find(Boolean);
      if (hit) out.push(hit);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lexical scan.

/**
 * Replaces comments with spaces and string contents with \u0001, keeping every
 * byte offset and newline. Patterns match the masked code; literal values are
 * read back from the original text at the same offsets. The `${...}`
 * interpolations of a JavaScript template literal are code, so they stay
 * unmasked (and may nest further templates); the template is then dynamic.
 */
export function maskSource(language, text) { return mask(language, text); }
function mask(language, text) {
  const style = COMMENT_STYLE[language];
  const out = text.split(''), literals = [], templates = [];
  let index = 0;
  const blank = (from, to) => { for (let at = from; at < to; at += 1) if (out[at] !== '\n') out[at] = ' '; };
  const fill = (from, to) => { for (let at = from; at < to; at += 1) if (out[at] !== '\n') out[at] = '\u0001'; };
  /** Masks template text from `from` up to its end or next interpolation, and returns where code resumes. */
  const templateText = (from, literal) => {
    let at = from;
    while (at < text.length && text[at] !== '`' && !text.startsWith('${', at)) {
      if (text[at] === '\\') { literal.dynamic = true; at += 2; continue; }
      at += 1;
    }
    const stop = Math.min(at, text.length);
    fill(from, stop);
    if (text.startsWith('${', stop)) { literal.dynamic = true; blank(stop, stop + 2); templates.push({literal, depth: 0}); return stop + 2; }
    literal.value = text.slice(literal.start + 1, stop);
    literal.end = Math.min(stop + 1, text.length);
    return literal.end;
  };
  while (index < text.length) {
    const char = text[index], next = text[index + 1];
    if (templates.length && char === '{') { templates.at(-1).depth += 1; index += 1; continue; }
    if (templates.length && char === '}') {
      const open = templates.at(-1);
      if (open.depth) { open.depth -= 1; index += 1; continue; }
      templates.pop();
      blank(index, index + 1);
      index = templateText(index + 1, open.literal);
      continue;
    }
    if (language === 'ecmascript' && char === '`') {
      const literal = {start: index, end: text.length, value: '', dynamic: false};
      literals.push(literal);
      index = templateText(index + 1, literal);
      continue;
    }
    if (style === 'hash' && char === '#' && !(language === 'ruby' && next === '{')) { const end = text.indexOf('\n', index); blank(index, end < 0 ? text.length : end); index = end < 0 ? text.length : end; continue; }
    if (style === 'c' && char === '/' && next === '/') { const end = text.indexOf('\n', index); blank(index, end < 0 ? text.length : end); index = end < 0 ? text.length : end; continue; }
    if (style === 'c' && char === '/' && next === '*') { const end = text.indexOf('*/', index + 2); const stop = end < 0 ? text.length : end + 2; blank(index, stop); index = stop; continue; }
    if (language === 'php' && char === '#' && next !== '[') { const end = text.indexOf('\n', index); blank(index, end < 0 ? text.length : end); index = end < 0 ? text.length : end; continue; }
    const quote = char === '"' || (char === "'" && language !== 'rust') || (char === '`' && language === 'go');
    if (quote) {
      const triple = language === 'python' && text.startsWith(char.repeat(3), index);
      const delimiter = triple ? char.repeat(3) : char;
      const raw = (language === 'go' && char === '`');
      let at = index + delimiter.length, dynamic = false;
      while (at < text.length && !text.startsWith(delimiter, at)) {
        if (!raw && text[at] === '\\') { dynamic = true; at += 2; continue; }
        if (!triple && text[at] === '\n' && !(char === '`')) break;
        at += 1;
      }
      const end = Math.min(at, text.length);
      const prefix = text.slice(Math.max(0, index - 2), index);
      if ((language === 'python' && /[fF][rRbB]?$|[rRbB][fF]$/u.test(prefix)) || ((language === 'ruby' || language === 'php') && char === '"' && /#\{|\$[A-Za-z_{]/u.test(text.slice(index, end))) || (language === 'dotnet' && /\$@?$/u.test(prefix))) dynamic = true;
      literals.push({start: index, end: end + delimiter.length, value: text.slice(index + delimiter.length, end), dynamic, context: text.slice(Math.max(0, index - 80), index).replace(/[\s\S]*\n/u, '')});
      fill(index + delimiter.length, end);
      index = end + delimiter.length;
      continue;
    }
    index += 1;
  }
  const masked = out.join('');
  literals.text = masked;
  for (const literal of literals) literal.context = maskedContext(masked, literal.start);
  return {masked, literals};
}
function maskedContext(masked, at) { return masked.slice(Math.max(0, at - 80), at).replace(/[\s\S]*\n/u, ''); }

/** One rule: `pattern` matches masked code; `literal` says the boundary names a string argument right after the match. */
const RULES = {
  python: [
    {kind: 'argv', pattern: /\bsys\s*\.\s*argv\b|\bargparse\s*\.\s*ArgumentParser\s*\(|\b(?:click|typer)\s*\.\s*(?:command|group|argument|option|run|Typer)\b|\bfire\s*\.\s*Fire\s*\(/gu},
    {kind: 'env', pattern: /\bos\s*\.\s*(?:environ\s*\.\s*get|getenv|environ\s*\.\s*setdefault)\s*\(\s*/gu, literal: true},
    {kind: 'env', pattern: /\bos\s*\.\s*environ\s*\[\s*/gu, literal: true},
    {kind: 'environ', pattern: /\bos\s*\.\s*environ\s*(?:\.\s*(?:items|keys|values|copy)\s*\(|\))|\bdict\s*\(\s*os\s*\.\s*environ\b/gu},
    {kind: 'stdin', pattern: /\bsys\s*\.\s*stdin\b|(?<![.\w])input\s*\(|\bfileinput\s*\.\s*input\s*\(/gu},
    {kind: 'stdout', pattern: /(?<![.\w])print\s*\(|\bsys\s*\.\s*stdout\b|\bclick\s*\.\s*echo\s*\(/gu},
    {kind: 'stderr', pattern: /\bsys\s*\.\s*stderr\b|\blogging\s*\.\s*(?:info|warning|error|debug|exception|critical)\s*\(/gu},
    {kind: 'exit', pattern: /\bsys\s*\.\s*exit\s*\(|\bSystemExit\b|\bos\s*\.\s*_exit\s*\(|(?<![.\w])exit\s*\(/gu},
    {kind: 'file', pattern: /(?<![.\w])open\s*\(\s*|\b(?:io|codecs)\s*\.\s*open\s*\(\s*/gu, literal: true, mode: 'python-open'},
    {kind: 'file', pattern: /\b(?:Path|pathlib\s*\.\s*Path)\s*\(\s*/gu, literal: true, mode: 'python-path'},
    {kind: 'clock-wall', pattern: /\btime\s*\.\s*(?:time|time_ns|ctime|localtime|gmtime|strftime)\s*\(|\b(?:datetime\s*\.\s*)?datetime\s*\.\s*(?:now|utcnow|today)\s*\(|\bdate\s*\.\s*today\s*\(/gu},
    {kind: 'clock-monotonic', pattern: /\btime\s*\.\s*(?:monotonic|monotonic_ns|perf_counter|perf_counter_ns)\s*\(/gu},
    {kind: 'random-pseudo', pattern: /\brandom\s*\.\s*(?:random|randint|randrange|choice|choices|shuffle|sample|uniform|getrandbits|gauss|Random)\s*\(/gu},
    {kind: 'random-secure', pattern: /\bos\s*\.\s*urandom\s*\(|\bsecrets\s*\.\s*\w+\s*\(|\buuid\s*\.\s*uuid[14]\s*\(|\bSystemRandom\s*\(/gu},
  ],
  ecmascript: [
    {kind: 'argv', pattern: /\bprocess\s*\.\s*argv\b|\bparseArgs\s*\(/gu},
    {kind: 'env', pattern: /\bprocess\s*\.\s*env\s*\.\s*(?=[A-Za-z_])/gu, identifier: true},
    {kind: 'env', pattern: /\bprocess\s*\.\s*env\s*\[\s*/gu, literal: true},
    {kind: 'environ', pattern: /\bprocess\s*\.\s*env\b(?!\s*[.\[])/gu},
    {kind: 'stdin', pattern: /\bprocess\s*\.\s*stdin\b|\breadFileSync\s*\(\s*0\b/gu},
    {kind: 'stdout', pattern: /\bconsole\s*\.\s*(?:log|info|table|dir)\s*\(|\bprocess\s*\.\s*stdout\b/gu},
    {kind: 'stderr', pattern: /\bconsole\s*\.\s*(?:error|warn|trace)\s*\(|\bprocess\s*\.\s*stderr\b/gu},
    {kind: 'exit', pattern: /\bprocess\s*\.\s*(?:exit\s*\(|exitCode\b)/gu},
    {kind: 'file-read', pattern: /\b(?:readFileSync|readFile|createReadStream|existsSync|statSync|readdirSync)\s*\(\s*/gu, literal: true},
    {kind: 'file', pattern: /\b(?:openSync|fs\s*\.\s*open|fsPromises\s*\.\s*open)\s*\(\s*/gu, literal: true, mode: 'mode-string'},
    {kind: 'file-write', pattern: /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync)\s*\(\s*/gu, literal: true},
    {kind: 'clock-wall', pattern: /\bDate\s*\.\s*now\s*\(|\bnew\s+Date\s*\(\s*\)|(?<![.\w])Date\s*\(\s*\)/gu},
    {kind: 'clock-monotonic', pattern: /\bperformance\s*\.\s*now\s*\(|\bprocess\s*\.\s*hrtime\b/gu},
    {kind: 'random-pseudo', pattern: /\bMath\s*\.\s*random\s*\(/gu},
    {kind: 'random-secure', pattern: /\b(?:randomBytes|randomUUID|randomInt|getRandomValues|randomFillSync|randomFill)\s*\(/gu},
    // Key material drawn inside OpenSSL: a cut only where the runtime guest reaches OpenSSL's generator.
    {kind: 'random-secure', pattern: /\b(?:generateKeyPairSync|generateKeyPair|generateKeySync|generateKey|generatePrimeSync|generatePrime|createDiffieHellman|getDiffieHellman|createECDH|diffieHellman)\s*\(/gu},
  ],
  // Go rules name packages by import path: «path» is the file's own name for
  // that import (its alias, its default name, or nothing for a dot import),
  // and matches nothing when the file does not import it. See goRules.
  go: [
    {kind: 'argv', pattern: String.raw`«os»Args\b|«flag»(?:Parse|Args|Arg|String|Int|Bool|Duration|Var)\s*\(|\bcobra\s*\.\s*Command\b`},
    {kind: 'env', pattern: String.raw`«os»(?:Getenv|LookupEnv)\s*\(\s*`, literal: true},
    {kind: 'environ', pattern: String.raw`«os»Environ\s*\(|«os»ExpandEnv\s*\(`},
    {kind: 'stdin', pattern: String.raw`«os»Stdin\b|«fmt»Scan(?:f|ln)?\s*\(`},
    {kind: 'stdout', pattern: String.raw`«fmt»Print(?:f|ln)?\s*\(|«os»Stdout\b`},
    {kind: 'stderr', pattern: String.raw`«os»Stderr\b|«log»(?:Print|Printf|Println|Fatal|Fatalf|Fatalln|Panic)\w*\s*\(`},
    {kind: 'exit', pattern: String.raw`«os»Exit\s*\(|«log»Fatal\w*\s*\(|(?<![.\w])panic\s*\(`},
    {kind: 'file-read', pattern: String.raw`(?:«os»(?:ReadFile|Open|Stat|ReadDir)|«io/ioutil»ReadFile)\s*\(\s*`, literal: true},
    {kind: 'file-write', pattern: String.raw`(?:«os»(?:WriteFile|Create|Mkdir|MkdirAll|Remove|RemoveAll|Rename)|«io/ioutil»WriteFile)\s*\(\s*`, literal: true},
    {kind: 'file', pattern: String.raw`«os»OpenFile\s*\(\s*`, literal: true, mode: 'go-openfile'},
    {kind: 'clock-wall', pattern: String.raw`«time»(?:Now|Since|Until)\s*\(`},
    {kind: 'random-secure', pattern: String.raw`«crypto/rand»(?:Read|Reader|Prime|Text|Int)\w*\b`},
    {kind: 'random-pseudo', pattern: String.raw`(?:«math/rand»|«math/rand/v2»)(?:Read|Int|Intn|Int63|Int31|Float64|Float32|Perm|Shuffle|Uint32|Uint64|N|IntN|New)\w*\b`},
    {kind: 'random-secure', pattern: /\buuid\s*\.\s*(?:New|NewString|NewRandom)\s*\(/gu},
    // Key generation; Go 1.24+ ML-KEM, GCM random nonces and internal key generation never read crypto/rand.Reader.
    {kind: 'random-secure', pattern: String.raw`(?:«crypto/mlkem»GenerateKey(?:768|1024)|«crypto/ed25519»GenerateKey|«crypto/ecdsa»GenerateKey|«crypto/rsa»Generate(?:Multi(?:Prime)?)?Key|«crypto/ecdh»(?:P256|P384|P521|X25519)\s*\(\s*\)\s*\.\s*GenerateKey|«crypto/cipher»NewGCMWithRandomNonce)\b`},
    // The runtime's own randomness: map hash seeds and iteration order, select among ready cases, maphash and sync.Map seeds.
    {kind: 'random-runtime', pattern: /(?<![.\w])map\s*\[/gu, operation: 'map'},
    {kind: 'random-runtime', pattern: /(?<![.\w])select\s*\{/gu, operation: 'select'},
    {kind: 'random-runtime', pattern: String.raw`«hash/maphash»(?:MakeSeed|Hash|Seed|String|Bytes|Comparable|WriteComparable)\b`},
    {kind: 'random-runtime', pattern: String.raw`«sync»Map\b`},
  ],
  rust: [
    {kind: 'argv', pattern: /\b(?:std\s*::\s*)?env\s*::\s*args(?:_os)?\s*\(|\bclap\s*::|\b(?:Parser|Args)\s*::\s*parse\s*\(|\bderive\s*\([^)]*\bParser\b/gu},
    {kind: 'env', pattern: /\b(?:std\s*::\s*)?env\s*::\s*var(?:_os)?\s*\(\s*/gu, literal: true},
    {kind: 'env', pattern: /\b(?:option_)?env!\s*\(\s*/gu, literal: true, compileTime: true},
    {kind: 'environ', pattern: /\b(?:std\s*::\s*)?env\s*::\s*vars(?:_os)?\s*\(/gu},
    {kind: 'stdin', pattern: /\b(?:std\s*::\s*)?io\s*::\s*stdin\s*\(|(?<![.\w])stdin\s*\(\s*\)/gu},
    {kind: 'stdout', pattern: /\bprintln!\s*\(|\bprint!\s*\(|\b(?:std\s*::\s*)?io\s*::\s*stdout\s*\(/gu},
    {kind: 'stderr', pattern: /\beprintln!\s*\(|\beprint!\s*\(|\b(?:std\s*::\s*)?io\s*::\s*stderr\s*\(/gu},
    {kind: 'exit', pattern: /\b(?:std\s*::\s*)?process\s*::\s*exit\s*\(|\bpanic!\s*\(|\bExitCode\b/gu},
    {kind: 'file-read', pattern: /\b(?:fs\s*::\s*(?:read_to_string|read|metadata|read_dir)|File\s*::\s*open)\s*\(\s*/gu, literal: true},
    {kind: 'file-write', pattern: /\b(?:fs\s*::\s*(?:write|create_dir|create_dir_all|remove_file|remove_dir_all|rename|copy)|File\s*::\s*create)\s*\(\s*/gu, literal: true},
    {kind: 'clock-wall', pattern: /\bSystemTime\s*::\s*now\s*\(|\b(?:Utc|Local)\s*::\s*now\s*\(/gu},
    {kind: 'clock-monotonic', pattern: /\bInstant\s*::\s*now\s*\(/gu},
    {kind: 'random-pseudo', pattern: /\b(?:thread_rng|rand\s*::\s*random|rand\s*::\s*rng|SmallRng|StdRng)\b/gu},
    {kind: 'random-secure', pattern: /\bOsRng\b|\bgetrandom\s*::|\bUuid\s*::\s*new_v4\s*\(/gu},
  ],
  jvm: [
    {kind: 'argv', pattern: /\bmain\s*\(\s*(?:final\s+)?String\s*(?:\[\s*\]|\.\.\.)\s*\w+|\bfun\s+main\s*\(\s*\w+\s*:\s*Array\s*<\s*String\s*>/gu},
    {kind: 'env', pattern: /\bSystem\s*\.\s*getenv\s*\(\s*/gu, literal: true},
    {kind: 'environ', pattern: /\bSystem\s*\.\s*getenv\s*\(\s*\)/gu},
    {kind: 'stdin', pattern: /\bSystem\s*\.\s*in\b|\bSystem\s*\.\s*console\s*\(|(?<![.\w])readLine\s*\(/gu},
    {kind: 'stdout', pattern: /\bSystem\s*\.\s*out\b|(?<![.\w])println\s*\(|(?<![.\w])print\s*\(/gu},
    {kind: 'stderr', pattern: /\bSystem\s*\.\s*err\b|\.\s*printStackTrace\s*\(/gu},
    {kind: 'exit', pattern: /\bSystem\s*\.\s*exit\s*\(|\bexitProcess\s*\(|\bRuntime\s*\.\s*getRuntime\s*\(\s*\)\s*\.\s*(?:exit|halt)\s*\(/gu},
    {kind: 'file-read', pattern: /\bFiles\s*\.\s*(?:readString|readAllBytes|readAllLines|lines|newBufferedReader|exists|size)\s*\(\s*(?:Path\s*\.\s*of|Paths\s*\.\s*get)\s*\(\s*|\bnew\s+(?:FileReader|FileInputStream)\s*\(\s*/gu, literal: true},
    {kind: 'file-write', pattern: /\bFiles\s*\.\s*(?:writeString|write|newBufferedWriter|createFile|createDirectories|delete|deleteIfExists)\s*\(\s*(?:Path\s*\.\s*of|Paths\s*\.\s*get)\s*\(\s*|\bnew\s+(?:FileWriter|FileOutputStream|PrintWriter)\s*\(\s*/gu, literal: true},
    {kind: 'clock-wall', pattern: /\bSystem\s*\.\s*currentTimeMillis\s*\(|\b(?:Instant|LocalDateTime|LocalDate|LocalTime|ZonedDateTime|OffsetDateTime)\s*\.\s*now\s*\(|\bnew\s+Date\s*\(\s*\)/gu},
    {kind: 'clock-monotonic', pattern: /\bSystem\s*\.\s*nanoTime\s*\(/gu},
    {kind: 'random-pseudo', pattern: /\bnew\s+(?:java\s*\.\s*util\s*\.\s*)?Random\s*\(|\bMath\s*\.\s*random\s*\(|\bThreadLocalRandom\b/gu},
    {kind: 'random-secure', pattern: /\bnew\s+(?:java\s*\.\s*security\s*\.\s*)?SecureRandom\s*\(|\bSecureRandom\s*\.\s*get\w*\s*\(|\bUUID\s*\.\s*randomUUID\s*\(/gu},
  ],
  ruby: [
    {kind: 'argv', pattern: /\bARGV\b|\bOptionParser\b/gu},
    {kind: 'env', pattern: /\bENV\s*(?:\.\s*fetch\s*\(\s*|\[\s*)/gu, literal: true},
    {kind: 'environ', pattern: /\bENV\s*\.\s*(?:to_h|each|keys|values|map|select|to_a)\b/gu},
    {kind: 'stdin', pattern: /\b(?:STDIN|ARGF)\b|\$stdin\b|(?<![.\w])gets\b/gu},
    {kind: 'stdout', pattern: /(?<![.\w])(?:puts|print|printf)\b|\$stdout\b|\bSTDOUT\b/gu},
    {kind: 'stderr', pattern: /(?<![.\w])warn\b|\bSTDERR\b|\$stderr\b/gu},
    {kind: 'exit', pattern: /(?<![.\w])(?:exit!|exit\b|abort\b)/gu},
    {kind: 'file-read', pattern: /\b(?:File\s*\.\s*(?:read|readlines|foreach|exist\?|exists\?)|IO\s*\.\s*read)\s*\(?\s*/gu, literal: true},
    {kind: 'file-write', pattern: /\b(?:File\s*\.\s*(?:write|delete|rename)|FileUtils\s*\.\s*(?:mkdir_p|rm_rf|rm|mv|cp|touch))\s*\(?\s*/gu, literal: true},
    {kind: 'file', pattern: /\bFile\s*\.\s*open\s*\(?\s*/gu, literal: true, mode: 'mode-string'},
    {kind: 'clock-wall', pattern: /\bTime\s*\.\s*now\b|\bDate\s*\.\s*today\b|\bDateTime\s*\.\s*now\b/gu},
    {kind: 'clock-monotonic', pattern: /\bProcess\s*\.\s*clock_gettime\s*\(\s*Process\s*::\s*CLOCK_MONOTONIC/gu},
    {kind: 'random-pseudo', pattern: /(?<![.\w])rand\b|\bRandom\s*\.\s*(?:new|rand)\b|\.\s*(?:shuffle|sample)\b/gu},
    {kind: 'random-secure', pattern: /\bSecureRandom\b|\bRandom\s*\.\s*urandom\b/gu},
  ],
  php: [
    {kind: 'argv', pattern: /\$argv\b|\$argc\b|\bgetopt\s*\(/gu},
    {kind: 'env', pattern: /\bgetenv\s*\(\s*|\$_(?:ENV|SERVER)\s*\[\s*/gu, literal: true},
    {kind: 'environ', pattern: /\bgetenv\s*\(\s*\)|\$_ENV\b(?!\s*\[)/gu},
    {kind: 'stdin', pattern: /\bSTDIN\b|(?<![.\w$])readline\s*\(/gu},
    {kind: 'stdout', pattern: /(?<![.\w$])(?:echo|print|printf|var_dump|print_r)\b|\bSTDOUT\b/gu},
    {kind: 'stderr', pattern: /\bSTDERR\b|\berror_log\s*\(/gu},
    {kind: 'exit', pattern: /(?<![.\w$])(?:exit|die)\b/gu},
    {kind: 'file-read', pattern: /\b(?:file_get_contents|file|file_exists|is_file|filesize|parse_ini_file)\s*\(\s*(?:__DIR__\s*\.\s*)?/gu, literal: true},
    {kind: 'file-write', pattern: /\b(?:file_put_contents|unlink|mkdir|rename|touch|copy)\s*\(\s*(?:__DIR__\s*\.\s*)?/gu, literal: true},
    {kind: 'file', pattern: /\bfopen\s*\(\s*(?:__DIR__\s*\.\s*)?/gu, literal: true, mode: 'mode-string'},
    {kind: 'clock-wall', pattern: /(?<![.\w$>])(?:time|microtime|date|mktime|strtotime|gmdate)\s*\(|\bnew\s+\\?DateTime(?:Immutable)?\s*\(/gu},
    {kind: 'clock-monotonic', pattern: /(?<![.\w$>])hrtime\s*\(/gu},
    {kind: 'random-pseudo', pattern: /(?<![.\w$>])(?:rand|mt_rand|array_rand|shuffle|str_shuffle|uniqid|lcg_value)\s*\(/gu},
    {kind: 'random-secure', pattern: /(?<![.\w$>])(?:random_bytes|random_int|openssl_random_pseudo_bytes)\s*\(/gu},
  ],
  dotnet: [
    {kind: 'argv', pattern: /\bMain\s*\(\s*string\s*\[\s*\]\s*\w+|\bEnvironment\s*\.\s*GetCommandLineArgs\s*\(|(?<![.\w])args\s*(?:\[|\.\s*Length\b)/gu},
    {kind: 'env', pattern: /\bEnvironment\s*\.\s*GetEnvironmentVariable\s*\(\s*/gu, literal: true},
    {kind: 'environ', pattern: /\bEnvironment\s*\.\s*GetEnvironmentVariables\s*\(/gu},
    {kind: 'stdin', pattern: /\bConsole\s*\.\s*(?:In\b|Read(?:Line|ToEnd)?\s*\(|OpenStandardInput\s*\()/gu},
    {kind: 'stdout', pattern: /\bConsole\s*\.\s*(?:Write(?:Line)?\s*\(|Out\b|OpenStandardOutput\s*\()/gu},
    {kind: 'stderr', pattern: /\bConsole\s*\.\s*(?:Error\b|OpenStandardError\s*\()/gu},
    {kind: 'exit', pattern: /\bEnvironment\s*\.\s*(?:Exit\s*\(|ExitCode\b)/gu},
    {kind: 'file-read', pattern: /\bFile\s*\.\s*(?:ReadAllText|ReadAllLines|ReadAllBytes|ReadLines|OpenRead|OpenText|Exists)\s*\(\s*|\bnew\s+StreamReader\s*\(\s*/gu, literal: true},
    {kind: 'file-write', pattern: /\bFile\s*\.\s*(?:WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText|Create|CreateText|OpenWrite|Delete|Move|Copy)\s*\(\s*|\bnew\s+StreamWriter\s*\(\s*|\bDirectory\s*\.\s*(?:CreateDirectory|Delete)\s*\(\s*/gu, literal: true},
    {kind: 'clock-wall', pattern: /\bDateTime(?:Offset)?\s*\.\s*(?:Now|UtcNow|Today)\b/gu},
    {kind: 'clock-monotonic', pattern: /\bStopwatch\b|\bEnvironment\s*\.\s*TickCount(?:64)?\b/gu},
    {kind: 'random-pseudo', pattern: /\bnew\s+Random\s*\(|\bRandom\s*\.\s*Shared\b/gu},
    {kind: 'random-secure', pattern: /\bRandomNumberGenerator\b|\bGuid\s*\.\s*NewGuid\s*\(/gu},
  ],
};
const OPERATIONS = {argv: 'read', env: 'read', stdin: 'read', stdout: 'write', stderr: 'write', exit: 'exit'};
const DEVICES = {'/dev/stdin': ['process', 'stdin'], '/dev/stdout': ['process', 'stdout'], '/dev/stderr': ['process', 'stderr'], '/dev/urandom': ['random', 'secure'], '/dev/random': ['random', 'secure']};

function scanFile(language, file, bytes, found, gaps) {
  const text = bytes.toString('utf8');
  const {masked, literals} = mask(language, text);
  const byStart = new Map(literals.map(item => [item.start, item]));
  const lineStarts = [0];
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) lineStarts.push(at + 1);
  const lineOf = offset => { let low = 0, high = lineStarts.length - 1; while (low < high) { const mid = (low + high + 1) >> 1; if (lineStarts[mid] <= offset) low = mid; else high = mid - 1; } return low + 1; };
  const anchor = offset => anchorAt(file, bytes, lineOf(offset));
  for (const rule of language === 'go' ? goRules(goImports(masked, byStart)) : RULES[language]) {
    for (const match of masked.matchAll(rule.pattern)) {
      const at = match.index, after = at + match[0].length, operation = rule.operation ?? apiName(match[0]);
      if (rule.identifier) {
        const name = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(masked.slice(after))?.[0];
        if (name) add(found, {kind: 'process', channel: 'env', name}, anchor(at), ['read'], ['supply']);
        continue;
      }
      if (rule.literal) {
        if (/^\s*\)/u.test(masked.slice(after)) || /^\s*\d/u.test(masked.slice(after))) continue;
        const literal = byStart.get(after);
        const value = literal && !literal.dynamic && plainArgumentEnds(masked, literal.end) ? literal.value : null;
        if (rule.kind === 'env') {
          if (value !== null && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(value)) {
            if (rule.compileTime) gaps.push({code: 'compile-time-env', detail: `${value} is read when the program is compiled, not when it runs; a world cannot supply it.`, anchors: [anchor(at)]});
            else add(found, {kind: 'process', channel: 'env', name: value}, anchor(at), ['read'], ['supply']);
          } else gaps.push({code: 'dynamic-env-read', detail: 'An environment variable is read through a computed name.', anchors: [anchor(at)]});
          continue;
        }
        if (value === null || !validFilePath(value)) {
          if (rule.mode !== 'python-path') gaps.push({code: 'dynamic-file-path', detail: 'A file is opened through a computed path; writes are still observed at run time.', anchors: [anchor(at)]});
          continue;
        }
        const relativeToFile = /__DIR__/u.test(match[0]);
        const target = normaliseFilePath(relativeToFile ? path.posix.join(path.posix.dirname(file), value.replace(/^\//u, '')) : value);
        const device = DEVICES[target];
        if (device?.[0] === 'process') { add(found, {kind: 'process', channel: device[1], name: null}, anchor(at), [OPERATIONS[device[1]]], [OPERATIONS[device[1]] === 'read' ? 'supply' : 'observe']); continue; }
        if (device?.[0] === 'random') { add(found, {kind: 'random', source: 'secure'}, anchor(at), [target], ['seed']); continue; }
        const access = fileAccess(rule, masked, literal.end, text);
        const operations = access === 'read' ? ['read'] : access === 'write' ? ['write'] : ['read', 'write'];
        const capabilities = access === 'read' ? ['supply'] : access === 'write' ? ['observe'] : ['observe', 'supply'];
        add(found, {kind: 'filesystem', path: target, access}, anchor(at), operations, capabilities);
        continue;
      }
      if (rule.kind === 'environ') { gaps.push({code: 'environment-enumerated', detail: 'The whole environment is read; only named variables can be cut.', anchors: [anchor(at)]}); continue; }
      if (rule.kind in OPERATIONS) { add(found, {kind: 'process', channel: rule.kind, name: null}, anchor(at), [OPERATIONS[rule.kind]], [OPERATIONS[rule.kind] === 'read' ? 'supply' : 'observe']); continue; }
      const [family, source] = rule.kind.split('-');
      if (family === 'clock') add(found, {kind: 'clock', source}, anchor(at), [operation], ['time']);
      if (family === 'random') add(found, {kind: 'random', source}, anchor(at), [operation], ['seed']);
    }
  }
}
/**
 * The names a Go file gives its imports: import path -> {names, dot}. An
 * aliased import is known only by its alias, a dot import by its bare members
 * and a blank import by nothing; otherwise by the last path element (without a
 * major-version suffix such as /v2).
 */
function goImports(masked, byStart) {
  const imports = new Map();
  const spec = (name, literal) => {
    if (!literal || literal.dynamic) return;
    const entry = imports.get(literal.value) ?? {names: new Set(), dot: false};
    if (name === '.') entry.dot = true;
    else if (name !== '_') entry.names.add(name ?? literal.value.replace(/\/v[0-9]+$/u, '').split('/').pop().replace(/\.v[0-9]+$/u, ''));
    imports.set(literal.value, entry);
  };
  const specs = (from, body) => { for (const match of body.matchAll(/(?:^|[\n;(])\s*(?:([A-Za-z_]\w*|\.)\s+)?(?=["`])/gu)) spec(match[1], byStart.get(from + match.index + match[0].length)); };
  for (const match of masked.matchAll(/\bimport\s*(\(([^)]*)\)|(?:[A-Za-z_]\w*|\.)?\s*(?=["`]))/gu)) {
    if (match[2] !== undefined) specs(match.index + match[0].indexOf('(') + 1, match[2]);
    else spec(match[1].trim() || undefined, byStart.get(match.index + match[0].length));
  }
  return imports;
}
/** The Go rules compiled for one file's import names. */
function goRules(imports) {
  const qualifier = importPath => {
    const entry = imports.get(importPath);
    const names = entry ? [...entry.names].map(name => String.raw`(?<![.\w])${name}\s*\.\s*`) : [];
    if (entry?.dot) names.push(String.raw`(?<![.\w])`);
    return names.length ? `(?:${names.join('|')})` : '(?!)';
  };
  return RULES.go.map(rule => typeof rule.pattern === 'string' ? {...rule, pattern: new RegExp(rule.pattern.replace(/«([^»]+)»/gu, (_, importPath) => qualifier(importPath)), 'gu')} : rule);
}

function containerBoundaries(file, bytes, found, gaps, source, files) {
  const lines = bytes.toString('utf8').split('\n');
  const entry = lines.findIndex(line => /^\s*(?:ENTRYPOINT|CMD)\b/iu.test(line));
  const line = entry < 0 ? 1 : entry + 1;
  for (const channel of ['stdout', 'stderr', 'exit']) add(found, {kind: 'process', channel, name: null}, anchorAt(file, bytes, line), [OPERATIONS[channel]], ['observe']);
  if (entry < 0) gaps.push({code: 'container-entry-undeclared', detail: 'The Dockerfile declares no ENTRYPOINT or CMD; its base image decides what runs.', anchors: []});
  const cSource = literalContainerCEntry(file, bytes, files);
  if (cSource) {
    const code = source.read(cSource);
    if (code.length <= 1024 * 1024) {
      const text = code.toString('utf8');
      const masked = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gu, match => match.replace(/[^\n]/gu, ' '));
      for (const call of masked.matchAll(/\bgetrandom\s*\(/gu)) {
        const line = text.slice(0, call.index).split('\n').length;
        add(found, {kind: 'random', source: 'secure'}, anchorAt(cSource, code, line), ['getrandom'], ['seed']);
      }
    } else gaps.push({code: 'container-c-source-too-large', detail: 'The linked C translation unit exceeds the bounded source scan.', anchors: [anchorAt(cSource, code, 1)]});
  }
}

/** A deliberately narrow, literal Dockerfile lineage: one committed C file is
 * copied into a stage, compiled by cc/gcc/clang, copied into the final stage,
 * and named by its exec-form CMD. Unsupported build syntax remains opaque. */
function literalContainerCEntry(dockerfile, bytes, files) {
  const stages = new Map();
  let stage = null, finalCommand = null;
  const directory = path.posix.dirname(dockerfile);
  // The repository materializer builds with the repository root as context;
  // a nested Dockerfile's relative COPY paths cannot be inferred here.
  if (directory !== '.') return null;
  const resolved = (workdir, value) => path.posix.normalize(value.startsWith('/') ? value : path.posix.join(workdir, value));
  const records = bytes.toString('utf8').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  for (const record of records) {
    const instruction = /^([A-Za-z]+)\s+(.+)$/u.exec(record);
    if (!instruction || /[\\$]/u.test(record)) return null;
    const op = instruction[1].toUpperCase(), value = instruction[2];
    if (op === 'FROM') {
      const parsed = /^\S+(?:\s+AS\s+([A-Za-z][A-Za-z0-9_.-]*))?$/iu.exec(value);
      if (!parsed) return null;
      stage = {workdir: '/', files: new Map()};
      stages.set(parsed[1] ?? String(stages.size), stage);
      finalCommand = null;
    } else if (!stage) return null;
    else if (op === 'WORKDIR') {
      if (!/^\/?[A-Za-z0-9_./-]+$/u.test(value)) return null;
      stage.workdir = resolved(stage.workdir, value);
    } else if (op === 'COPY') {
      const copied = /^(?:--from=([A-Za-z][A-Za-z0-9_.-]*)\s+)?([^\s]+)\s+([^\s]+)$/u.exec(value);
      if (!copied || /[*?[\]{}]/u.test(copied[2] + copied[3])) return null;
      const from = copied[1] ? stages.get(copied[1]) : null;
      if (copied[1] && !from) return null;
      const sourcePath = from ? resolved(from.workdir, copied[2]) : path.posix.normalize(path.posix.join(directory, copied[2]));
      if (!from && (sourcePath.startsWith('../') || path.posix.isAbsolute(copied[2]) || !files.has(sourcePath))) return null;
      const carried = from ? from.files.get(sourcePath) : sourcePath;
      if (!carried) return null;
      const target = copied[3] === '.' || copied[3] === './' || copied[3].endsWith('/')
        ? path.posix.join(resolved(stage.workdir, copied[3]), path.posix.basename(copied[2])) : resolved(stage.workdir, copied[3]);
      stage.files.set(target, carried);
    } else if (op === 'RUN') {
      const tokens = value.split(/\s+/u);
      if (!['cc', 'gcc', 'clang'].includes(tokens[0]) || tokens.some(token => !/^[A-Za-z0-9_./=+-]+$/u.test(token))) return null;
      const outputAt = tokens.indexOf('-o');
      if (outputAt < 1 || outputAt !== tokens.lastIndexOf('-o') || !tokens[outputAt + 1]) return null;
      const operands = tokens.slice(1).filter((token, index) => index !== outputAt - 1 && index !== outputAt && !token.startsWith('-'));
      const flags = tokens.slice(1).filter(token => token.startsWith('-') && token !== '-o');
      if (operands.length !== 1 || !operands[0].endsWith('.c') || flags.some(flag => !/^-std=(?:c|gnu)(?:89|90|99|11|17|23)$|^-O[0-3sgz]$|^-W(?:all|extra|error)$|^-g$|^-pipe$|^-static$/u.test(flag))) return null;
      const linked = stage.files.get(resolved(stage.workdir, operands[0]));
      if (!linked || !linked.endsWith('.c')) return null;
      stage.files.set(resolved(stage.workdir, tokens[outputAt + 1]), linked);
    } else if (op === 'CMD') {
      let command;
      try { command = JSON.parse(value); } catch { return null; }
      if (!Array.isArray(command) || !command.length || command.some(item => typeof item !== 'string')) return null;
      finalCommand = command;
    } else if (op === 'ENTRYPOINT') return null;
    else if (!['EXPOSE', 'LABEL', 'USER'].includes(op)) return null;
  }
  const executable = finalCommand?.[0];
  return executable?.startsWith('/') ? stage?.files.get(executable) ?? null : null;
}

function add(found, coordinate, anchor, operations, capabilities) {
  const key = JSON.stringify(coordinate);
  const item = found.get(key) ?? {coordinate, anchors: new Map(), operations: new Set(), capabilities: new Set()};
  item.anchors.set(JSON.stringify(anchor), anchor);
  for (const operation of operations) item.operations.add(operation);
  for (const capability of capabilities) item.capabilities.add(capability);
  found.set(key, item);
}
/** The anchors an inventory keeps for one candidate: the first lines that prove it. */
function firstAnchors(anchors) {
  return [...anchors].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : left.startLine - right.startLine).slice(0, BOUNDARY_INVENTORY_LIMITS.anchors);
}
function anchorAt(file, bytes, line) { return {path: file, startLine: line, endLine: line, sourceDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`}; }
function apiName(text) { return text.replace(/[\s(\[]+$/u, '').replace(/\s+/gu, '').replace(/^new/u, 'new ').slice(0, 120) || 'call'; }
function plainArgumentEnds(masked, end) { return /^\s*[,)\]]/u.test(masked.slice(end)); }
function validFilePath(value) { return value.length > 0 && value.length <= 1024 && !value.includes('\0') && !/^[a-z][a-z0-9+.-]*:\/\//iu.test(value) && !value.startsWith('~') && normaliseFilePath(value) !== null; }
function normaliseFilePath(value) {
  const absolute = value.startsWith('/');
  const parts = value.split('/').filter(part => part && part !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return (absolute ? '/' : '') + parts.join('/');
}
function fileAccess(rule, masked, end, text) {
  if (rule.kind === 'file-read') return 'read';
  if (rule.kind === 'file-write') return 'write';
  const rest = masked.slice(end, end + 200), original = text.slice(end, end + 200);
  if (rule.mode === 'python-path') return /^\s*\)\s*\.\s*(?:write_text|write_bytes|mkdir|touch|unlink|rename|open\s*\(\s*["'][wax])/u.test(original) ? 'write' : 'read';
  if (rule.mode === 'go-openfile') return /O_RDWR/u.test(rest) ? 'read-write' : /O_(?:WRONLY|CREATE|APPEND|TRUNC)/u.test(rest) ? 'write' : 'read';
  const mode = /^\s*,\s*(?:mode\s*=\s*)?(["'])([^"'\n]*)\1/u.exec(original)?.[2] ?? null;
  if (mode === null) return 'read';
  if (mode.includes('+')) return 'read-write';
  return /[wax]/u.test(mode) ? 'write' : 'read';
}
function entryLine(language, text) {
  const patterns = {python: /if\s+__name__\s*==\s*['"]__main__['"]/u, go: /\bfunc\s+main\s*\(/u, rust: /\bfn\s+main\s*\(/u, jvm: /\b(?:static\s+void\s+main|fun\s+main)\s*\(/u, dotnet: /\b(?:static\s+\w+\s+Main\s*\()/u};
  const pattern = patterns[language];
  if (!pattern) return 1;
  const at = text.search(pattern);
  return at < 0 ? 1 : text.slice(0, at).split('\n').length;
}
function nearest(file, files, names) {
  for (let directory = path.posix.dirname(file); ; directory = path.posix.dirname(directory)) {
    if (names.some(name => files.has(directory === '.' ? name : `${directory}/${name}`))) return directory;
    if (directory === '.' || directory === '/') return '.';
  }
}
function nearestMatching(file, files, pattern) {
  for (let directory = path.posix.dirname(file); ; directory = path.posix.dirname(directory)) {
    if ([...files].some(item => path.posix.dirname(item) === directory && pattern.test(item))) return directory;
    if (directory === '.' || directory === '/') return path.posix.dirname(file);
  }
}
function dedupeGaps(gaps) {
  const seen = new Map();
  for (const item of gaps) {
    const key = `${item.code}\0${item.detail}`;
    const prior = seen.get(key);
    if (prior) for (const anchor of item.anchors) prior.anchors.set(JSON.stringify(anchor), anchor);
    else seen.set(key, {code: item.code, detail: item.detail, anchors: new Map(item.anchors.map(anchor => [JSON.stringify(anchor), anchor]))});
  }
  return [...seen.values()].map(item => ({code: item.code, detail: item.detail, anchors: [...item.anchors.values()].slice(0, 32)}));
}
function readBytes(file) { return fs.readFileSync(file); }
function listJson(directory) { return fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort(); }

let adapterIdentity;
/** The process-world adapter identity of this installation, computed once from its own code. */
export function processWorldAdapter() {
  if (!adapterIdentity) {
    const worker = new URL('../', import.meta.resolve('@thewrkr/worlds-worker/process/process-world-runtime'));
    const contracts = new URL('.', import.meta.resolve('@thewrkr/worlds-contracts/process-controls'));
    adapterIdentity = processWorldAdapterIdentity({
      implementationFiles: [new URL(import.meta.url), new URL('../ruby/ruby-module-discovery.mjs', import.meta.url), new URL('process/process-world-runtime.mjs', worker), new URL('repository/repository-process-world.mjs', worker), new URL('repository/repository-script-invocation.mjs', worker),
        new URL('process/process-control-shim.c', worker), new URL('process/process-control-openssl-rand.c', worker), new URL('go/go-process-control.mjs', worker), new URL('instrumentation/go-process-control-overlay.go', worker), new URL('process/process-control-agent.mjs', worker), new URL('dotnet/dotnet-process-guest.mjs', worker), new URL('instrumentation/dotnet-process-guest.cs', worker), new URL('instrumentation/dotnet-module-rewriter.cs', worker), new URL('instrumentation/dotnet-module-controls.cs', worker), new URL('instrumentation/WorldsAgent.java', worker), new URL('instrumentation/WorldsStartupHook.cs', worker), new URL('instrumentation/process-control-node-crypto.cjs', worker), new URL('process-controls.mjs', contracts), new URL('process-world.mjs', contracts)].map(url => fileURLToPath(url)),
      conformanceDirectory: fileURLToPath(new URL('../conformance/process-controls/', contracts)),
    });
  }
  return adapterIdentity;
}

/** Discovery bound to one pinned checkout, as the worker and the daemon call it. */
export function discoverRepositoryProcessBoundaries({source, entryPath}) {
  if (!source || typeof source.repository !== 'string' || !/^[a-f0-9]{40,64}$/u.test(source.revision ?? '')) throw new Error('Process discovery requires a pinned source checkout');
  return discoverProcessBoundaries({repository: source.repositoryId ?? 'repository', revision: source.revision, entryPath, source: gitProcessSource(source.repository, source.revision), adapter: processWorldAdapter()});
}

/** The /v1/assurance/boundaries/discover answer: inventory, installable mechanisms and the world-author schema. */
export function processWorldDiscovery(source, {entryPath}) {
  const {inventory, mechanisms, language} = discoverRepositoryProcessBoundaries({source, entryPath});
  return Object.freeze({kind: 'WorldsProcessWorldDiscovery', version: 1, language, inventory, mechanisms, planSchema: processWorldPlanJsonSchema(inventory, mechanisms)});
}
