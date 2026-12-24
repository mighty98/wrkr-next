import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {GO_DOCKERFILE_OVERLAY_MECHANISM, GO_PROCESS_CONTROL_DIGEST, GO_PROCESS_CONTROL_LABEL, GO_PROCESS_CONTROL_SOURCE, adaptGoDockerfileProcessControl, goProcessControlBuildStages, goProcessControlGuest, goProcessControlLabel, validateGoDockerfileOverlayInjection} from '@thewrkr/worlds-worker/go/go-process-control';

test('a Go process world binary is built with the control overlay and names it by digest', () => {
  const stages = goProcessControlBuildStages({baseImage: 'golang:1.22-alpine', workdir: '/src/cmd', target: './tool'});
  assert.equal(stages[0], 'FROM golang:1.22-alpine AS build');
  assert.match(stages.at(-1), /go run \/tmp\/pw-go-process-control\.go \/tmp\/pw-go-process-control && go build -overlay=\/tmp\/pw-go-process-control\/overlay\.json -o \/out\/worlds-app \.\/tool$/u);
  // The embedded generator is exactly the reviewed source.
  const embedded = Buffer.from(stages.filter(line => line.includes("base64 -d")).map(line => /printf '%s' '([^']*)'/u.exec(line)[1]).join(''), 'base64');
  assert.deepEqual(embedded, fs.readFileSync(GO_PROCESS_CONTROL_SOURCE));
  assert.equal(GO_PROCESS_CONTROL_DIGEST, `sha256:${createHash('sha256').update(embedded).digest('hex')}`);
  assert.equal(goProcessControlLabel(), `LABEL ${GO_PROCESS_CONTROL_LABEL}="${GO_PROCESS_CONTROL_DIGEST}"`);
  for (const bad of [{baseImage: 'golang:latest', workdir: '/src', target: '.'}, {baseImage: 'golang:1.22-alpine', workdir: '/etc', target: '.'}, {baseImage: 'golang:1.22-alpine', workdir: '/src', target: '../x'}])
    assert.throws(() => goProcessControlBuildStages(bad), /exact toolchain image/u);
});

test('only an image that carries this overlay gets the Go runtime guest', () => {
  const guest = goProcessControlGuest({Labels: {[GO_PROCESS_CONTROL_LABEL]: GO_PROCESS_CONTROL_DIGEST}});
  assert.deepEqual({kind: guest.kind, digest: guest.digest, preloaded: guest.preloaded, files: guest.files}, {kind: 'go-build-overlay', digest: GO_PROCESS_CONTROL_DIGEST, preloaded: false, files: []}, 'a static binary needs no preloaded guest');
  assert.equal(goProcessControlGuest({Labels: {[GO_PROCESS_CONTROL_LABEL]: `sha256:${'0'.repeat(64)}`}}), null, 'another overlay is not this guest');
  assert.equal(goProcessControlGuest({}), null);
});

const adapt = lines => adaptGoDockerfileProcessControl(lines.join('\n') + '\n');
const GENERATOR_RUN = 'RUN --mount=type=cache,target=/root/.cache/go-build env -u GOOS -u GOARCH go run /tmp/pw-go-process-control.go /tmp/pw-go-process-control';
const GOFLAGS_ENV = 'ENV GOFLAGS="${GOFLAGS:+${GOFLAGS} }-overlay=/tmp/pw-go-process-control/overlay.json"';
/** The adapted Dockerfile with each injected guest block folded to one marker line. */
function folded(result) {
  const lines = result.source.split('\n'), out = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].startsWith("RUN printf '%s' ")) {
      while (lines[index].startsWith("RUN printf '%s' ")) index += 1;
      assert.equal(lines[index], GENERATOR_RUN); assert.equal(lines[index + 1], GOFLAGS_ENV);
      index += 1; out.push('<guest>');
    } else out.push(lines[index]);
  }
  return out;
}
const reason = result => { assert.equal(result.rewritten, false); assert.equal(result.source, null); validateGoDockerfileOverlayInjection(result.injection); assert.equal(result.injection.status, 'not-injected'); return result.injection.reason.code; };
const sha = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;

test('a single-stage golang Dockerfile builds with the guest and is labelled', () => {
  const original = ['# syntax=docker/dockerfile:1.7', 'FROM golang:1.22-alpine', 'WORKDIR /src', 'COPY . .', 'RUN go mod download', 'RUN --mount=type=cache,target=/root/.cache/go-build \\', '    CGO_ENABLED=0 go build \\', '    -o /app .', 'CMD ["/app"]'];
  const result = adapt(original);
  assert.deepEqual(folded(result), ['# syntax=docker/dockerfile:1.7', 'FROM golang:1.22-alpine', 'WORKDIR /src', 'COPY . .', 'RUN go mod download', '<guest>', ...original.slice(5), goProcessControlLabel(), '']);
  // The generator written into the stage is exactly the reviewed guest source.
  const embedded = Buffer.from(result.source.split('\n').filter(line => line.startsWith("RUN printf '%s' ")).map(line => /printf '%s' '([^']*)'/u.exec(line)[1]).join(''), 'base64');
  assert.deepEqual(embedded, fs.readFileSync(GO_PROCESS_CONTROL_SOURCE));
  const injection = validateGoDockerfileOverlayInjection(result.injection);
  assert.deepEqual({...injection, stages: undefined}, {kind: 'GoDockerfileOverlayInjection', version: 1, status: 'injected', mechanism: GO_DOCKERFILE_OVERLAY_MECHANISM, guestDigest: GO_PROCESS_CONTROL_DIGEST, overlay: '/tmp/pw-go-process-control/overlay.json', stages: undefined});
  assert.deepEqual(injection.stages.map(stage => ({...stage, adaptedDigest: undefined})), [{index: 0, name: null, baseImage: 'golang:1.22-alpine', role: 'builder-runtime', originalDigest: sha(`${original.slice(1).join('\n')}\n`), adaptedDigest: undefined}]);
  assert.equal(injection.stages[0].adaptedDigest, sha(result.source.split('\n').slice(1).join('\n')));
  assert.deepEqual(adapt(original), result, 'the rewrite is deterministic');
});

test('a multi-stage Dockerfile rewrites only its builder and labels the runtime stage', () => {
  for (const runtime of ['scratch', 'gcr.io/distroless/static-debian12', 'alpine:3.21']) {
    const result = adapt(['FROM golang:1.23 AS Build', 'WORKDIR /src', 'COPY . .', 'RUN go build -o /out/app ./cmd/app', `FROM ${runtime}`, 'COPY --from=Build /out/app /app', 'ENTRYPOINT ["/app"]']);
    assert.deepEqual(folded(result), ['FROM golang:1.23 AS Build', 'WORKDIR /src', 'COPY . .', '<guest>', 'RUN go build -o /out/app ./cmd/app', `FROM ${runtime}`, 'COPY --from=Build /out/app /app', 'ENTRYPOINT ["/app"]', goProcessControlLabel(), '']);
    assert.deepEqual(result.injection.stages.map(stage => [stage.index, stage.name, stage.baseImage, stage.role]), [[0, 'Build', 'golang:1.23', 'builder'], [1, null, runtime, 'runtime']]);
    assert.equal(result.injection.stages[0].originalDigest, sha(['FROM golang:1.23 AS Build', 'WORKDIR /src', 'COPY . .', 'RUN go build -o /out/app ./cmd/app'].join('\n')));
  }
});

test('builds through make or a script in a golang stage carry the guest through GOFLAGS', () => {
  assert.deepEqual(folded(adapt(['FROM golang:1.22 AS build', 'COPY . .', 'RUN go mod download', 'RUN make build', 'FROM alpine:3.21', 'COPY --from=build /src/bin/app /app'])),
    ['FROM golang:1.22 AS build', 'COPY . .', 'RUN go mod download', '<guest>', 'RUN make build', 'FROM alpine:3.21', 'COPY --from=build /src/bin/app /app', goProcessControlLabel(), '']);
  assert.deepEqual(folded(adapt(['FROM golang:1.22 AS build', 'COPY . .', 'RUN ./scripts/build.sh', 'FROM alpine:3.21', 'COPY --from=build /app /app'])).slice(2, 4), ['<guest>', 'RUN ./scripts/build.sh']);
  // A stage on a golang stage inherits its toolchain; the guest set in its parent is not added twice.
  assert.deepEqual(folded(adapt(['FROM golang:1.22 AS base', 'RUN make tools', 'FROM base AS build', 'RUN go build -o /app .', 'FROM alpine:3.21', 'COPY --from=build /app /app'])).filter(line => line === '<guest>').length, 1);
  assert.deepEqual(folded(adapt(['FROM golang:1.22 AS base', 'COPY . .', 'FROM base AS build', 'RUN task build', 'FROM alpine:3.21', 'COPY --from=build /app /app'])).slice(3, 5), ['<guest>', 'RUN task build']);
  // Outside a Go toolchain, make is not taken for a Go build.
  assert.equal(reason(adapt(['FROM node:22 AS build', 'RUN make build', 'FROM alpine:3.21', 'COPY --from=build /app /app'])), 'GO_DOCKERFILE_BUILD_UNDETECTED');
});

test('the guest merges after the GOFLAGS a stage sets and refuses ones that replace it', () => {
  assert.deepEqual(folded(adapt(['FROM golang:1.22 AS build', 'ENV GOFLAGS=-mod=vendor', 'COPY . .', 'RUN go build -o /app .', 'FROM scratch', 'COPY --from=build /app /app'])).slice(0, 5),
    ['FROM golang:1.22 AS build', 'ENV GOFLAGS=-mod=vendor', 'COPY . .', '<guest>', 'RUN go build -o /app .']);
  assert.equal(reason(adapt(['FROM golang:1.22 AS build', 'COPY . .', 'RUN go build -o /app .', 'ENV GOFLAGS=-mod=mod', 'RUN go build -o /tool ./tool', 'FROM scratch', 'COPY --from=build /app /app'])), 'GO_DOCKERFILE_GOFLAGS_OVERRIDDEN');
  assert.equal(reason(adapt(['FROM golang:1.22 AS build', 'COPY . .', 'RUN GOFLAGS=-mod=mod go build -o /app .', 'FROM scratch', 'COPY --from=build /app /app'])), 'GO_DOCKERFILE_GOFLAGS_OVERRIDDEN');
  assert.equal(reason(adapt(['FROM golang:1.22 AS build', 'COPY . .', 'RUN go build -o /app .', 'FROM build AS again', 'ENV GOFLAGS=', 'RUN go build -o /app2 .'])), 'GO_DOCKERFILE_GOFLAGS_OVERRIDDEN');
});

test('a Dockerfile that already passes a Go overlay is not rewritten', () => {
  assert.equal(reason(adapt(['FROM golang:1.22 AS build', 'COPY . .', 'RUN go build -overlay=/src/overlay.json -o /app .', 'FROM scratch', 'COPY --from=build /app /app'])), 'GO_DOCKERFILE_OVERLAY_PRESENT');
  assert.equal(reason(adapt(['FROM golang:1.22 AS build', 'ENV GOFLAGS="-overlay /src/o.json"', 'RUN go build -o /app .'])), 'GO_DOCKERFILE_OVERLAY_PRESENT');
});

test('a prebuilt or downloaded binary cannot carry the guest', () => {
  assert.equal(reason(adapt(['FROM alpine:3.21', 'COPY bin/app /app', 'ENTRYPOINT ["/app"]'])), 'GO_DOCKERFILE_BUILD_UNDETECTED');
  assert.equal(reason(adapt(['FROM golang:1.22 AS deps', 'RUN go mod download', 'FROM alpine:3.21', 'RUN wget -O /app https://example.invalid/app', 'ENTRYPOINT ["/app"]'])), 'GO_DOCKERFILE_BUILD_UNDETECTED');
  // A Go build the running image is not made from.
  assert.equal(reason(adapt(['FROM golang:1.22 AS check', 'COPY . .', 'RUN go build ./...', 'FROM alpine:3.21', 'COPY bin/app /app'])), 'GO_DOCKERFILE_BUILD_NOT_IN_RUNTIME_IMAGE');
});

test('a non-golang base that installs Go and builds gets the guest', () => {
  assert.deepEqual(folded(adapt(['FROM alpine:3.21 AS build', 'RUN apk add --no-cache go', 'COPY . .', 'RUN cd cmd/app && go build -o /app', 'FROM alpine:3.21', 'COPY --from=build /app /app'])).slice(0, 5),
    ['FROM alpine:3.21 AS build', 'RUN apk add --no-cache go', 'COPY . .', '<guest>', 'RUN cd cmd/app && go build -o /app']);
  assert.deepEqual(folded(adapt(['FROM debian:bookworm AS build', 'RUN ["/usr/lib/go/bin/go", "build", "-o", "/app", "."]', 'FROM scratch', 'COPY --from=build /app /app'])).slice(1, 3), ['<guest>', 'RUN ["/usr/lib/go/bin/go", "build", "-o", "/app", "."]']);
});

test('cross builds run the generator on the build platform and keep the target GOOS and GOARCH for the build', () => {
  const result = adapt(['FROM --platform=$BUILDPLATFORM golang:1.24-alpine AS build', 'ARG TARGETOS TARGETARCH', 'ENV GOOS=linux', 'COPY . .', 'RUN GOARCH=$TARGETARCH go build -o /app .', 'FROM --platform=$TARGETPLATFORM gcr.io/distroless/static', 'COPY --from=build /app /app']);
  assert.deepEqual(folded(result), ['FROM --platform=$BUILDPLATFORM golang:1.24-alpine AS build', 'ARG TARGETOS TARGETARCH', 'ENV GOOS=linux', 'COPY . .', '<guest>', 'RUN GOARCH=$TARGETARCH go build -o /app .', 'FROM --platform=$TARGETPLATFORM gcr.io/distroless/static', 'COPY --from=build /app /app', goProcessControlLabel(), '']);
  assert.equal(result.injection.stages[0].baseImage, 'golang:1.24-alpine');
});

test('unnamed stages and index references reach the runtime stage unchanged', () => {
  const result = adapt(['FROM golang:1.22', 'COPY . .', 'RUN go build -o /app .', 'FROM golang:1.22 AS tools', 'RUN go install example.com/tool@v1.0.0', 'FROM alpine:3.21', 'COPY --from=0 /app /app', 'COPY --from=tools /go/bin/tool /tool']);
  assert.deepEqual(folded(result), ['FROM golang:1.22', 'COPY . .', '<guest>', 'RUN go build -o /app .', 'FROM golang:1.22 AS tools', '<guest>', 'RUN go install example.com/tool@v1.0.0', 'FROM alpine:3.21', 'COPY --from=0 /app /app', 'COPY --from=tools /go/bin/tool /tool', goProcessControlLabel(), '']);
  assert.deepEqual(result.injection.stages.map(stage => [stage.index, stage.name, stage.role]), [[0, null, 'builder'], [1, 'tools', 'builder'], [2, null, 'runtime']]);
});

test('a toolchain without the guest hook points or an unread syntax is not rewritten', () => {
  assert.equal(reason(adapt(['FROM golang:1.15-alpine AS build', 'COPY . .', 'RUN go build -o /app .', 'FROM scratch', 'COPY --from=build /app /app'])), 'GO_DOCKERFILE_TOOLCHAIN_UNSUPPORTED');
  assert.equal(reason(adapt(['FROM golang:1.19 AS base', 'FROM base AS build', 'RUN go build -o /app .'])), 'GO_DOCKERFILE_TOOLCHAIN_UNSUPPORTED');
  assert.equal(adapt(['FROM golang:alpine', 'RUN go build -o /app .']).injection.status, 'injected', 'an untagged toolchain is current');
  assert.equal(reason(adapt(['FROM golang:1.22', 'RUN <<EOF', 'go build -o /app .', 'EOF'])), 'GO_DOCKERFILE_SYNTAX_UNSUPPORTED');
  assert.equal(reason(adapt(['# escape=`', 'FROM golang:1.22', 'RUN go build -o /app .'])), 'GO_DOCKERFILE_SYNTAX_UNSUPPORTED');
  assert.throws(() => validateGoDockerfileOverlayInjection({...adapt(['FROM golang:1.22', 'RUN go build .']).injection, overlay: '/elsewhere'}), /Invalid Go Dockerfile overlay injection/u);
});
