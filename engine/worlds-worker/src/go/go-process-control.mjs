import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {embeddedFileBuildCommands} from '@thewrkr/worlds-worker/build/embedded-file-build-commands';

/**
 * The Go process control guest: a toolchain-bound `go build -overlay` that
 * installs a process world's clock and random cuts inside the standard
 * library, and the runtime randomness cut inside the runtime (see
 * instrumentation/go-process-control-overlay.go). A Go entry run
 * in a process world is built with it; the image names the guest by digest
 * so the world installs the runtime cuts only into a binary that carries it.
 */
export const GO_PROCESS_CONTROL_SOURCE = new URL('../instrumentation/go-process-control-overlay.go', import.meta.url);
const guestSource = readFileSync(GO_PROCESS_CONTROL_SOURCE);
export const GO_PROCESS_CONTROL_DIGEST = `sha256:${createHash('sha256').update(guestSource).digest('hex')}`;
export const GO_PROCESS_CONTROL_LABEL = 'dev.worlds.go-process-control';

/** Build-stage instructions that compile `target` in `workdir` with the guest overlay. */
export function goProcessControlBuildStages({baseImage, workdir, target}) {
  if (typeof baseImage !== 'string' || !/^golang:1\.[0-9]{1,2}-alpine$/u.test(baseImage) || typeof workdir !== 'string' || !workdir.startsWith('/src') || typeof target !== 'string' || !/^\.\/?(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/u.test(target) || target.includes('..'))
    throw new Error('Go process control build needs an exact toolchain image, module directory and main package');
  return [
    `FROM ${baseImage} AS build`, 'WORKDIR /src', 'COPY . .',
    ...embeddedFileBuildCommands({file: '/tmp/pw-go-process-control.go', content: guestSource}),
    `WORKDIR ${workdir}`,
    `RUN --mount=type=cache,target=/root/.cache/go-build --mount=type=cache,target=/go/pkg/mod go run /tmp/pw-go-process-control.go /tmp/pw-go-process-control && go build -overlay=/tmp/pw-go-process-control/overlay.json -o /out/worlds-app ${target}`,
  ];
}

/** The label a runtime image carries when its program was built with the guest. */
export function goProcessControlLabel() { return `LABEL ${GO_PROCESS_CONTROL_LABEL}="${GO_PROCESS_CONTROL_DIGEST}"`; }

/**
 * The runtime guest an inspected image carries, or null. It stands alone: a
 * static Go binary never loads the preloaded guest, so the overlay maps the
 * world's state file itself.
 */
export function goProcessControlGuest(imageConfig) {
  if (imageConfig?.Labels?.[GO_PROCESS_CONTROL_LABEL] !== GO_PROCESS_CONTROL_DIGEST) return null;
  return Object.freeze({kind: 'go-build-overlay', digest: GO_PROCESS_CONTROL_DIGEST, preloaded: false, monotonic: false, env: Object.freeze({}), files: Object.freeze([])});
}

const GENERATOR = '/tmp/pw-go-process-control.go';
const OVERLAY_DIRECTORY = '/tmp/pw-go-process-control';
export const GO_DOCKERFILE_OVERLAY_MECHANISM = 'stage-goflags-overlay';
// The guest's hook points (math/rand's runtimeSource) exist from Go 1.20; `-overlay` itself from 1.16.
const MINIMUM_GO_MINOR = 20;
const BOUNDARY = String.raw`(?:^|[\s;&|()\x60"'])`;
const END = String.raw`(?=$|[\s;&|)\x60"'])`;
const DIRECT_BUILD = new RegExp(`${BOUNDARY}(?:[^\\s;&|()\\x60"']*/)?go(?:\\s+-C(?:=|\\s+)\\S+)?\\s+(?:build|install)${END}`, 'u');
const INDIRECT_BUILD = new RegExp(`${BOUNDARY}(?:(?:make|gmake|task|mage|just|goreleaser)${END}|(?:sh|bash)\\s+(?!-)[^\\s;&|()]+|\\.{1,2}/[^\\s;&|()]+|go\\s+(?:run|generate)${END})`, 'u');
const GOFLAGS_ASSIGNMENT = new RegExp(`${BOUNDARY}(?:export\\s+)?GOFLAGS=`, 'u');
const OVERLAY_FLAG = /(?:^|[\s"'=,])--?overlay(?:=|\s)/u;
const sha256 = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** Logical Dockerfile instructions: continuations joined, comments and blank continuation lines dropped. */
function dockerfileInstructions(lines) {
  const instructions = [];
  for (let start = 0; start < lines.length; start += 1) {
    if (!lines[start].trim() || /^\s*#/u.test(lines[start])) continue;
    let end = start, text = lines[start].replace(/\\\s*$/u, ' ').trim(), continues = /\\\s*$/u.test(lines[start]);
    while (continues && end + 1 < lines.length) {
      end += 1;
      if (!lines[end].trim() || /^\s*#/u.test(lines[end])) continue;
      continues = /\\\s*$/u.test(lines[end]);
      text = `${text} ${lines[end].replace(/\\\s*$/u, ' ').trim()}`.trim();
    }
    const keyword = /^([A-Za-z]+)(?:\s+|$)/u.exec(text);
    instructions.push({start, end, keyword: keyword ? keyword[1].toUpperCase() : '', body: keyword ? text.slice(keyword[0].length).trim() : text});
    start = end;
  }
  return instructions;
}
function runCommand(body) {
  const command = body.replace(/^(?:--\S+\s+)*/u, '');
  if (!command.startsWith('[')) return command;
  try { const parsed = JSON.parse(command); return Array.isArray(parsed) ? parsed.join(' ') : command; } catch { return command; }
}
function stageReferences(instruction) {
  const references = [];
  if (['COPY', 'ADD'].includes(instruction.keyword)) { const from = /(?:^|\s)--from=(\S+)/u.exec(instruction.body); if (from) references.push(from[1]); }
  if (instruction.keyword === 'RUN') for (const mount of instruction.body.matchAll(/--mount=(\S+)/gu)) { const from = /(?:^|,)from=([^,\s]+)/u.exec(mount[1]); if (from) references.push(from[1]); }
  return references;
}
function golangMinor(image) {
  const reference = image.split('@')[0], slash = reference.lastIndexOf('/'), colon = reference.lastIndexOf(':');
  const repository = colon > slash ? reference.slice(0, colon) : reference, tag = colon > slash ? reference.slice(colon + 1) : '';
  if (repository.split('/').at(-1).toLowerCase() !== 'golang') return undefined;
  const version = /^(?:go)?1\.([0-9]{1,2})(?:[.-]|$)/u.exec(tag);
  return version ? Number(version[1]) : null;
}
function notInjected(code, message) {
  return {source: null, rewritten: false, injection: Object.freeze({kind: 'GoDockerfileOverlayInjection', version: 1, status: 'not-injected', mechanism: GO_DOCKERFILE_OVERLAY_MECHANISM, guestDigest: GO_PROCESS_CONTROL_DIGEST, reason: Object.freeze({code, message})})};
}

/**
 * Compiles the guest into a repository Dockerfile's own Go builds. Each stage
 * that builds Go (a `go build`/`go install`, or make, a script or `go run` in
 * a stage on a golang image) writes the guest generator before its first
 * build, runs it in that stage's working directory and toolchain, and sets
 * GOFLAGS to the generated overlay, merged after any GOFLAGS the stage already
 * has, so builds made through make or scripts carry it too. The final stage
 * is labelled with the guest only when it is built from a rewritten stage.
 *
 * When the guest cannot reach the build, the Dockerfile is left unchanged and
 * the injection names why; the image then carries no guest label and the
 * world refuses its clock and random cuts. Either way the label is only a
 * claim: a cut counts as installed only when the guest records itself.
 */
export function adaptGoDockerfileProcessControl(source) {
  if (typeof source !== 'string' || !source.length) throw new Error('Go Dockerfile process control needs the Dockerfile source');
  const lines = source.split(/\r?\n/u);
  for (const line of lines) {
    if (!/^\s*#/u.test(line)) break;
    const escape = /^\s*#\s*escape\s*=\s*(\S)/iu.exec(line);
    if (escape && escape[1] !== '\\') return notInjected('GO_DOCKERFILE_SYNTAX_UNSUPPORTED', 'The Dockerfile changes its escape character; its instructions are not read');
  }
  const instructions = dockerfileInstructions(lines);
  if (instructions.some(item => ['RUN', 'COPY', 'ADD'].includes(item.keyword) && /<<-?\s*["']?[A-Za-z_][A-Za-z0-9_]*/u.test(item.body)))
    return notInjected('GO_DOCKERFILE_SYNTAX_UNSUPPORTED', 'The Dockerfile uses a heredoc; its build commands are not read');
  if (instructions.some(item => OVERLAY_FLAG.test(item.body)))
    return notInjected('GO_DOCKERFILE_OVERLAY_PRESENT', 'The Dockerfile already passes a Go -overlay; Go accepts only one overlay, so the guest cannot be added');
  const stages = [];
  for (const instruction of instructions) {
    if (instruction.keyword === 'FROM') {
      const from = /^(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+([A-Za-z0-9_.-]+))?\s*$/iu.exec(instruction.body);
      if (!from) return notInjected('GO_DOCKERFILE_SYNTAX_UNSUPPORTED', `Dockerfile line ${instruction.start + 1} is not a FROM this reader understands`);
      const parent = stages.find(stage => stage.name?.toLowerCase() === from[1].toLowerCase()) ?? null;
      const minor = parent ? undefined : golangMinor(from[1]);
      stages.push({index: stages.length, name: from[2] ?? null, baseImage: from[1], parent, toolchain: parent ? parent.toolchain : minor !== undefined, minor: parent ? parent.minor : minor ?? null, from: instruction, instructions: []});
    } else if (stages.length) stages.at(-1).instructions.push(instruction);
  }
  if (!stages.length) return notInjected('GO_DOCKERFILE_SYNTAX_UNSUPPORTED', 'The Dockerfile has no FROM');
  const builders = [];
  for (const stage of stages) {
    if (stage.parent?.covered) { stage.covered = true; continue; }
    const first = stage.instructions.find(item => item.keyword === 'RUN' && (DIRECT_BUILD.test(runCommand(item.body)) || (stage.toolchain && INDIRECT_BUILD.test(runCommand(item.body)))));
    if (!first) continue;
    stage.covered = true; stage.build = first; builders.push(stage);
  }
  if (!builders.length) return notInjected('GO_DOCKERFILE_BUILD_UNDETECTED', 'No stage of the Dockerfile builds Go; a prebuilt or downloaded binary cannot carry the guest');
  const old = builders.find(stage => stage.minor !== null && stage.minor < MINIMUM_GO_MINOR);
  if (old) return notInjected('GO_DOCKERFILE_TOOLCHAIN_UNSUPPORTED', `Stage ${old.name ?? old.index} builds with Go 1.${old.minor}; the guest needs Go 1.${MINIMUM_GO_MINOR} or later`);
  for (const stage of stages.filter(item => item.covered)) {
    const after = stage.build ? stage.instructions.slice(stage.instructions.indexOf(stage.build)) : stage.instructions;
    const override = after.find(item => (item.keyword === 'ENV' && /(?:^|\s)GOFLAGS(?:=|\s)/u.test(item.body)) || (item.keyword === 'RUN' && GOFLAGS_ASSIGNMENT.test(runCommand(item.body))));
    if (override) return notInjected('GO_DOCKERFILE_GOFLAGS_OVERRIDDEN', `Dockerfile line ${override.start + 1} replaces GOFLAGS after the guest is set, so its builds would not carry the guest`);
  }
  // The image that runs is the final stage; the guest reaches it only through a rewritten stage.
  const reachable = new Set(), pending = [stages.at(-1)];
  while (pending.length) {
    const stage = pending.pop();
    if (reachable.has(stage)) continue;
    reachable.add(stage);
    if (stage.parent) pending.push(stage.parent);
    for (const reference of stage.instructions.flatMap(stageReferences)) {
      const named = /^[0-9]+$/u.test(reference) ? stages[Number(reference)] : stages.find(item => item.name?.toLowerCase() === reference.toLowerCase());
      if (named && named.index < stage.index) pending.push(named);
    }
  }
  if (![...reachable].some(stage => stage.covered))
    return notInjected('GO_DOCKERFILE_BUILD_NOT_IN_RUNTIME_IMAGE', 'The final stage is not built from a stage that builds Go; the binary that runs cannot carry the guest');
  const injected = [
    ...embeddedFileBuildCommands({file: GENERATOR, content: guestSource}),
    `RUN --mount=type=cache,target=/root/.cache/go-build env -u GOOS -u GOARCH go run ${GENERATOR} ${OVERLAY_DIRECTORY}`,
    `ENV GOFLAGS="\${GOFLAGS:+\${GOFLAGS} }-overlay=${OVERLAY_DIRECTORY}/overlay.json"`,
  ];
  const final = stages.at(-1), stageEnd = stage => stage.index + 1 < stages.length ? stages[stage.index + 1].from.start : lines.length;
  const adapted = [];
  let cursor = 0;
  const records = [];
  for (const stage of builders) {
    adapted.push(...lines.slice(cursor, stage.build.start), ...injected);
    cursor = stage.build.start;
  }
  adapted.push(...lines.slice(cursor));
  // Trailing blank lines stay after the label, which closes the final stage.
  let tail = adapted.length;
  while (tail > 0 && !adapted[tail - 1].trim()) tail -= 1;
  adapted.splice(tail, 0, goProcessControlLabel());
  const shift = stage => injected.length * builders.filter(item => item.index <= stage.index).length;
  for (const stage of builders.includes(final) ? builders : [...builders, final]) {
    const original = lines.slice(stage.from.start, stageEnd(stage)).join('\n');
    const start = stage.from.start + injected.length * builders.filter(item => item.index < stage.index).length;
    const end = stageEnd(stage) + shift(stage) + (stage === final ? 1 : 0);
    records.push(Object.freeze({index: stage.index, name: stage.name, baseImage: stage.baseImage, role: stage === final ? (builders.includes(stage) ? 'builder-runtime' : 'runtime') : 'builder', originalDigest: sha256(original), adaptedDigest: sha256(adapted.slice(start, end).join('\n'))}));
  }
  return {source: adapted.join('\n'), rewritten: true, injection: Object.freeze({kind: 'GoDockerfileOverlayInjection', version: 1, status: 'injected', mechanism: GO_DOCKERFILE_OVERLAY_MECHANISM, guestDigest: GO_PROCESS_CONTROL_DIGEST, overlay: `${OVERLAY_DIRECTORY}/overlay.json`, stages: Object.freeze(records)})};
}

const INJECTION_CODES = new Set(['GO_DOCKERFILE_SYNTAX_UNSUPPORTED', 'GO_DOCKERFILE_OVERLAY_PRESENT', 'GO_DOCKERFILE_BUILD_UNDETECTED', 'GO_DOCKERFILE_TOOLCHAIN_UNSUPPORTED', 'GO_DOCKERFILE_GOFLAGS_OVERRIDDEN', 'GO_DOCKERFILE_BUILD_NOT_IN_RUNTIME_IMAGE']);
const keys = (value, expected) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === [...expected].sort().join();
const digestOf = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
/** The injection record of a repository Dockerfile materialization, or a thrown error when it is malformed. */
export function validateGoDockerfileOverlayInjection(value) {
  const common = ['kind', 'version', 'status', 'mechanism', 'guestDigest'];
  const valid = value?.kind === 'GoDockerfileOverlayInjection' && value.version === 1 && value.mechanism === GO_DOCKERFILE_OVERLAY_MECHANISM && digestOf(value.guestDigest) && (value.status === 'injected'
    ? keys(value, [...common, 'overlay', 'stages']) && value.overlay === `${OVERLAY_DIRECTORY}/overlay.json` && Array.isArray(value.stages) && value.stages.length >= 1 && value.stages.length <= 128
      && value.stages.every((stage, index) => keys(stage, ['index', 'name', 'baseImage', 'role', 'originalDigest', 'adaptedDigest']) && Number.isSafeInteger(stage.index) && stage.index >= 0 && (index === 0 || stage.index > value.stages[index - 1].index)
        && (stage.name === null || (typeof stage.name === 'string' && /^[A-Za-z0-9_.-]{1,128}$/u.test(stage.name))) && typeof stage.baseImage === 'string' && stage.baseImage.length >= 1 && stage.baseImage.length <= 512
        && ['builder', 'runtime', 'builder-runtime'].includes(stage.role) && (stage.role === 'builder') === (index < value.stages.length - 1) && digestOf(stage.originalDigest) && digestOf(stage.adaptedDigest) && stage.originalDigest !== stage.adaptedDigest)
    : value.status === 'not-injected' && keys(value, [...common, 'reason']) && keys(value.reason, ['code', 'message']) && INJECTION_CODES.has(value.reason.code) && typeof value.reason.message === 'string' && value.reason.message.length >= 1 && value.reason.message.length <= 512);
  if (!valid) throw new Error('Invalid Go Dockerfile overlay injection record');
  return value;
}
