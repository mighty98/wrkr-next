import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {embeddedFileBuildCommands} from '@thewrkr/worlds-worker/build/embedded-file-build-commands';
import {GO_PROCESS_CONTROL_SOURCE} from '@thewrkr/worlds-worker/go/go-process-control';

/**
 * The Go module adapter's installer: a `go build -overlay` that rewrites the
 * admitted call sites (instrumentation/go-module-cut-overlay.go) and adds the
 * guest control runtime (instrumentation/go-module-controls/controls.go) to
 * the main module. Discovery is intake's module-discovery/go.mjs.
 */
const GENERATOR = new URL('../instrumentation/go-module-cut-overlay.go', import.meta.url);
const CONTROLS = new URL('../instrumentation/go-module-controls/controls.go', import.meta.url);
export const GO_MODULE_TIER_LABEL = 'dev.worlds.go-module-tier';

export const goModuleAdapter = Object.freeze({
  manifest: Object.freeze({
    kind: 'WorldsModuleAdapterManifest', version: 1, id: 'go-module', adapterVersion: '1.0.0', language: 'go', mechanism: 'build-overlay',
    sourceExtensions: Object.freeze(['.go']), entryHooks: Object.freeze(['go-build-overlay']),
    bindingForms: Object.freeze([
      Object.freeze({code: 'package-function-call', detail: 'A call alias.Func(...) of an exported package-level function of an imported, non-standard package.'}),
      Object.freeze({code: 'typed-receiver-method-call', detail: 'A call v.Method(...) on a parameter, field or variable declared with a named type of an imported, non-standard package.'}),
    ]),
    // Go calls are synchronous: an async control operation is refused at admission.
    operationModes: Object.freeze(['sync']), portKinds: Object.freeze(['boundary', 'clock', 'identity', 'queue', 'state']),
    openFindings: Object.freeze([
      Object.freeze({code: 'go-function-value', detail: 'A function used as a value is not a proven call site; calls through the value are not cut.'}),
      Object.freeze({code: 'go-generic-instantiation', detail: 'Generic functions and methods are not rewritten.'}),
      Object.freeze({code: 'go-method-value', detail: 'A method used as a value is not a proven call site; calls through the value are not cut.'}),
      Object.freeze({code: 'go-symbol-kind-unproven', detail: 'The symbol is both called and used as a type, so a call may be a type conversion.'}),
    ]),
    conformance: Object.freeze(['control-runtime']),
  }),
  implementationFiles: Object.freeze([new URL(import.meta.url), GENERATOR, CONTROLS]),
  /**
   * The build stage that compiles `target` in `workdir` with the cuts
   * installed (and, for a process world with clock or random cuts, the
   * process control overlay merged into the same overlay).
   */
  buildStages({cuts, baseImage, workdir, target, entryPath, processControl = false}) {
    if (typeof baseImage !== 'string' || !/^golang:1\.[0-9]{1,2}-alpine$/u.test(baseImage) || typeof workdir !== 'string' || !workdir.startsWith('/src') || typeof target !== 'string' || !/^\.\/?(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/u.test(target) || target.includes('..')
      || typeof entryPath !== 'string' || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.go$/u.test(entryPath) || !Array.isArray(cuts) || !cuts.length)
      throw new Error('Go module world build needs an exact toolchain image, module directory, main package, entry file and at least one cut');
    const cutsJson = JSON.stringify(cuts.map(cut => ({candidateId: cut.candidateId, controlId: cut.controlId, operations: cut.operations, coordinate: cut.coordinate, anchors: cut.anchors})));
    const processStep = processControl ? 'go run /tmp/pw-go-process-control.go /tmp/pw-go-process-control && ' : '';
    return [
      `FROM ${baseImage} AS build`, 'WORKDIR /src', 'COPY . .',
      ...embeddedFileBuildCommands({file: '/tmp/pw-go-module-cuts.go', content: readFileSync(GENERATOR)}),
      ...embeddedFileBuildCommands({file: '/tmp/pw-go-module-controls.go', content: readFileSync(CONTROLS)}),
      ...embeddedFileBuildCommands({file: '/tmp/pw-go-module-cuts.json', content: cutsJson}),
      ...(processControl ? embeddedFileBuildCommands({file: '/tmp/pw-go-process-control.go', content: readFileSync(GO_PROCESS_CONTROL_SOURCE)}) : []),
      `WORKDIR ${workdir}`,
      `RUN --mount=type=cache,target=/root/.cache/go-build --mount=type=cache,target=/go/pkg/mod ${processStep}go mod download && go run /tmp/pw-go-module-cuts.go /src /tmp/pw-go-module-cuts.json /tmp/pw-go-module-controls.go ${entryPath} /tmp/pw-go-module-world${processControl ? ' /tmp/pw-go-process-control/overlay.json' : ''} && go build -overlay=/tmp/pw-go-module-world/overlay.json -o /out/worlds-app ${target}`,
    ];
  },
  /** The label a runtime image carries: the installer's digest and the exact cuts compiled in. */
  buildLabel(cuts) { return `LABEL ${GO_MODULE_TIER_LABEL}="${goModuleBuildDigest(cuts)}"`; },
  buildDigest: cuts => goModuleBuildDigest(cuts),
  label: GO_MODULE_TIER_LABEL,
});

function goModuleBuildDigest(cuts) {
  const hash = createHash('sha256');
  for (const file of [GENERATOR, CONTROLS]) hash.update(readFileSync(file)).update('\0');
  hash.update(JSON.stringify(cuts.map(cut => [cut.candidateId, cut.controlId, cut.operations, cut.coordinate, cut.anchors])));
  return `sha256:${hash.digest('hex')}`;
}
