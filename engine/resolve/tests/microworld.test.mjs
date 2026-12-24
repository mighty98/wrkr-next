import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  MICRO_WORLD_FIDELITY,
  MICRO_WORLD_DIMENSIONS,
  MicroWorldKernel,
  microWorldDimensionsFromBehavior,
  microWorldRepetitionCoordinate,
} from '../dist/simulation/microworld.js';
import { certifyWorldsMicroWorldCoordinate, verifyWorldsMicroWorldCoordinate } from '../dist/simulation/worlds-microworld-bridge.js';

const hex = label => createHash('sha256').update(label).digest('hex');
const key = new Uint8Array(32).fill(9);
const boundaryId = 'boundary:payments';

/** Build one fully sealed claim and candidate; overrides describe the single
 * dishonest or weaker fact each test introduces. */
function build(options = {}) {
  const kernel = options.kernel ?? new MicroWorldKernel(key);
  const fidelity = options.fidelity ?? 'composition';
  const dimensions = ['value', 'error'];
  const claim = kernel.claim({
    description: 'refund returns the original amount', scope: { kind: 'exact-fixture', invocationSha256: hex('invocation') },
    provenance: { kind: 'standalone', evidenceSha256: hex('evidence') }, fidelityFloor: options.floor ?? 'module', dimensions,
    boundaryRequirements: [{ boundaryId, dimensions }], realWorldDependencies: options.realWorldDependencies ?? [],
    buggyObservationSha256: hex('buggy'), fixedObservationSha256: hex('fixed'),
  });
  const capability = kernel.capability({
    boundaryId, adapterId: 'adapter', adapterVersion: '1', fidelity: options.capabilityFidelity ?? fidelity,
    semanticBasis: options.semanticBasis ?? 'owned-executable-contract', dimensions: options.capabilityDimensions ?? dimensions, evidenceSha256: hex('capability'),
  });
  const coordinate = { fixtureDigest: hex('fixture'), seed: 'seed-1', scheduleDigest: hex('schedule'), toolchainDigest: hex('toolchain') };
  const world = kernel.world({ fidelity, capabilityIds: [capability.capabilityId], ...coordinate, sealedEgress: options.sealedEgress ?? true });
  const slice = kernel.slice({ worldId: world.worldId, fidelity, includedBoundaryIds: [boundaryId], capabilityIds: [capability.capabilityId], parentSliceId: null, rootBasis: options.rootBasis === undefined ? 'complete-world' : options.rootBasis, rootBasisEvidenceSha256: options.rootBasis === null ? null : hex('root-basis') });
  const sample = (phase, index, observation) => ({ sampleId: `${phase}-${index}`, attemptId: `attempt-${phase}-${index}`, observationSha256: observation, stateSha256: hex(`state-${observation}`), boundaryTranscriptSha256: hex(`transcript-${observation}`), outsideSliceSha256: hex('outside') });
  const execution = (phase, samples) => kernel.execution({
    phase, claimId: claim.claimId, worldId: world.worldId, sliceId: slice.sliceId,
    sourceDigest: phase === 'after' ? hex('fixed-tree') : hex('base-tree'), patchDigest: phase === 'after' ? hex('patch') : hex('no-patch'),
    ...coordinate, observedBoundaryIds: [boundaryId], escapedBoundaryIds: phase === 'after' ? options.escapedBoundaryIds ?? [] : [], samples,
  });
  const executions = [
    execution('before', [sample('before', 0, hex('buggy'))]),
    execution('after', [sample('after', 0, hex('fixed')), sample('after', 1, options.nondeterministicAfter ? hex('other') : hex('fixed'))]),
    execution('counterfactual', [sample('counterfactual', 0, hex('buggy'))]),
  ];
  const repetitionPolicy = kernel.repetitionPolicy({ basis: 'closed-deterministic', coordinateSha256: microWorldRepetitionCoordinate(claim, world, slice), minimumSamples: { before: 1, after: 2, counterfactual: 1 }, resetEvidenceSha256: null });
  return { kernel, claim, candidate: { world, slice, capabilities: [capability], executions, repetitionPolicy, parentParity: null } };
}

test('fidelity ladder and dimension vocabulary are fixed', () => {
  assert.deepEqual(MICRO_WORLD_FIDELITY, ['symbol', 'module', 'process', 'composition', 'hybrid', 'live']);
  assert.ok(MICRO_WORLD_DIMENSIONS.includes('state') && MICRO_WORLD_DIMENSIONS.includes('failure'));
  assert.deepEqual(microWorldDimensionsFromBehavior(['value', 'value', 'timing']), ['value', 'timing']);
  assert.throws(() => microWorldDimensionsFromBehavior(['state']), /Unsupported Behavioral Graph dimension 'state'/);
  assert.throws(() => new MicroWorldKernel(new Uint8Array(31)), /at least 32 bytes/);
});

test('a complete owned-contract world certifies at exactly its own fidelity', () => {
  const { kernel, claim, candidate } = build();
  const certificate = kernel.certify(claim, [candidate]);
  assert.equal(certificate.selectedFidelity, 'composition');
  assert.equal(certificate.claimId, claim.claimId);
  assert.deepEqual(certificate.attempts, [{ fidelity: 'composition', accepted: true, gaps: [] }]);
  assert.deepEqual(certificate.executionIds, candidate.executions.map(({ executionId }) => executionId));
  assert.equal(certificate.evidenceScope, undefined);
  kernel.verifyCertification(claim, [candidate], certificate);
  assert.throws(() => kernel.verifyCertification(claim, [candidate], { ...certificate, selectedFidelity: 'live' }), /failed content identity verification/);
});

const refuses = (options, pattern) => {
  const { kernel, claim, candidate } = build(options);
  assert.throws(() => kernel.certify(claim, [candidate]), error => /^No MicroWorld fidelity can certify the claim\./.test(error.message) && pattern.test(error.message), JSON.stringify(options));
};

test('fidelity claims cannot exceed the world or its dependency basis', () => {
  refuses({ fidelity: 'module', floor: 'composition' }, /module: Claim requires at least 'composition' fidelity\./);
  // A controlled real-world dependency raises the floor to hybrid; a live-only dependency to live.
  refuses({ realWorldDependencies: [{ id: 'bank', requirement: 'controlled' }] }, /composition: Claim requires at least 'hybrid' fidelity\./);
  refuses({ fidelity: 'hybrid', realWorldDependencies: [{ id: 'bank', requirement: 'live-only' }] }, /hybrid: Claim requires at least 'live' fidelity\./);
  const hybrid = build({ fidelity: 'hybrid', realWorldDependencies: [{ id: 'bank', requirement: 'controlled' }] });
  assert.equal(hybrid.kernel.certify(hybrid.claim, [hybrid.candidate]).selectedFidelity, 'hybrid');
});

test('inferred or schema-only semantics, mismatched capabilities, and escapes never certify', () => {
  refuses({ semanticBasis: 'model-inferred' }, /Boundary 'boundary:payments' uses inferred or schema-only semantics\./);
  refuses({ semanticBasis: 'schema-only' }, /uses inferred or schema-only semantics/);
  refuses({ capabilityFidelity: 'live' }, /Capability 'boundary:payments' belongs to a different fidelity\./);
  refuses({ capabilityDimensions: ['value'] }, /Boundary 'boundary:payments' lacks 'error' capability\./);
  refuses({ escapedBoundaryIds: ['boundary:network'] }, /after execution escaped declared boundaries: boundary:network\./);
  refuses({ sealedEgress: false }, /World does not mediate and seal undeclared boundary egress\./);
  refuses({ rootBasis: null }, /Root slice lacks an authenticated closed-slice or complete-world basis\./);
  refuses({ nondeterministicAfter: true }, /after execution is nondeterministic/);
  const { kernel, claim } = build();
  assert.throws(() => kernel.certify(claim, []), /at least one fidelity candidate/);
  const { candidate } = build();
  assert.throws(() => kernel.certify(claim, [candidate, candidate]), /Duplicate MicroWorld slice/);
});

test('receipts are content-addressed and host-authenticated', () => {
  const { kernel, claim, candidate } = build();
  const raised = { ...candidate, world: { ...candidate.world, fidelity: 'live' } };
  assert.throws(() => kernel.certify(claim, [raised]), /WORLD receipt failed content identity verification/);
  const upgraded = { ...candidate, capabilities: [{ ...candidate.capabilities[0], semanticBasis: 'owned-executable-contract', fidelity: 'live' }] };
  assert.throws(() => kernel.certify(claim, [upgraded]), /CAPABILITY receipt failed content identity verification/);
  const foreign = build({ kernel: new MicroWorldKernel(new Uint8Array(32).fill(1)) });
  assert.throws(() => kernel.certify(foreign.claim, [foreign.candidate]), /CLAIM receipt is not host-authentic/);
  assert.throws(() => kernel.certify(claim, [foreign.candidate]), /WORLD receipt is not host-authentic/);
});

test('the Worlds bridge carries only sealed identities and is key-bound', () => {
  const { claim, candidate } = build();
  const bridge = certifyWorldsMicroWorldCoordinate({ key, claim, candidate });
  assert.equal(bridge.certificate.kind, 'WorldsOpaqueMicroWorldCertificate');
  assert.equal(bridge.certificate.scope, 'opaque-identities-only');
  assert.equal(bridge.certificate.fidelity, candidate.slice.fidelity);
  assert.equal(bridge.certificate.coordinateDigest, bridge.coordinate.digest);
  assert.deepEqual(bridge.certificate.capabilityIds, [candidate.capabilities[0].capabilityId]);
  verifyWorldsMicroWorldCoordinate({ key, claim, candidate, bridge });
  assert.throws(() => verifyWorldsMicroWorldCoordinate({ key: new Uint8Array(32).fill(2), claim, candidate, bridge }), /Opaque MicroWorld certificate mismatch/);
  assert.throws(() => verifyWorldsMicroWorldCoordinate({ key, claim, candidate, bridge: { ...bridge, certificate: { ...bridge.certificate, fidelity: 'live' } } }), /mismatch|does not bind/);
  assert.throws(() => certifyWorldsMicroWorldCoordinate({ key: new Uint8Array(16), claim, candidate }), /32 bytes/);
});

test('the bridge refuses inferred semantics and escaped executions itself', () => {
  for (const options of [{ semanticBasis: 'model-inferred' }, { semanticBasis: 'schema-only' }]) {
    const { claim, candidate } = build(options);
    assert.throws(() => certifyWorldsMicroWorldCoordinate({ key, claim, candidate }), /Invalid opaque capability/);
  }
  const escaped = build({ escapedBoundaryIds: ['boundary:network'] });
  assert.throws(() => certifyWorldsMicroWorldCoordinate({ key, claim: escaped.claim, candidate: escaped.candidate }), /Invalid opaque execution/);
  const mismatched = build({ capabilityFidelity: 'live' });
  assert.throws(() => certifyWorldsMicroWorldCoordinate({ key, claim: mismatched.claim, candidate: mismatched.candidate }), /Invalid opaque capability/);
  const missingDimension = build({ capabilityDimensions: ['value'] });
  assert.throws(() => certifyWorldsMicroWorldCoordinate({ key, claim: missingDimension.claim, candidate: missingDimension.candidate }), /Opaque boundary requirement unsatisfied/);
});

test('the bridge enforces the fidelity floor itself, even without a prior kernel certification', () => {
  // Previously pinned as certifying a module slice against a composition
  // floor whenever the caller skipped MicroWorldKernel.certify. Defence in
  // depth: the bridge must never certify more fidelity than the world has.
  const { kernel, claim, candidate } = build({ fidelity: 'module', floor: 'composition' });
  assert.throws(() => kernel.certify(claim, [candidate]), /Claim requires at least 'composition' fidelity/);
  assert.throws(() => certifyWorldsMicroWorldCoordinate({ key, claim, candidate }), /Claim requires at least 'composition' fidelity; slice is 'module'/);
  // Real-world dependencies raise the floor exactly as the kernel does.
  const controlled = build({ realWorldDependencies: [{ id: 'bank', requirement: 'controlled' }] });
  assert.throws(() => certifyWorldsMicroWorldCoordinate({ key, claim: controlled.claim, candidate: controlled.candidate }), /at least 'hybrid' fidelity/);
  const liveOnly = build({ fidelity: 'hybrid', realWorldDependencies: [{ id: 'bank', requirement: 'live-only' }] });
  assert.throws(() => certifyWorldsMicroWorldCoordinate({ key, claim: liveOnly.claim, candidate: liveOnly.candidate }), /at least 'live' fidelity/);
  const hybrid = build({ fidelity: 'hybrid', realWorldDependencies: [{ id: 'bank', requirement: 'controlled' }] });
  assert.equal(certifyWorldsMicroWorldCoordinate({ key, claim: hybrid.claim, candidate: hybrid.candidate }).certificate.fidelity, 'hybrid');
});
