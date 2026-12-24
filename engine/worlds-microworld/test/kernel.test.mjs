import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  MicroWorldKernel, MICRO_WORLD_FIDELITY, MICRO_WORLD_DIMENSIONS, microWorldDimensionsFromBehavior,
  microWorldRepetitionCoordinate, microWorldObservedReplayDigest, microWorldProofManifestDigest,
} from '../src/kernel.mjs';

const D = label => createHash('sha256').update(String(label)).digest('hex');
const BUG = D('buggy-observation'), FIX = D('fixed-observation');
const key = Buffer.alloc(32, 7);

function claimInput(patch = {}) {
  return {
    description: 'Refund rounding keeps cents', scope: { kind: 'exact-fixture', invocationSha256: D('invocation') },
    provenance: { kind: 'standalone', evidenceSha256: D('evidence') }, fidelityFloor: 'module', dimensions: ['value'],
    boundaryRequirements: [{ boundaryId: 'ledger', dimensions: ['value'] }], realWorldDependencies: [],
    buggyObservationSha256: BUG, fixedObservationSha256: FIX, ...patch,
  };
}
const sample = (tag, observationSha256, patch = {}) => ({ sampleId: `sample-${tag}`, attemptId: `attempt-${tag}`, observationSha256, stateSha256: D('state'), boundaryTranscriptSha256: D('transcript'), outsideSliceSha256: D('outside'), ...patch });
const PHASES = ['before', 'after', 'counterfactual'];

/** Build a complete candidate from host-sealed receipts; each layer can be patched before sealing. */
function candidateFor(kernel, claim, options = {}) {
  const { fidelity = 'module', boundaries = ['ledger'], semanticBasis = 'owned-executable-contract', parent, tag = fidelity,
    capability = {}, world: worldPatch = {}, slice: slicePatch = {}, policy: policyPatch = {}, executions: executionPatch = {}, samples } = options;
  const capabilities = boundaries.map(boundaryId => kernel.capability({ boundaryId, adapterId: `${boundaryId}-adapter`, adapterVersion: '1.0.0', fidelity, dimensions: ['value'], semanticBasis, evidenceSha256: D(`cap-${boundaryId}-${fidelity}`), ...capability }));
  const capabilityIds = capabilities.map(item => item.capabilityId);
  const world = kernel.world({ fidelity, capabilityIds, seed: 'seed-7', fixtureDigest: D('fixture'), scheduleDigest: D('schedule'), toolchainDigest: D('toolchain'), sealedEgress: true, ...worldPatch });
  const slice = kernel.slice({ worldId: world.worldId, fidelity, includedBoundaryIds: boundaries, capabilityIds, parentSliceId: parent?.slice.sliceId ?? null, rootBasis: parent ? null : 'complete-world', rootBasisEvidenceSha256: parent ? null : D('root-basis'), ...slicePatch });
  const repetitionPolicy = kernel.repetitionPolicy({ coordinateSha256: microWorldRepetitionCoordinate(claim, world, slice), basis: 'closed-deterministic', minimumSamples: { before: 1, after: 2, counterfactual: 1 }, resetEvidenceSha256: null, ...policyPatch });
  const base = { claimId: claim.claimId, worldId: world.worldId, sliceId: slice.sliceId, seed: world.seed, fixtureDigest: world.fixtureDigest, scheduleDigest: world.scheduleDigest, toolchainDigest: world.toolchainDigest, observedBoundaryIds: boundaries, escapedBoundaryIds: [] };
  const source = { before: { sourceDigest: D('source-base'), patchDigest: D('patch-none') }, after: { sourceDigest: D('source-fixed'), patchDigest: D('patch-fix') }, counterfactual: { sourceDigest: D('source-base'), patchDigest: D('patch-none') } };
  const defaults = samples ?? { before: [sample(`${tag}-b0`, BUG)], after: [sample(`${tag}-f0`, FIX), sample(`${tag}-f1`, FIX)], counterfactual: [sample(`${tag}-c0`, BUG)] };
  const executions = PHASES.map(phase => kernel.execution({ phase, ...base, ...source[phase], samples: defaults[phase], ...executionPatch[phase] }));
  const candidate = { world, slice, capabilities, executions, repetitionPolicy };
  if (parent) candidate.parentParity = kernel.parity({ parentSliceId: parent.slice.sliceId, childSliceId: slice.sliceId, phaseExecutions: PHASES.map((phase, index) => ({ phase, parentExecutionId: parent.executions[index].executionId, childExecutionId: executions[index].executionId })) });
  return candidate;
}
function fixture(claimPatch, candidateOptions) {
  const kernel = new MicroWorldKernel(key), claim = kernel.claim(claimInput(claimPatch));
  return { kernel, claim, candidate: candidateFor(kernel, claim, candidateOptions) };
}
// Recompute a receipt's content id without the host key: identity passes, authenticity must not.
function forgeIdentity(receipt, prefix, idKey, patch) {
  const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)])) : value;
  const { hostMac, [idKey]: _, ...body } = { ...receipt, ...patch };
  return { ...body, [idKey]: `${prefix}-${D(JSON.stringify(stable(body))).toUpperCase()}`, hostMac };
}

test('host key must hold at least 32 bytes and is never exposed in receipts', () => {
  assert.throws(() => new MicroWorldKernel(Buffer.alloc(31)), /at least 32 bytes/);
  assert.throws(() => new MicroWorldKernel(new Uint8Array(0)), /at least 32 bytes/);
  const kernel = new MicroWorldKernel(new Uint8Array(32)), claim = kernel.claim(claimInput());
  assert.equal(JSON.stringify(claim).includes(Buffer.alloc(32).toString('base64')), false);
  assert.deepEqual(Object.keys(kernel), []);
});

test('sealed receipts carry a stable content identity and host MAC for every receipt kind', () => {
  const kernel = new MicroWorldKernel(key), claim = kernel.claim(claimInput());
  assert.equal(claim.schemaVersion, 1); assert.match(claim.claimId, /^CLAIM-[A-F0-9]{64}$/); assert.match(claim.hostMac, /^[a-f0-9]{64}$/);
  // Key order and undefined members do not change identity.
  const reordered = Object.fromEntries(Object.entries(claimInput()).reverse());
  assert.deepEqual(kernel.claim({ ...reordered, ignored: undefined }), claim);
  assert.notEqual(kernel.claim(claimInput({ description: 'Other claim' })).claimId, claim.claimId);
  assert.doesNotThrow(() => kernel.verifyClaimReceipt(claim));
  const candidate = candidateFor(kernel, claim, { parent: candidateFor(kernel, claim) });
  const receipts = [['CAPABILITY', 'capabilityId', candidate.capabilities[0]], ['WORLD', 'worldId', candidate.world], ['SLICE', 'sliceId', candidate.slice], ['EXECUTION', 'executionId', candidate.executions[0]], ['PARITY', 'parityId', candidate.parentParity], ['REPETITION', 'policyId', candidate.repetitionPolicy]];
  for (const [prefix, idKey, receipt] of receipts) {
    assert.match(receipt[idKey], new RegExp(`^${prefix}-[A-F0-9]{64}$`));
    assert.doesNotThrow(() => kernel.verify(prefix, idKey, receipt));
  }
});

test('tampered, re-identified, foreign-key and malformed receipts are rejected', () => {
  const kernel = new MicroWorldKernel(key), claim = kernel.claim(claimInput());
  assert.throws(() => kernel.verifyClaimReceipt({ ...claim, description: 'Tampered' }), /content identity verification/);
  assert.throws(() => kernel.verifyClaimReceipt({ ...claim, extraField: true }), /content identity verification/);
  assert.throws(() => kernel.verifyClaimReceipt({ ...claim, claimId: claim.claimId.replace(/^CLAIM/, 'WORLD') }), /content identity verification/);
  assert.throws(() => kernel.verifyClaimReceipt(forgeIdentity(claim, 'CLAIM', 'claimId', { fixedObservationSha256: D('forged') })), /not host-authentic/);
  assert.throws(() => kernel.verifyClaimReceipt({ ...claim, hostMac: claim.hostMac.slice(2) }), /not host-authentic/);
  assert.throws(() => kernel.verifyClaimReceipt({ ...claim, hostMac: 'zz' + claim.hostMac.slice(2) }), /not host-authentic/);
  assert.throws(() => new MicroWorldKernel(randomBytes(32)).verifyClaimReceipt(claim), /not host-authentic/);
  assert.throws(() => kernel.verifyClaimReceipt({ ...claim, schemaVersion: 2 }), /Invalid claim receipt/);
  for (const drop of ['claimId', 'hostMac']) { const copy = { ...claim }; delete copy[drop]; assert.throws(() => kernel.verifyClaimReceipt(copy), /Invalid claim receipt/); }
  assert.throws(() => kernel.verifyClaimReceipt(null), /Invalid claim receipt/);
  // A receipt of one kind is not accepted as another kind.
  const world = kernel.world({ fidelity: 'module', capabilityIds: [], seed: 's', fixtureDigest: D(1), scheduleDigest: D(2), toolchainDigest: D(3), sealedEgress: true });
  assert.throws(() => kernel.verify('SLICE', 'worldId', world), /content identity verification/);
});

test('every candidate receipt is authenticated before certification', () => {
  const { kernel, claim, candidate } = fixture(), other = new MicroWorldKernel(randomBytes(32));
  const foreign = candidateFor(other, other.claim(claimInput()));
  const swaps = [
    [{ world: { ...candidate.world, sealedEgress: false } }, /WORLD receipt failed/],
    [{ slice: foreign.slice }, /SLICE receipt is not host-authentic/],
    [{ capabilities: [{ ...candidate.capabilities[0], semanticBasis: 'live-observation' }] }, /CAPABILITY receipt failed/],
    [{ executions: [foreign.executions[0], ...candidate.executions.slice(1)] }, /EXECUTION receipt is not host-authentic/],
    [{ repetitionPolicy: { ...candidate.repetitionPolicy, basis: 'fresh-owner-observed' } }, /REPETITION receipt failed/],
    [{ parentParity: { schemaVersion: 1, parityId: 'PARITY-X', hostMac: '00' } }, /PARITY receipt failed/],
  ];
  for (const [patch, pattern] of swaps) assert.throws(() => kernel.certify(claim, [{ ...candidate, ...patch }]), pattern);
  assert.throws(() => kernel.certify({ ...claim, fidelityFloor: 'symbol' }, [candidate]), /CLAIM receipt failed/);
  assert.throws(() => kernel.certify(other.claim(claimInput()), [candidate]), /CLAIM receipt is not host-authentic/);
});

test('claim semantics are validated after authentication', () => {
  const kernel = new MicroWorldKernel(key), invalid = (patch, pattern) => assert.throws(() => kernel.verifyClaimReceipt(kernel.claim(claimInput(patch))), pattern, JSON.stringify(patch));
  invalid({ description: '  ' }, /lacks description/);
  invalid({ dimensions: [] }, /lacks description/);
  invalid({ boundaryRequirements: [] }, /lacks description/);
  invalid({ scope: { kind: 'exact-fixture', invocationSha256: 'sha256:' + D('x') } }, /invalid executable input scope/);
  invalid({ scope: { kind: 'finite-domain', domainSha256: D('d'), caseCount: 1, cases: [] } }, /invalid executable input scope/);
  invalid({ provenance: { kind: 'standalone', evidenceSha256: 'x' } }, /exact evidence identity/);
  invalid({ provenance: { kind: 'behavior-impact', sourceKey: 'k', graphDigest: D(1), impactCertificateSha256: D(2), universeReceiptSha256: 'bad', obligationSetSha256: D(4) } }, /Behavior-bound MicroWorld claim has invalid provenance/);
  const causal = { kind: 'causal-scenario', baseGraphDigest: D('g1'), fixedGraphDigest: D('g1'), baseGraphReceiptSha256: D(3), fixedGraphReceiptSha256: D(4), obligationSetSha256: D(5), worldsBaseClosureSha256: D(6), worldsFixedClosureSha256: D(7) };
  invalid({ provenance: causal }, /Causal MicroWorld claim has invalid graph/);
  invalid({ provenance: { ...causal, fixedGraphDigest: D('g2'), kind: 'causal-composition' } }, /Composition claim lacks its exact observed phase evidence/);
  invalid({ fidelityFloor: 'emulated' }, /Unknown MicroWorld fidelity 'emulated'/);
  invalid({ dimensions: ['value', 'value'] }, /dimensions are invalid or duplicated/);
  invalid({ dimensions: ['vibes'], boundaryRequirements: [{ boundaryId: 'ledger', dimensions: ['vibes'] }] }, /dimensions are invalid or duplicated/);
  invalid({ dimensions: ['value', 'timing'] }, /Claim dimension 'timing' is not assigned to a boundary/);
  invalid({ boundaryRequirements: [{ boundaryId: 'ledger', dimensions: ['value'] }, { boundaryId: 'ledger', dimensions: ['value'] }] }, /duplicate boundary requirements/);
  invalid({ boundaryRequirements: [{ boundaryId: ' ', dimensions: ['value'] }] }, /boundary requirement is empty/);
  invalid({ fixedObservationSha256: BUG }, /distinct SHA-256 buggy and fixed observations/);
  invalid({ realWorldDependencies: [{ id: 'bank', requirement: 'mocked' }] }, /real-world dependencies are invalid/);
  invalid({ realWorldDependencies: [{ id: 'bank', requirement: 'controlled' }, { id: 'bank', requirement: 'live-only' }] }, /real-world dependencies are invalid/);
});

test('behaviour dimensions map losslessly and unknown graph dimensions fail', () => {
  assert.deepEqual(microWorldDimensionsFromBehavior(['value', 'timing', 'value']), ['value', 'timing']);
  assert.throws(() => microWorldDimensionsFromBehavior(['state']), /Unsupported Behavioral Graph dimension 'state'/);
  assert.throws(() => microWorldDimensionsFromBehavior(['value', 'latency']), /Unsupported Behavioral Graph dimension 'latency'/);
  assert.deepEqual(MICRO_WORLD_FIDELITY, ['symbol', 'module', 'process', 'composition', 'hybrid', 'live']);
  assert.ok(MICRO_WORLD_DIMENSIONS.includes('state') && MICRO_WORLD_DIMENSIONS.includes('failure'));
});

test('a complete root candidate certifies and the certificate is bound to the full proof manifest', () => {
  const { kernel, claim, candidate } = fixture(), certificate = kernel.certify(claim, [candidate]);
  assert.match(certificate.certificateId, /^CERTIFICATE-[A-F0-9]{64}$/);
  assert.equal(certificate.claimId, claim.claimId); assert.equal(certificate.selectedFidelity, 'module');
  assert.equal(certificate.worldId, candidate.world.worldId); assert.equal(certificate.sliceId, candidate.slice.sliceId);
  assert.deepEqual(certificate.executionIds, candidate.executions.map(item => item.executionId));
  assert.deepEqual(certificate.capabilityIds, [candidate.capabilities[0].capabilityId]);
  assert.equal(certificate.repetitionPolicyId, candidate.repetitionPolicy.policyId); assert.equal(certificate.parityId, null);
  assert.equal(certificate.proofManifestSha256, microWorldProofManifestDigest(claim, candidate));
  assert.match(certificate.keyId, /^MWK-[A-F0-9]{24}$/); assert.equal(certificate.evidenceScope, undefined);
  assert.deepEqual(certificate.attempts, [{ fidelity: 'module', accepted: true, gaps: [] }]);
  const other = new MicroWorldKernel(randomBytes(32)), otherClaim = other.claim(claimInput());
  assert.notEqual(other.certify(otherClaim, [candidateFor(other, otherClaim)]).keyId, certificate.keyId);
});

test('certificate verification rejects tampering and any change to the persisted manifest', () => {
  const { kernel, claim, candidate } = fixture(), certificate = kernel.certify(claim, [candidate]);
  assert.doesNotThrow(() => kernel.verifyCertification(claim, [candidate], certificate));
  assert.throws(() => kernel.verifyCertification(claim, [candidate], { ...certificate, selectedFidelity: 'live' }), /CERTIFICATE receipt failed/);
  assert.throws(() => new MicroWorldKernel(randomBytes(32)).verifyCertification(claim, [candidate], certificate), /not host-authentic/);
  // Same claim, a different but valid sample set: the old certificate no longer matches.
  const resampled = candidateFor(kernel, claim, { tag: 'rerun' });
  assert.throws(() => kernel.verifyCertification(claim, [resampled], certificate), /does not match the complete persisted proof manifest/);
});

test('the fidelity floor and real-world dependencies raise the minimum certifiable fidelity', () => {
  const below = fixture({ fidelityFloor: 'process' });
  assert.throws(() => below.kernel.certify(below.claim, [below.candidate]), /module: Claim requires at least 'process' fidelity/);
  const controlled = fixture({ realWorldDependencies: [{ id: 'bank', requirement: 'controlled' }] });
  assert.throws(() => controlled.kernel.certify(controlled.claim, [controlled.candidate]), /Claim requires at least 'hybrid' fidelity/);
  const hybrid = candidateFor(controlled.kernel, controlled.claim, { fidelity: 'hybrid' });
  assert.equal(controlled.kernel.certify(controlled.claim, [hybrid]).selectedFidelity, 'hybrid');
  const live = fixture({ realWorldDependencies: [{ id: 'bank', requirement: 'live-only' }], fidelityFloor: 'symbol' }, { fidelity: 'hybrid' });
  assert.throws(() => live.kernel.certify(live.claim, [live.candidate]), /Claim requires at least 'live' fidelity/);
});

test('a simulator cannot certify with more fidelity than its semantic basis or coordinates support', () => {
  const refused = (options, pattern, claimPatch) => { const f = fixture(claimPatch, options); assert.throws(() => f.kernel.certify(f.claim, [f.candidate]), pattern); };
  refused({ semanticBasis: 'schema-only' }, /Boundary 'ledger' uses inferred or schema-only semantics/);
  refused({ semanticBasis: 'model-inferred' }, /Boundary 'ledger' uses inferred or schema-only semantics/);
  refused({ capability: { fidelity: 'live' } }, /Capability 'ledger' belongs to a different fidelity/);
  refused({ world: { fidelity: 'live' } }, /World and slice coordinates do not match/);
  refused({ world: { sealedEgress: false } }, /does not mediate and seal undeclared boundary egress/);
  refused({ capability: { dimensions: ['timing'] } }, /Boundary 'ledger' lacks 'value' capability/);
  refused({ slice: { includedBoundaryIds: ['clock'] } }, /Required boundary 'ledger' is absent from the slice/);
  refused({ slice: { rootBasis: null } }, /Root slice lacks an authenticated closed-slice or complete-world basis/);
  refused({ policy: { basis: 'snapshot-deterministic', minimumSamples: { before: 2, after: 2, counterfactual: 2 }, resetEvidenceSha256: D('reset') } }, /Snapshot determinism is unavailable/);
  const impact = { kind: 'behavior-impact', sourceKey: 'refunds', graphDigest: D('graph'), impactCertificateSha256: D('impact'), universeReceiptSha256: D('universe'), obligationSetSha256: D('obligations') };
  refused({ slice: { rootBasis: 'closed-static-slice', rootBasisEvidenceSha256: D('other') } }, /Root static-slice basis does not match the graph-bound impact certificate/, { provenance: impact });
  const bound = fixture({ provenance: impact }, { slice: { rootBasis: 'closed-static-slice', rootBasisEvidenceSha256: D('impact') } });
  assert.equal(bound.kernel.certify(bound.claim, [bound.candidate]).selectedFidelity, 'module');
});

test('executions must prove the frozen buggy to fixed to buggy flip inside the declared world', () => {
  const refused = (options, pattern) => { const f = fixture(undefined, options); assert.throws(() => f.kernel.certify(f.claim, [f.candidate]), pattern); };
  refused({ samples: { before: [sample('b0', FIX)], after: [sample('f0', FIX), sample('f1', FIX)], counterfactual: [sample('c0', BUG)] } }, /do not prove the frozen buggy→fixed→buggy flip/);
  refused({ samples: { before: [sample('b0', BUG)], after: [sample('f0', FIX), sample('f1', FIX)], counterfactual: [sample('c0', BUG, { stateSha256: D('leaked') })] } }, /Counterfactual did not restore the exact normalized base observation/);
  refused({ samples: { before: [sample('b0', BUG)], after: [sample('f0', FIX), sample('f1', FIX, { boundaryTranscriptSha256: D('drift') })], counterfactual: [sample('c0', BUG)] } }, /after execution is nondeterministic/);
  refused({ samples: { before: [sample('b0', BUG)], after: [sample('f0', FIX)], counterfactual: [sample('c0', BUG)] } }, /after execution is nondeterministic or lacks policy-required host observations/);
  refused({ samples: { before: [sample('same', BUG)], after: [sample('f0', FIX), sample('f1', FIX)], counterfactual: [sample('same', BUG)] } }, /reuse a host sample or attempt identity/);
  refused({ executions: { before: { escapedBoundaryIds: ['clock'] } } }, /before execution escaped declared boundaries: clock/);
  refused({ executions: { after: { observedBoundaryIds: ['ledger', 'mailer'] } } }, /after observed undeclared boundary 'mailer'/);
  refused({ executions: { counterfactual: { observedBoundaryIds: [] } } }, /counterfactual did not observe required boundary 'ledger'/);
  refused({ executions: { after: { sourceDigest: D('source-base'), patchDigest: D('patch-none') } } }, /Fix execution does not identify a distinct patched source coordinate/);
  refused({ executions: { counterfactual: { sourceDigest: D('source-other') } } }, /Base, fix, and counterfactual coordinates are not matched/);
  refused({ executions: { before: { seed: 'seed-8' } } }, /before execution does not match the frozen world coordinate/);
  refused({ executions: { after: { claimId: 'CLAIM-OTHER' } } }, /after execution targets a different claim, world, or slice/);
  refused({ policy: { coordinateSha256: D('elsewhere') } }, /Repetition policy belongs to a different claim\/world coordinate/);
  const two = fixture(); const { executions } = two.candidate;
  assert.throws(() => two.kernel.certify(two.claim, [{ ...two.candidate, executions: [executions[0], executions[1]] }]), /exactly one before, after, and counterfactual execution/);
  assert.throws(() => two.kernel.certify(two.claim, [{ ...two.candidate, executions: [executions[0], executions[1], executions[1]] }]), /exactly one before, after, and counterfactual execution/);
});

test('repetition policy receipts are validated for schedule and reset basis', () => {
  const invalid = (policy, pattern) => { const f = fixture(undefined, { policy }); assert.throws(() => f.kernel.certify(f.claim, [f.candidate]), pattern); };
  invalid({ minimumSamples: { before: 1, after: 1, counterfactual: 1 } }, /invalid minimum sample schedule/);
  invalid({ basis: 'eventually-consistent' }, /repetition policy is invalid/);
  invalid({ resetEvidenceSha256: D('reset') }, /invalid reset basis/);
  invalid({ observedReplay: { scope: 'recorded-attempts-only' } }, /Deterministic repetition cannot carry an observational evidence scope/);
  invalid({ basis: 'fresh-owner-observed', resetEvidenceSha256: D('reset') }, /Observed repetition lacks exact, unique raw executions/);
});

test('an observed composition certifies only as recorded attempts bound to its phase evidence', () => {
  const kernel = new MicroWorldKernel(key);
  const attempts = ['b0', 'f0', 'f1', 'c0'].map(tag => ({ attemptId: `attempt-composition-${tag}`, recordSha256: D(`record-${tag}`), stateOwnerSha256: D(`owner-${tag}`) }));
  const observedReplay = { scope: 'recorded-attempts-only', projectionSha256: D('projection'), initializationContractSha256: D('init'), attempts };
  const phaseReplaySha256 = microWorldObservedReplayDigest(observedReplay);
  const provenance = { kind: 'causal-composition', baseGraphDigest: D('g1'), fixedGraphDigest: D('g2'), baseGraphReceiptSha256: D(3), fixedGraphReceiptSha256: D(4), obligationSetSha256: D(5), worldsBaseClosureSha256: D(6), worldsFixedClosureSha256: D(7), phaseReplaySha256 };
  const policy = { basis: 'fresh-owner-observed', resetEvidenceSha256: phaseReplaySha256, observedReplay };
  const claim = kernel.claim(claimInput({ provenance }));
  const candidate = candidateFor(kernel, claim, { fidelity: 'composition', policy });
  const certificate = kernel.certify(claim, [candidate]);
  assert.equal(certificate.selectedFidelity, 'composition'); assert.equal(certificate.evidenceScope, 'recorded-attempts-only');
  // Observation cannot certify below composition, nor with a different phase record, nor unbound attempts.
  assert.throws(() => kernel.certify(claim, [candidateFor(kernel, claim, { fidelity: 'module', policy })]), /Observed composition repetition cannot certify a lower execution fidelity/);
  const otherClaim = kernel.claim(claimInput({ provenance: { ...provenance, phaseReplaySha256: D('other-phase') } }));
  assert.throws(() => kernel.certify(otherClaim, [candidateFor(kernel, otherClaim, { fidelity: 'composition', policy })]), /exact-fixture composition claim bound to its phase evidence/);
  assert.throws(() => kernel.certify(claim, [candidateFor(kernel, claim, { fidelity: 'composition', policy, tag: 'unbound' })]), /does not bind every execution attempt exactly once/);
  // Deterministic repetition cannot stand in for observed composition evidence.
  assert.throws(() => kernel.certify(claim, [candidateFor(kernel, claim, { fidelity: 'composition' })]), /Composition observation evidence cannot claim deterministic repetition/);
  const duplicated = { ...observedReplay, attempts: [attempts[0], attempts[0], attempts[2], attempts[3]] };
  assert.throws(() => kernel.certify(claim, [candidateFor(kernel, claim, { fidelity: 'composition', policy: { ...policy, observedReplay: duplicated, resetEvidenceSha256: microWorldObservedReplayDigest(duplicated) } })]), /Observed repetition lacks exact, unique raw executions/);
});

test('the fidelity ladder widens only through a parity-linked parent that absorbs its escapes', () => {
  const kernel = new MicroWorldKernel(key), claim = kernel.claim(claimInput());
  const parent = candidateFor(kernel, claim, { executions: { before: { escapedBoundaryIds: ['clock'] } } });
  const child = candidateFor(kernel, claim, { fidelity: 'process', boundaries: ['ledger', 'clock'], parent, tag: 'widened' });
  const certificate = kernel.certify(claim, [child, parent]);
  assert.equal(certificate.selectedFidelity, 'process'); assert.equal(certificate.parityId, child.parentParity.parityId);
  assert.deepEqual(certificate.attempts.map(({ fidelity, accepted }) => ({ fidelity, accepted })), [{ fidelity: 'module', accepted: false }, { fidelity: 'process', accepted: true }]);
  assert.ok(certificate.attempts[0].gaps.some(gap => /escaped declared boundaries: clock/.test(gap)));
  assert.doesNotThrow(() => kernel.verifyCertification(claim, [parent, child], certificate));

  const ladder = (candidates, pattern) => assert.throws(() => kernel.certify(claim, candidates), pattern);
  const { parentParity, ...unlinked } = child;
  ladder([unlinked, parent], /Widened slice lacks parent parity/);
  ladder([child], /Parent slice '.*' is absent/);
  const orphan = candidateFor(kernel, claim, { fidelity: 'process', boundaries: ['ledger', 'clock'], tag: 'orphan' });
  ladder([orphan, parent], /Widened slice must link its closest attempted parent/);
  const unabsorbed = candidateFor(kernel, claim, { fidelity: 'process', parent, tag: 'unabsorbed' });
  ladder([unabsorbed, parent], /Widening did not absorb parent boundary escape 'clock'/);
  const drifted = candidateFor(kernel, claim, { fidelity: 'process', boundaries: ['ledger', 'clock'], parent, tag: 'drifted', samples: { before: [sample('d-b0', BUG, { outsideSliceSha256: D('drift') })], after: [sample('d-f0', FIX), sample('d-f1', FIX)], counterfactual: [sample('d-c0', BUG, { outsideSliceSha256: D('drift') })] } });
  ladder([drifted, parent], /Parent\/child 'before' outside-cone state lacks repeated parity/);
  const rooted = candidateFor(kernel, claim, { fidelity: 'process', boundaries: ['ledger', 'clock'], parent, tag: 'rooted', slice: { rootBasis: 'complete-world', rootBasisEvidenceSha256: D('root') } });
  ladder([rooted, parent], /Widened slice cannot replace parent parity with a root-basis claim/);
  const stray = candidateFor(kernel, claim, { parent: undefined });
  ladder([{ ...stray, parentParity: child.parentParity }], /Root slice carries parity without a parent/);
});

test('candidate sets must be non-empty with unique slices and fidelity levels', () => {
  const { kernel, claim, candidate } = fixture();
  assert.throws(() => kernel.certify(claim, []), /at least one fidelity candidate/);
  assert.throws(() => kernel.certify(claim, [candidate, candidate]), /Duplicate MicroWorld slice/);
  assert.throws(() => kernel.certify(claim, [candidate, candidateFor(kernel, claim, { tag: 'second', world: { seed: 'seed-9' } })]), /duplicate fidelity levels/);
});
