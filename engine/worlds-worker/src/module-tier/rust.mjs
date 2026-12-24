import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {embeddedFileBuildCommands} from '@thewrkr/worlds-worker/build/embedded-file-build-commands';

/**
 * The Rust module adapter's installer half (mechanism `cargo-patch`): a
 * build stage that runs rust-install.mjs on the build's copy of the
 * repository (patching exactly the admitted cuts, see that file) and then
 * the program's own locked cargo build, with the vendored std-only guest
 * control runtime (instrumentation/rust-module-guest) as a path dependency
 * of every patched crate. Discovery is intake's module-discovery/rust.mjs
 * over the same analysis (rust-analysis.mjs).
 */
// URL.pathname is not a host path on Windows (/C:/...); convert, and derive
// guest-relative names from URLs so they stay '/'-separated on every host.
const GUEST_ROOT = new URL('../instrumentation/rust-module-guest/', import.meta.url);
export const RUST_MODULE_GUEST_DIRECTORY = fileURLToPath(GUEST_ROOT);
/** The compiler image the repository materializer builds Rust programs with. */
export const RUST_MODULE_GUEST_IMAGE = 'rust:1.88-bookworm';
/** The pinned Node image the installer stage runs in. */
export const RUST_MODULE_INSTALLER_IMAGE = 'node:24.15.0-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d';
export const RUST_MODULE_TIER_LABEL = 'dev.worlds.rust-module-tier';
const GUEST_IN_BUILD = '/worlds-module-guest';

const INSTALLER = ['rust-install.mjs', 'rust-analysis.mjs', 'rust-syntax.mjs'].map(name => new URL(name, import.meta.url));
const GUEST = ['Cargo.toml', 'src/lib.rs', 'src/controls.rs', 'src/convert.rs', 'src/json.rs', 'src/sha256.rs'].map(name => new URL(`../instrumentation/rust-module-guest/${name}`, import.meta.url));
const smolToml = path.dirname(path.dirname(fileURLToPath(import.meta.resolve('smol-toml'))));
const TOML = ['package.json', ...fs.readdirSync(path.join(smolToml, 'dist')).filter(name => name.endsWith('.js')).sort().map(name => `dist/${name}`)];

export const rustModuleAdapter = Object.freeze({
  manifest: Object.freeze({
    kind: 'WorldsModuleAdapterManifest', version: 1, id: 'rust-module', adapterVersion: '1.0.0', language: 'rust', mechanism: 'cargo-patch',
    sourceExtensions: Object.freeze(['.rs']), entryHooks: Object.freeze(['cargo-patch']),
    bindingForms: Object.freeze([
      Object.freeze({code: 'crate-function-call', detail: 'A call of a free function of another repository crate, by path or through a use: the function body is patched with a guard answering only the anchored call sites (#[track_caller]).'}),
      Object.freeze({code: 'typed-receiver-method-call', detail: 'A call of an inherent method or associated function of another repository crate\'s type on a receiver whose type the source fixes (parameter, typed or constructed let, self, field, extractor).'}),
      Object.freeze({code: 'trait-method-call', detail: 'A call of a repository trait\'s method on dyn, impl or a generic bound, or on a type implementing it: every implementation in the build is patched and the trait declaration is #[track_caller].'}),
      Object.freeze({code: 'async-function-call', detail: 'A call of an async fn of another repository crate: its anchored call sites mark the future, and the guest answers it on the first poll (a tick is one executor yield).'}),
    ]),
    operationModes: Object.freeze(['async', 'sync']), portKinds: Object.freeze(['boundary', 'clock', 'identity', 'queue', 'state']),
    openFindings: Object.freeze([
      Object.freeze({code: 'rust-async-runtime-unknown', detail: 'Only an async fn\'s own future is answered by the guest; boxed futures, impl Future returns and #[async_trait] methods are not.'}),
      Object.freeze({code: 'rust-const-function', detail: 'A const fn is not replaced: a control cannot answer a call evaluated at compile time.'}),
      Object.freeze({code: 'rust-dyn-trait-dispatch-unproven', detail: 'A trait method called on a receiver whose type the source does not fix is not proven to dispatch to the trait.'}),
      Object.freeze({code: 'rust-function-pointer', detail: 'A function used as a value is not a proven call site; calls through the value run the real function.'}),
      Object.freeze({code: 'rust-generic-function', detail: 'A function, method, impl or trait with type parameters is not replaced: the source does not fix its argument and return types.'}),
      Object.freeze({code: 'rust-impl-trait-return', detail: 'A function returning impl Trait is not replaced: a control cannot build an opaque type.'}),
      Object.freeze({code: 'rust-macro-call', detail: 'A call inside a macro invocation other than the standard formatting and assertion macros, a call of a macro, or a function under an attribute macro is not a proven call site.'}),
      Object.freeze({code: 'rust-mutable-argument', detail: 'A function taking a mutable reference is not replaced: a control cannot write back into the caller\'s value.'}),
      Object.freeze({code: 'rust-parameter-pattern', detail: 'A function binding a parameter with a pattern is not replaced: the argument has no name to pass to the control.'}),
      Object.freeze({code: 'rust-trait-impl-unproven', detail: 'A trait a macro or derive may implement is not cut: dispatch to an implementation the source does not show is not proven.'}),
      Object.freeze({code: 'rust-type-unconvertible', detail: 'An argument that does not convert to canonical JSON, or a return value (or Result error) that cannot be built from a controlled outcome, leaves the candidate open.'}),
      Object.freeze({code: 'rust-unsafe-extern', detail: 'Unsafe and foreign functions are not replaced.'}),
    ]),
    conformance: Object.freeze(['control-runtime']),
  }),
  implementationFiles: Object.freeze([new URL(import.meta.url), ...INSTALLER, ...GUEST]),
  /**
   * The build stages that install the cuts into a copy of the repository and
   * compile it with the program's own locked release build in `workdir`.
   */
  buildStages({cuts, baseImage = RUST_MODULE_GUEST_IMAGE, workdir = '/src', entryPath}) {
    if (typeof baseImage !== 'string' || !/^rust:1\.[0-9]{2}(?:\.[0-9]+)?-bookworm$/u.test(baseImage) || typeof workdir !== 'string' || !/^\/src(?:\/[A-Za-z0-9_.-]+)*$/u.test(workdir) || workdir.split('/').includes('..')
      || typeof entryPath !== 'string' || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.rs$/u.test(entryPath) || !Array.isArray(cuts) || !cuts.length)
      throw new Error('Rust module tier build needs an exact toolchain image, the cargo workspace directory, the entry file and at least one cut');
    const workspaceRoot = workdir === '/src' ? '.' : workdir.slice('/src/'.length);
    return [
      `FROM ${RUST_MODULE_INSTALLER_IMAGE} AS pw-rust-module-install`, 'WORKDIR /src', 'COPY . .',
      'RUN mkdir -p /pw/guest/src /pw/node_modules/smol-toml/dist',
      ...INSTALLER.flatMap(url => embeddedFileBuildCommands({file: `/pw/${path.basename(url.pathname)}`, content: fs.readFileSync(url)})),
      ...TOML.flatMap(name => embeddedFileBuildCommands({file: `/pw/node_modules/smol-toml/${name}`, content: fs.readFileSync(path.join(smolToml, name))})),
      ...GUEST.flatMap(url => embeddedFileBuildCommands({file: `/pw/guest/${url.href.slice(GUEST_ROOT.href.length)}`, content: fs.readFileSync(url)})),
      ...embeddedFileBuildCommands({file: '/pw/cuts.json', content: cutsJson(cuts)}),
      `RUN node /pw/rust-install.mjs /src /pw/cuts.json ${entryPath} ${workspaceRoot} /pw/guest ${GUEST_IN_BUILD}`,
      `FROM ${baseImage} AS build`,
      'COPY --from=pw-rust-module-install /src /src',
      `COPY --from=pw-rust-module-install ${GUEST_IN_BUILD} ${GUEST_IN_BUILD}`,
      `WORKDIR ${workdir}`,
      'RUN cargo build --locked --release',
    ];
  },
  /** The label a runtime image carries: the installer's digest and the exact cuts compiled in. */
  buildLabel(cuts) { return `LABEL ${RUST_MODULE_TIER_LABEL}="${rustModuleBuildDigest(cuts)}"`; },
  buildDigest: cuts => rustModuleBuildDigest(cuts),
  label: RUST_MODULE_TIER_LABEL,
});

function cutsJson(cuts) { return JSON.stringify(cuts.map(cut => ({candidateId: cut.candidateId, controlId: cut.controlId, operations: cut.operations, coordinate: cut.coordinate, anchors: cut.anchors}))); }

function rustModuleBuildDigest(cuts) {
  const hash = createHash('sha256');
  for (const file of [...INSTALLER, ...GUEST]) hash.update(fs.readFileSync(file)).update('\0');
  hash.update(cutsJson(cuts));
  return `sha256:${hash.digest('hex')}`;
}
