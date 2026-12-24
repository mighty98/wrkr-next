import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse as parseToml} from 'smol-toml';
import {analyzeRustEntry, coordinateKey} from './rust-analysis.mjs';
import {matching} from './rust-syntax.mjs';

/**
 * The Rust module adapter's installer (mechanism `cargo-patch`). It runs in
 * the world's build, on the build's copy of the repository, and re-runs the
 * discovery analysis on that copy, so it installs only a cut whose
 * coordinate, operations and anchors the copy proves exactly as discovery
 * did; any other cut is refused with the reason.
 *
 * For each installed cut it patches the copy, never the repository:
 * - the proven function's body starts with a guard that hands the call to
 *   the guest when, and only when, it comes from one of the cut's anchored
 *   call sites (cargo-patch-function, cargo-patch-method);
 * - for a trait, every implementation of the method in the build's crates
 *   (and the trait's default body) gets the guard, and the trait's
 *   declaration of the method becomes `#[track_caller]` so dynamic dispatch
 *   carries the caller's location (cargo-patch-trait-impl). Discovery proves
 *   the implementation set: an implementation a macro or derive may generate
 *   leaves the candidate open;
 * - a synchronous function is `#[track_caller]`; an `async fn` cannot track
 *   its caller, so each anchored call site of an async operation wraps the
 *   future it creates in the guest's mark instead (the `-async-` methods);
 * - the repository types the signature converts get ToJson / FromJson (and
 *   FromFailure for an error type with From<String>) impls next to their
 *   definitions: by serde_json when the type derives serde and its crate
 *   depends on serde_json, otherwise field by field;
 * - every patched crate depends on the vendored guest by path, and Cargo.lock
 *   gains exactly that path package, so the build stays `--locked`.
 * Edits never add or remove a line, so every anchor keeps its line.
 */
export const GUEST_PACKAGE = 'worlds-module-guest';
const GUEST_CRATE = 'worlds_module_guest';
const GUEST_VERSION = '0.1.0';
const q = value => JSON.stringify(value);
const G = `::${GUEST_CRATE}`;

/** Plans the installation of `cuts` into the repository copy read through `files`/`read`. */
export function planRustInstall({files, read, entryPath, cuts, workspaceRoot = '.', guestPath}) {
  const closure = rustClosure(entryPath, files);
  const analysis = analyzeRustEntry({entryPath, closure, files, read, parseToml});
  const edits = new Map();
  const edit = (file, offset, text, order = 0) => { if (!edits.has(file)) edits.set(file, []); edits.get(file).push({offset, text, order}); };
  const installed = [], refused = [];
  const guards = new Map(), callers = new Set(), impls = new Map(), crates = new Map();
  const relative = file => workspaceRoot === '.' ? file : path.posix.relative(workspaceRoot, file);
  for (const cut of cuts) {
    const key = coordinateKey(cut.coordinate);
    const candidate = analysis.candidates.find(item => coordinateKey(item.coordinate) === key);
    const install = analysis.installs.get(key);
    const anchors = list => list.map(item => `${item.path}:${item.startLine}:${item.endLine}`).sort().join(',');
    let reason = null;
    if (cut.coordinate.language !== 'rust' || !candidate) reason = 'the build source does not prove this boundary';
    else if (!install) reason = `the build source proves this boundary only as an open candidate: ${candidate.openFindings.map(finding => finding.code).join(', ')}`;
    else if (anchors(candidate.anchors) !== anchors(cut.anchors)) reason = 'the call sites in the build source differ from the admitted anchors';
    else if (cut.operations.some(operation => !candidate.operations.includes(operation))) reason = 'the cut names an operation the build source does not prove';
    if (reason) { refused.push({candidateId: cut.candidateId, reason}); continue; }
    const site = {candidate: cut.candidateId, file: relative(cut.coordinate.importer), lines: candidate.anchors.map(item => [item.startLine, item.endLine])};
    const modes = {};
    for (const [operation, info] of install.operations) {
      modes[operation] = info.async ? 'async' : 'sync';
      for (const definition of info.definitions) {
        const unit = definition.module.unit, fn = definition.fn;
        const guardKey = `${unit.file}\0${fn.fnToken}`;
        if (!guards.has(guardKey)) guards.set(guardKey, {unit, fn, operation, async: info.async, returns: info.returns, sites: [], trackCaller: !info.async && install.kind !== 'trait'});
        guards.get(guardKey).sites.push(site);
        crates.set(definition.module.crate.pkg.dir, definition.module.crate.pkg);
      }
      if (install.kind === 'trait' && !info.async && info.declaration) {
        const unit = install.target.module.unit;
        callers.add(`${unit.file}\0${info.declaration.start}`);
        edit(unit.file, unit.tokens[info.declaration.start].s, '#[track_caller] ');
      }
      for (const need of info.needs) {
        const typeKey = `${need.target.module.unit.file}\0${need.target.item.start}`;
        const prior = impls.get(typeKey) ?? {target: need.target, to: false, from: false, failure: null, serde: {}};
        prior.to ||= need.to; prior.from ||= need.from; prior.failure ??= need.failure;
        prior.serde = {...prior.serde, ...need.serde};
        impls.set(typeKey, prior);
        crates.set(need.target.module.crate.pkg.dir, need.target.module.crate.pkg);
      }
      if (info.async) for (const item of install.sites.filter(entry => entry.operation === operation)) {
        const unit = analysis.workspace.parse(item.file);
        edit(item.file, unit.tokens[item.start].s, `${G}::sited(&${G}::Mark { candidate: ${q(cut.candidateId)} }, `, 1);
        edit(item.file, unit.tokens[item.end].e, ')', -1);
        const pkg = [...analysis.workspace.packages.values()].find(entry => entry.dir === '.' || item.file.startsWith(`${entry.dir}/`));
        if (pkg) crates.set(pkg.dir, pkg);
      }
    }
    const asyncPart = Object.values(modes).includes('async') ? 'async-' : '';
    const method = {function: `cargo-patch-${asyncPart}function`, method: `cargo-patch-${asyncPart}method`, trait: `cargo-patch-${asyncPart}trait-impl`}[install.kind];
    installed.push({candidateId: cut.candidateId, sites: candidate.anchors.length, method, modes});
  }
  // The entry crate always links the guest, so its audit names every refusal even when no cut was installed.
  const entry = analysis.entryCrate;
  if (entry) {
    const unit = analysis.workspace.parse(entry.root);
    let first = 0;
    while (unit.tokens[first]?.v === '#' && unit.tokens[first + 1]?.v === '!' && unit.tokens[first + 2]?.v === '[') first = matching(unit.tokens, first + 2) + 1;
    edit(entry.root, unit.tokens[first]?.s ?? unit.text.length, `extern crate ${GUEST_CRATE}; `);
    crates.set(entry.pkg.dir, entry.pkg);
  }
  for (const guard of guards.values()) {
    const {unit, fn} = guard;
    if (guard.trackCaller && !callers.has(`${unit.file}\0${fn.start}`)) edit(unit.file, unit.tokens[fn.start].s, '#[track_caller] ');
    edit(unit.file, unit.tokens[fn.body.open].e, guardText(guard));
  }
  for (const need of impls.values()) {
    const unit = need.target.module.unit;
    edit(unit.file, unit.tokens[need.target.item.end].e, conversionImpls(need));
  }
  const patched = new Map();
  for (const [file, list] of edits) {
    let text = read(file).toString('utf8');
    for (const item of [...list].sort((left, right) => right.offset - left.offset || left.order - right.order)) text = text.slice(0, item.offset) + item.text + text.slice(item.offset);
    patched.set(file, text);
  }
  const manifests = new Map();
  for (const pkg of crates.values()) {
    const file = path.posix.join(pkg.dir, 'Cargo.toml');
    manifests.set(file, `${read(file).toString('utf8').replace(/\n*$/u, '\n')}\n[dependencies.${GUEST_PACKAGE}]\npath = ${q(guestPath)}\n`);
  }
  const lockFile = path.posix.join(workspaceRoot, 'Cargo.lock');
  const lock = crates.size && files.includes(lockFile) ? lockWithGuest(read(lockFile).toString('utf8'), [...crates.values()].map(pkg => pkg.name)) : null;
  return {sources: patched, manifests, lock: lock === null ? null : {file: lockFile, text: lock}, install: {installed, refused}};
}

/** The entry crate's source files, as process discovery's closure reads them. */
function rustClosure(entryPath, files) {
  const manifests = files.filter(file => path.posix.basename(file) === 'Cargo.toml').map(file => path.posix.dirname(file)).filter(dir => dir === '.' || entryPath.startsWith(`${dir}/`)).sort((left, right) => right.length - left.length);
  const crate = manifests[0] ?? '.';
  const root = path.posix.join(crate, 'src').replace(/^\.\//u, '');
  return files.filter(file => file.startsWith(`${root}/`) && file.endsWith('.rs'));
}

function guardText({fn, operation, async, returns, sites}) {
  const list = sites.map(site => `${G}::Site { candidate: ${q(site.candidate)}, file: ${q(site.file)}, lines: &[${site.lines.map(([start, end]) => `(${start}, ${end})`).join(', ')}] }`).join(', ');
  const args = fn.params.filter(param => !param.self).map(param => `${G}::ToJson::to_json(&${param.raw ? 'r#' : ''}${param.name})`).join(', ');
  const ok = returns.kind === 'result' ? '::core::result::Result::Ok(__pw_value)' : '__pw_value';
  const failure = returns.kind !== 'result' ? `${G}::fail(__pw_failure)`
    : returns.error === 'anyhow' ? '::core::result::Result::Err(::anyhow::Error::msg(__pw_failure))'
      : `::core::result::Result::Err(${G}::FromFailure::from_failure(__pw_failure))`;
  const enter = async ? `${G}::enter_async(&[${list}], ${q(operation)})` : `${G}::enter(&[${list}], ${q(operation)}, ::core::panic::Location::caller())`;
  const answer = async ? `__pw_call.answer(::std::vec![${args}], ${G}::FromJson::from_json).await` : `__pw_call.sync(::std::vec![${args}], ${G}::FromJson::from_json)`;
  return ` if let ::core::option::Option::Some(__pw_call) = ${enter} { return match ${answer} { ::core::result::Result::Ok(__pw_value) => ${ok}, ::core::result::Result::Err(__pw_failure) => ${failure} }; }`;
}

/** ToJson / FromJson / FromFailure impls for one repository type, on the line its definition ends. */
function conversionImpls({target, to, from, failure, serde}) {
  const item = target.item, name = item.name;
  const field = entry => (entry.raw ? 'r#' : '') + entry.name;
  const out = [];
  if (to) {
    let body;
    if (serde.to) body = `${G}::convert::from_serialized(::serde_json::to_string(self).map_err(|__pw_error| __pw_error.to_string()))`;
    else if (item.kind === 'enum') body = `${G}::json::Value::String(match self { ${item.variants.map(variant => `${name}::${variant.name} => ${q(variant.name)}`).join(', ')} }.to_string())`;
    else if (item.shape === 'named') body = `{ let mut __pw_object = ${G}::json::Object::new(); ${item.fields.map(entry => `__pw_object.insert(${q(entry.name)}, ${G}::ToJson::to_json(&self.${field(entry)}));`).join(' ')} ${G}::json::Value::Object(__pw_object) }`;
    else if (item.shape === 'tuple' && item.fields.length === 1) body = `${G}::ToJson::to_json(&self.0)`;
    else if (item.shape === 'tuple') body = `${G}::json::Value::Array(::std::vec![${item.fields.map((_, index) => `${G}::ToJson::to_json(&self.${index})`).join(', ')}])`;
    else body = `${G}::json::Value::Null`;
    out.push(`impl ${G}::ToJson for ${name} { fn to_json(&self) -> ${G}::json::Value { ${body} } }`);
  }
  if (from) {
    let body;
    if (serde.from) body = `::serde_json::from_str(&${G}::convert::to_serialized(&__pw_value)?).map_err(|__pw_error| __pw_error.to_string())`;
    else if (item.kind === 'enum') body = `match ${G}::convert::variant(__pw_value, ${q(name)})?.as_str() { ${item.variants.map(variant => `${q(variant.name)} => ::core::result::Result::Ok(${name}::${variant.name}),`).join(' ')} __pw_other => ::core::result::Result::Err(::std::format!("${name} has no variant {:?}", __pw_other)) }`;
    else if (item.shape === 'named') body = `{ let mut __pw_object = ${G}::convert::fields(__pw_value, ${q(name)}, &[${item.fields.map(entry => q(entry.name)).join(', ')}])?; ::core::result::Result::Ok(${name} { ${item.fields.map(entry => `${field(entry)}: ${G}::convert::field(&mut __pw_object, ${q(name)}, ${q(entry.name)})?`).join(', ')} }) }`;
    else if (item.shape === 'tuple' && item.fields.length === 1) body = `::core::result::Result::Ok(${name}(${G}::FromJson::from_json(__pw_value)?))`;
    else if (item.shape === 'tuple') body = `{ let mut __pw_items = ${G}::convert::elements(__pw_value, ${q(name)}, ${item.fields.length})?; ::core::result::Result::Ok(${name}(${item.fields.map(() => `${G}::FromJson::from_json(__pw_items.next().expect("item"))?`).join(', ')})) }`;
    else body = `{ <() as ${G}::FromJson>::from_json(__pw_value)?; ::core::result::Result::Ok(${name}) }`;
    out.push(`impl ${G}::FromJson for ${name} { fn from_json(__pw_value: ${G}::json::Value) -> ::core::result::Result<Self, ::std::string::String> { ${body} } }`);
  }
  if (failure) out.push(`impl ${G}::FromFailure for ${name} { fn from_failure(__pw_message: ::std::string::String) -> Self { ::core::convert::From::from(__pw_message${failure === 'str' ? '.as_str()' : ''}) } }`);
  return out.length ? ` ${out.join(' ')}` : '';
}

/**
 * Cargo.lock with the guest as one more path package and a dependency of
 * each patched package, serialized as cargo writes it (packages and
 * dependency lists sorted by name), so `cargo build --locked` accepts it.
 */
export function lockWithGuest(text, packages) {
  const parts = text.split(/\n(?=\[\[package\]\]\n)/u);
  const header = parts[0].startsWith('[[package]]') ? null : parts.shift();
  const blocks = parts.map(block => block.replace(/\n+$/u, ''));
  const nameOf = block => /^name = "([^"]+)"$/mu.exec(block)?.[1];
  const sourceOf = block => /^source = /mu.test(block);
  for (const name of new Set(packages)) {
    const index = blocks.findIndex(block => nameOf(block) === name && !sourceOf(block));
    if (index < 0) throw new Error(`Cargo.lock has no path package ${name}`);
    const block = blocks[index];
    const deps = /^dependencies = \[\n((?: "[^"\n]+",\n)*)\]$/mu.exec(block);
    if (deps) {
      const entries = [...deps[1].matchAll(/ "([^"\n]+)",\n/gu)].map(match => match[1]);
      if (!entries.some(entry => entry.split(' ')[0] === GUEST_PACKAGE)) entries.push(GUEST_PACKAGE);
      entries.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
      blocks[index] = block.replace(deps[0], `dependencies = [\n${entries.map(entry => ` "${entry}",\n`).join('')}]`);
    } else blocks[index] = `${block}\ndependencies = [\n "${GUEST_PACKAGE}",\n]`;
  }
  if (!blocks.some(block => nameOf(block) === GUEST_PACKAGE)) {
    const guest = `[[package]]\nname = "${GUEST_PACKAGE}"\nversion = "${GUEST_VERSION}"`;
    const at = blocks.findIndex(block => nameOf(block) > GUEST_PACKAGE);
    blocks.splice(at < 0 ? blocks.length : at, 0, guest);
  }
  return `${header === null ? '' : `${header}\n`}${blocks.join('\n\n')}\n`;
}

/** Writes an installation into a build copy rooted at `root` and the guest crate into `guestDirectory`. */
export function installRustCuts({root, entryPath, cuts, workspaceRoot = '.', guestDirectory, guestSource}) {
  const files = walk(root);
  const plan = planRustInstall({files, read: file => fs.readFileSync(path.join(root, file)), entryPath, cuts, workspaceRoot, guestPath: guestDirectory});
  for (const [file, text] of [...plan.sources, ...plan.manifests]) fs.writeFileSync(path.join(root, file), text);
  if (plan.lock) fs.writeFileSync(path.join(root, plan.lock.file), plan.lock.text);
  fs.cpSync(guestSource, guestDirectory, {recursive: true, filter: source => !/[\\/](?:examples|target)(?:[\\/]|$)/u.test(path.relative(guestSource, source)) && path.basename(source) !== 'Cargo.lock'});
  fs.writeFileSync(path.join(guestDirectory, 'install.json'), `${JSON.stringify(plan.install)}\n`);
  return plan.install;
}

function walk(root, prefix = '') {
  return fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => {
    const name = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) return ['.git', 'target', 'node_modules'].includes(entry.name) ? [] : walk(root, name);
    return entry.isFile() ? [name] : [];
  });
}

// In the world's build: node rust-install.mjs <root> <cuts.json> <entryPath> <workspaceRoot> <guest source> <guest directory>
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [root, cutsFile, entryPath, workspaceRoot, guestSource, guestDirectory] = process.argv.slice(2);
  const install = installRustCuts({root, entryPath, cuts: JSON.parse(fs.readFileSync(cutsFile, 'utf8')), workspaceRoot, guestSource, guestDirectory});
  for (const item of install.installed) console.log(`worlds module world: installed ${item.candidateId} (${item.method}, ${item.sites} sites)`);
  for (const item of install.refused) console.log(`worlds module world: refused ${item.candidateId}: ${item.reason}`);
}
