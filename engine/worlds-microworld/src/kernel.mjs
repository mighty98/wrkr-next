import { createHash, createHmac, timingSafeEqual } from "node:crypto";
export const MICRO_WORLD_FIDELITY = ["symbol", "module", "process", "composition", "hybrid", "live"];
export const MICRO_WORLD_BEHAVIOR_DIMENSIONS = ["value", "shape", "presence", "cardinality", "identity", "authority", "error", "timing", "ordering", "side-effect", "lifecycle"];
export const MICRO_WORLD_DIMENSIONS = [...MICRO_WORLD_BEHAVIOR_DIMENSIONS, "state", "failure"];
const allowedSemanticBasis = new Set(["owned-executable-contract", "differential-cassette", "live-observation"]);
const digestPattern = /^[a-f0-9]{64}$/u;
/** Lossless adapter from Behavioral Graph delta dimensions. Unknown or newly
 * added graph dimensions fail instead of disappearing at the simulator seam. */
export function microWorldDimensionsFromBehavior(dimensions) {
    const mapped = dimensions.map((dimension) => {
        if (!MICRO_WORLD_BEHAVIOR_DIMENSIONS.includes(dimension))
            throw new Error(`Unsupported Behavioral Graph dimension '${dimension}'.`);
        return dimension;
    });
    return [...new Set(mapped)];
}
/** Host-owned honesty kernel and receipt ABI. It seals and verifies facts emitted
 * by adapters, but deliberately does not execute or infer adapter semantics. */
export class MicroWorldKernel {
    #key;
    #keyId;
    constructor(key) {
        if (key.byteLength < 32)
            throw new Error("MicroWorld host key must contain at least 32 bytes.");
        this.#key = Buffer.from(key);
        this.#keyId = `MWK-${sha256(this.#key.toString("base64")).slice(0, 24).toUpperCase()}`;
    }
    claim(input) { return this.seal("CLAIM", "claimId", input); }
    verifyClaimReceipt(claim) { this.verify("CLAIM", "claimId", claim); validateClaim(claim); }
    capability(input) { return this.seal("CAPABILITY", "capabilityId", input); }
    world(input) { return this.seal("WORLD", "worldId", input); }
    slice(input) { return this.seal("SLICE", "sliceId", input); }
    execution(input) { return this.seal("EXECUTION", "executionId", input); }
    parity(input) { return this.seal("PARITY", "parityId", input); }
    repetitionPolicy(input) { return this.seal("REPETITION", "policyId", input); }
    certify(claim, candidates) {
        this.verify("CLAIM", "claimId", claim);
        validateClaim(claim);
        if (!candidates.length)
            throw new Error("MicroWorld certification requires at least one fidelity candidate.");
        const bySlice = new Map();
        for (const candidate of candidates) {
            this.verifyCandidateReceipts(candidate);
            if (bySlice.has(candidate.slice.sliceId))
                throw new Error(`Duplicate MicroWorld slice '${candidate.slice.sliceId}'.`);
            bySlice.set(candidate.slice.sliceId, candidate);
        }
        const ordered = [...candidates].sort((left, right) => fidelityIndex(left.slice.fidelity) - fidelityIndex(right.slice.fidelity));
        if (new Set(ordered.map(({ slice }) => slice.fidelity)).size !== ordered.length)
            throw new Error("MicroWorld candidates contain duplicate fidelity levels.");
        const floor = requiredFidelity(claim), attempts = [];
        for (const candidate of ordered) {
            const gaps = fidelityIndex(candidate.slice.fidelity) < fidelityIndex(floor)
                ? [`Claim requires at least '${floor}' fidelity.`]
                : this.candidateGaps(claim, candidate, bySlice);
            attempts.push({ fidelity: candidate.slice.fidelity, accepted: gaps.length === 0, gaps });
            if (gaps.length)
                continue;
            const executionIds = phases(candidate.executions).map(({ executionId }) => executionId);
            const proofManifestSha256 = microWorldProofManifestDigest(claim, candidate);
            return this.seal("CERTIFICATE", "certificateId", {
                claimId: claim.claimId, selectedFidelity: candidate.slice.fidelity, worldId: candidate.world.worldId,
                sliceId: candidate.slice.sliceId, executionIds, capabilityIds: candidate.capabilities.map(({ capabilityId }) => capabilityId).sort(),
                repetitionPolicyId: candidate.repetitionPolicy.policyId, parityId: candidate.parentParity?.parityId ?? null, proofManifestSha256, keyId: this.#keyId, attempts,
                ...(candidate.repetitionPolicy.basis === "fresh-owner-observed" ? { evidenceScope: "recorded-attempts-only" } : {}),
            });
        }
        const detail = attempts.flatMap(({ fidelity, gaps }) => gaps.map((gap) => `${fidelity}: ${gap}`)).join(" | ");
        throw new Error(`No MicroWorld fidelity can certify the claim. ${detail}`);
    }
    verifyCertification(claim, candidates, certificate) {
        this.verify("CERTIFICATE", "certificateId", certificate);
        const expected = this.certify(claim, candidates);
        if (canonical(expected) !== canonical(certificate))
            throw new Error("MicroWorld certificate does not match the complete persisted proof manifest.");
    }
    candidateGaps(claim, candidate, candidates) {
        const gaps = [], { world, slice } = candidate;
        if (candidate.repetitionPolicy.basis === "snapshot-deterministic")
            gaps.push("Snapshot determinism is unavailable until per-attempt authenticated reset receipts are implemented.");
        if (candidate.repetitionPolicy.basis === "fresh-owner-observed") {
            const replay = candidate.repetitionPolicy.observedReplay;
            if (claim.provenance.kind !== "causal-composition" || claim.scope.kind !== "exact-fixture"
                || claim.provenance.phaseReplaySha256 !== candidate.repetitionPolicy.resetEvidenceSha256)
                gaps.push("Observed repetition requires an exact-fixture composition claim bound to its phase evidence.");
            if (fidelityIndex(slice.fidelity) < fidelityIndex("composition"))
                gaps.push("Observed composition repetition cannot certify a lower execution fidelity.");
            const attempts = candidate.executions.flatMap(execution => execution.samples.map(sample => sample.attemptId));
            if (!sameSet(attempts, replay.attempts.map(attempt => attempt.attemptId)))
                gaps.push("Observed repetition does not bind every execution attempt exactly once.");
        }
        else if (claim.provenance.kind === "causal-composition")
            gaps.push("Composition observation evidence cannot claim deterministic repetition.");
        if (world.fidelity !== slice.fidelity || slice.worldId !== world.worldId)
            gaps.push("World and slice coordinates do not match.");
        if (!world.sealedEgress)
            gaps.push("World does not mediate and seal undeclared boundary egress.");
        const capabilityById = new Map(candidate.capabilities.map((item) => [item.capabilityId, item]));
        if (!sameSet(world.capabilityIds, slice.capabilityIds) || !sameSet(slice.capabilityIds, [...capabilityById.keys()]))
            gaps.push("World, slice, and supplied capability sets do not match.");
        if (new Set(candidate.capabilities.map(({ boundaryId }) => boundaryId)).size !== candidate.capabilities.length)
            gaps.push("A slice cannot assign multiple semantic capabilities to one boundary.");
        const included = new Set(slice.includedBoundaryIds);
        for (const capability of candidate.capabilities) {
            if (capability.fidelity !== slice.fidelity)
                gaps.push(`Capability '${capability.boundaryId}' belongs to a different fidelity.`);
            if (!included.has(capability.boundaryId))
                gaps.push(`Capability '${capability.boundaryId}' is outside the declared slice.`);
            if (!allowedSemanticBasis.has(capability.semanticBasis))
                gaps.push(`Boundary '${capability.boundaryId}' uses inferred or schema-only semantics.`);
        }
        for (const requirement of claim.boundaryRequirements) {
            if (!included.has(requirement.boundaryId)) {
                gaps.push(`Required boundary '${requirement.boundaryId}' is absent from the slice.`);
                continue;
            }
            const matching = candidate.capabilities.filter(({ boundaryId }) => boundaryId === requirement.boundaryId);
            if (matching.length !== 1) {
                gaps.push(`Required boundary '${requirement.boundaryId}' needs exactly one capability.`);
                continue;
            }
            for (const dimension of requirement.dimensions)
                if (!matching[0].dimensions.includes(dimension))
                    gaps.push(`Boundary '${requirement.boundaryId}' lacks '${dimension}' capability.`);
        }
        let executions = null;
        try {
            executions = phaseRecord(candidate.executions);
        }
        catch (error) {
            gaps.push(message(error));
        }
        if (executions) {
            gaps.push(...executionGaps(claim, world, slice, executions, capabilityById, candidate.repetitionPolicy));
            const samples = candidate.executions.flatMap(({ samples }) => samples);
            if (new Set(samples.map(({ sampleId }) => sampleId)).size !== samples.length || new Set(samples.map(({ attemptId }) => attemptId)).size !== samples.length)
                gaps.push("Execution samples reuse a host sample or attempt identity.");
        }
        const closestLower = [...candidates.values()]
            .filter(({ slice: other }) => fidelityIndex(other.fidelity) >= fidelityIndex(requiredFidelity(claim)) && fidelityIndex(other.fidelity) < fidelityIndex(slice.fidelity))
            .sort((left, right) => fidelityIndex(right.slice.fidelity) - fidelityIndex(left.slice.fidelity))[0];
        if (closestLower && slice.parentSliceId !== closestLower.slice.sliceId)
            gaps.push(`Widened slice must link its closest attempted parent '${closestLower.slice.sliceId}'.`);
        if (slice.parentSliceId) {
            const parent = candidates.get(slice.parentSliceId);
            if (!parent)
                gaps.push(`Parent slice '${slice.parentSliceId}' is absent.`);
            else if (!candidate.parentParity)
                gaps.push("Widened slice lacks parent parity.");
            else if (executions)
                gaps.push(...this.parityGaps(candidate.parentParity, parent, candidate, executions));
            if (slice.rootBasis || slice.rootBasisEvidenceSha256)
                gaps.push("Widened slice cannot replace parent parity with a root-basis claim.");
        }
        else {
            if (candidate.parentParity)
                gaps.push("Root slice carries parity without a parent.");
            if (!slice.rootBasis || !slice.rootBasisEvidenceSha256)
                gaps.push("Root slice lacks an authenticated closed-slice or complete-world basis.");
            if (claim.provenance.kind === "behavior-impact" && slice.rootBasis === "closed-static-slice" && slice.rootBasisEvidenceSha256 !== claim.provenance.impactCertificateSha256)
                gaps.push("Root static-slice basis does not match the graph-bound impact certificate.");
        }
        return unique(gaps);
    }
    parityGaps(parity, parent, child, childExecutions) {
        const gaps = [];
        if (parity.parentSliceId !== parent.slice.sliceId || parity.childSliceId !== child.slice.sliceId)
            return ["Parent parity links different slices."];
        if (fidelityIndex(parent.slice.fidelity) >= fidelityIndex(child.slice.fidelity))
            gaps.push("Parent parity does not widen fidelity.");
        let parentExecutions;
        try {
            parentExecutions = phaseRecord(parent.executions);
        }
        catch (error) {
            return [message(error)];
        }
        if (parity.phaseExecutions.length !== 3)
            gaps.push("Parent parity must bind all three execution phases.");
        for (const phase of ["before", "after", "counterfactual"]) {
            const binding = parity.phaseExecutions.find((item) => item.phase === phase), p = parentExecutions[phase], c = childExecutions[phase];
            if (!binding || binding.parentExecutionId !== p.executionId || binding.childExecutionId !== c.executionId) {
                gaps.push(`Parent parity does not bind '${phase}' executions.`);
                continue;
            }
            if (!sameExecutionCoordinate(p, c, ["worldId", "sliceId"]))
                gaps.push(`Parent/child '${phase}' execution coordinates do not match.`);
            for (const escaped of p.escapedBoundaryIds)
                if (!child.slice.includedBoundaryIds.includes(escaped) || !c.observedBoundaryIds.includes(escaped))
                    gaps.push(`Widening did not absorb parent boundary escape '${escaped}'.`);
            for (let index = 0; index < p.samples.length; index += 1) {
                const parentSample = p.samples[index], childSample = c.samples[index];
                if (!parentSample || !childSample || parentSample.observationSha256 !== childSample.observationSha256)
                    gaps.push(`Parent/child '${phase}' oracle observations lack repeated parity.`);
                if (!parentSample || !childSample || parentSample.stateSha256 !== childSample.stateSha256)
                    gaps.push(`Parent/child '${phase}' projected state lacks repeated parity.`);
                if (!parentSample || !childSample || parentSample.boundaryTranscriptSha256 !== childSample.boundaryTranscriptSha256)
                    gaps.push(`Parent/child '${phase}' normalized cut-boundary transcript lacks repeated parity.`);
                if (!parentSample || !childSample || parentSample.outsideSliceSha256 !== childSample.outsideSliceSha256)
                    gaps.push(`Parent/child '${phase}' outside-cone state lacks repeated parity.`);
            }
            if (p.samples.length !== c.samples.length)
                gaps.push(`Parent/child '${phase}' repetition counts differ.`);
        }
        return gaps;
    }
    verifyCandidateReceipts(candidate) {
        this.verify("WORLD", "worldId", candidate.world);
        this.verify("SLICE", "sliceId", candidate.slice);
        validateWorld(candidate.world);
        validateSlice(candidate.slice);
        for (const item of candidate.capabilities)
            this.verify("CAPABILITY", "capabilityId", item);
        for (const item of candidate.capabilities)
            validateCapability(item);
        for (const item of candidate.executions) {
            this.verify("EXECUTION", "executionId", item);
            validateExecution(item);
        }
        this.verify("REPETITION", "policyId", candidate.repetitionPolicy);
        validateRepetitionPolicy(candidate.repetitionPolicy);
        if (candidate.parentParity) {
            this.verify("PARITY", "parityId", candidate.parentParity);
            validateParity(candidate.parentParity);
        }
    }
    seal(prefix, idKey, input) {
        const body = { schemaVersion: 1, ...stable(input) }, id = `${prefix}-${sha256(canonical(body)).toUpperCase()}`;
        const identified = { ...body, [idKey]: id }, hostMac = createHmac("sha256", this.#key).update(canonical(identified)).digest("hex");
        return { ...identified, hostMac };
    }
    verify(prefix, idKey, receipt) {
        const item = receipt;
        if (!receipt || receipt.schemaVersion !== 1 || typeof item[idKey] !== "string" || typeof item.hostMac !== "string")
            throw new Error(`Invalid ${prefix.toLowerCase()} receipt.`);
        const { hostMac, [idKey]: actualId, ...body } = item;
        const expectedId = `${prefix}-${sha256(canonical(body)).toUpperCase()}`;
        if (actualId !== expectedId)
            throw new Error(`${prefix} receipt failed content identity verification.`);
        const expectedMac = createHmac("sha256", this.#key).update(canonical({ ...body, [idKey]: actualId })).digest("hex");
        const left = Buffer.from(hostMac, "hex"), right = Buffer.from(expectedMac, "hex");
        if (left.length !== right.length || !timingSafeEqual(left, right))
            throw new Error(`${prefix} receipt is not host-authentic.`);
    }
}
function validateClaim(claim) {
    if (!claim.description.trim() || !claim.dimensions.length || !claim.boundaryRequirements.length)
        throw new Error("MicroWorld claim lacks description, dimensions, or boundary requirements.");
    if (claim.scope.kind === "exact-fixture" ? !digestPattern.test(claim.scope.invocationSha256) : !validFiniteScope(claim.scope))
        throw new Error("MicroWorld claim has an invalid executable input scope.");
    if (claim.provenance.kind === "standalone") {
        if (!digestPattern.test(claim.provenance.evidenceSha256))
            throw new Error("Standalone MicroWorld claim lacks exact evidence identity.");
    }
    else if (claim.provenance.kind === "causal-scenario" || claim.provenance.kind === "causal-process" || claim.provenance.kind === "causal-composition") {
        if (![claim.provenance.baseGraphDigest, claim.provenance.fixedGraphDigest, claim.provenance.baseGraphReceiptSha256, claim.provenance.fixedGraphReceiptSha256, claim.provenance.obligationSetSha256, claim.provenance.worldsBaseClosureSha256, claim.provenance.worldsFixedClosureSha256].every((value) => digestPattern.test(value)) || claim.provenance.baseGraphDigest === claim.provenance.fixedGraphDigest || claim.provenance.worldsBaseClosureSha256 === claim.provenance.worldsFixedClosureSha256)
            throw new Error("Causal MicroWorld claim has invalid graph, obligation, or the wrkr closure provenance.");
        if (claim.provenance.kind === "causal-composition" && !validDigest(claim.provenance.phaseReplaySha256))
            throw new Error("Composition claim lacks its exact observed phase evidence.");
    }
    else if (claim.provenance.kind === "causal-controlled-dependency") {
        if (![claim.provenance.baseGraphDigest, claim.provenance.fixedGraphDigest, claim.provenance.baseGraphReceiptSha256, claim.provenance.fixedGraphReceiptSha256, claim.provenance.obligationSetSha256, claim.provenance.targetExecutionSetSha256, claim.provenance.baseEnumeratorSha256, claim.provenance.fixedEnumeratorSha256, claim.provenance.moduleWorldSha256, claim.provenance.worldsBaseClosureSha256, claim.provenance.worldsFixedClosureSha256].every((value) => digestPattern.test(value)) || claim.provenance.baseGraphDigest === claim.provenance.fixedGraphDigest || claim.provenance.baseEnumeratorSha256 === claim.provenance.fixedEnumeratorSha256 || claim.provenance.worldsBaseClosureSha256 === claim.provenance.worldsFixedClosureSha256 || !["global", "bounded-cone"].includes(claim.provenance.assuranceScope))
            throw new Error("Controlled-dependency MicroWorld claim has invalid graph, domain, obligation, or the wrkr closure provenance.");
    }
    else if (!claim.provenance.sourceKey.trim() || !digestPattern.test(claim.provenance.graphDigest)
        || !digestPattern.test(claim.provenance.impactCertificateSha256) || !digestPattern.test(claim.provenance.universeReceiptSha256)
        || !digestPattern.test(claim.provenance.obligationSetSha256)) {
        throw new Error("Behavior-bound MicroWorld claim has invalid provenance.");
    }
    fidelityIndex(claim.fidelityFloor);
    validateDimensions(claim.dimensions);
    if (!digestPattern.test(claim.buggyObservationSha256) || !digestPattern.test(claim.fixedObservationSha256) || claim.buggyObservationSha256 === claim.fixedObservationSha256)
        throw new Error("MicroWorld claim requires distinct SHA-256 buggy and fixed observations.");
    const covered = new Set();
    for (const requirement of claim.boundaryRequirements) {
        if (!requirement.boundaryId.trim() || !requirement.dimensions.length)
            throw new Error("MicroWorld boundary requirement is empty.");
        validateDimensions(requirement.dimensions);
        for (const dimension of requirement.dimensions)
            covered.add(dimension);
    }
    for (const dimension of claim.dimensions)
        if (!covered.has(dimension))
            throw new Error(`Claim dimension '${dimension}' is not assigned to a boundary.`);
    if (new Set(claim.boundaryRequirements.map(({ boundaryId }) => boundaryId)).size !== claim.boundaryRequirements.length)
        throw new Error("MicroWorld claim contains duplicate boundary requirements.");
    if (new Set(claim.realWorldDependencies.map(({ id }) => id)).size !== claim.realWorldDependencies.length || claim.realWorldDependencies.some(({ id, requirement }) => !id.trim() || !["controlled", "live-only"].includes(requirement)))
        throw new Error("MicroWorld real-world dependencies are invalid or duplicated.");
}
function validateWorld(world) {
    fidelityIndex(world.fidelity);
    if (!world.capabilityIds.every(nonempty) || new Set(world.capabilityIds).size !== world.capabilityIds.length || !world.seed.trim() || ![world.fixtureDigest, world.scheduleDigest, world.toolchainDigest].every(validDigest))
        throw new Error("MicroWorld world receipt contains invalid coordinates or capabilities.");
}
function validateSlice(slice) {
    fidelityIndex(slice.fidelity);
    if (!slice.worldId.trim() || !slice.includedBoundaryIds.length || !slice.includedBoundaryIds.every(nonempty) || new Set(slice.includedBoundaryIds).size !== slice.includedBoundaryIds.length || !slice.capabilityIds.every(nonempty) || new Set(slice.capabilityIds).size !== slice.capabilityIds.length || (slice.parentSliceId !== null && !slice.parentSliceId.trim())
        || (slice.rootBasis !== null && !["closed-static-slice", "complete-world"].includes(slice.rootBasis)) || (slice.rootBasisEvidenceSha256 !== null && !validDigest(slice.rootBasisEvidenceSha256)))
        throw new Error("MicroWorld slice receipt is incomplete or duplicated.");
}
function validateCapability(capability) {
    fidelityIndex(capability.fidelity);
    validateDimensions(capability.dimensions);
    if (!capability.boundaryId.trim() || !capability.adapterId.trim() || !capability.adapterVersion.trim() || !validDigest(capability.evidenceSha256) || !["owned-executable-contract", "differential-cassette", "live-observation", "schema-only", "model-inferred"].includes(capability.semanticBasis))
        throw new Error("MicroWorld boundary capability receipt is invalid.");
}
function validateExecution(execution) {
    if (!["before", "after", "counterfactual"].includes(execution.phase) || !execution.claimId.trim() || !execution.worldId.trim() || !execution.sliceId.trim() || !execution.seed.trim()
        || ![execution.sourceDigest, execution.patchDigest, execution.fixtureDigest, execution.scheduleDigest, execution.toolchainDigest].every(validDigest)
        || !execution.observedBoundaryIds.every(nonempty) || new Set(execution.observedBoundaryIds).size !== execution.observedBoundaryIds.length
        || !execution.escapedBoundaryIds.every(nonempty) || new Set(execution.escapedBoundaryIds).size !== execution.escapedBoundaryIds.length || !Array.isArray(execution.samples))
        throw new Error("MicroWorld execution receipt is invalid.");
}
function validateParity(parity) {
    if (!parity.parentSliceId.trim() || !parity.childSliceId.trim() || parity.parentSliceId === parity.childSliceId || !Array.isArray(parity.phaseExecutions))
        throw new Error("MicroWorld parity receipt is invalid.");
}
function validateRepetitionPolicy(policy) {
    if (!validDigest(policy.coordinateSha256) || !["closed-deterministic", "snapshot-deterministic", "fresh-owner-observed"].includes(policy.basis))
        throw new Error("MicroWorld repetition policy is invalid.");
    const exact = policy.basis !== "snapshot-deterministic" ? { before: 1, after: 2, counterfactual: 1 } : { before: 2, after: 2, counterfactual: 2 };
    if (canonical(policy.minimumSamples) !== canonical(exact))
        throw new Error("MicroWorld repetition policy has an invalid minimum sample schedule.");
    if (policy.basis !== "closed-deterministic" ? !policy.resetEvidenceSha256 || !validDigest(policy.resetEvidenceSha256) : policy.resetEvidenceSha256 !== null)
        throw new Error("MicroWorld repetition policy has an invalid reset basis.");
    const replay = policy.observedReplay;
    if (policy.basis !== "fresh-owner-observed") {
        if (replay !== undefined)
            throw new Error("Deterministic repetition cannot carry an observational evidence scope.");
    }
    else if (!replay || replay.scope !== "recorded-attempts-only" || !validDigest(replay.projectionSha256) || !validDigest(replay.initializationContractSha256)
        || !Array.isArray(replay.attempts) || replay.attempts.length !== 4
        || replay.attempts.some(attempt => !nonempty(attempt.attemptId) || !validDigest(attempt.recordSha256) || !validDigest(attempt.stateOwnerSha256))
        || new Set(replay.attempts.map(attempt => attempt.attemptId)).size !== 4
        || new Set(replay.attempts.map(attempt => attempt.recordSha256)).size !== 4
        || new Set(replay.attempts.map(attempt => attempt.stateOwnerSha256)).size !== 4
        || policy.resetEvidenceSha256 !== microWorldObservedReplayDigest(replay))
        throw new Error("Observed repetition lacks exact, unique raw executions and fresh state-owner evidence.");
}
function executionGaps(claim, world, slice, items, capabilities, policy) {
    const gaps = [], { before, after, counterfactual } = items;
    if (policy.coordinateSha256 !== microWorldRepetitionCoordinate(claim, world, slice))
        gaps.push("Repetition policy belongs to a different claim/world coordinate.");
    for (const execution of [before, after, counterfactual]) {
        if (execution.claimId !== claim.claimId || execution.worldId !== world.worldId || execution.sliceId !== slice.sliceId)
            gaps.push(`${execution.phase} execution targets a different claim, world, or slice.`);
        if (execution.fixtureDigest !== world.fixtureDigest || execution.seed !== world.seed || execution.scheduleDigest !== world.scheduleDigest || execution.toolchainDigest !== world.toolchainDigest)
            gaps.push(`${execution.phase} execution does not match the frozen world coordinate.`);
        if (execution.escapedBoundaryIds.length)
            gaps.push(`${execution.phase} execution escaped declared boundaries: ${execution.escapedBoundaryIds.join(", ")}.`);
        for (const boundary of execution.observedBoundaryIds)
            if (!slice.includedBoundaryIds.includes(boundary) || ![...capabilities.values()].some((item) => item.boundaryId === boundary))
                gaps.push(`${execution.phase} observed undeclared boundary '${boundary}'.`);
        for (const requirement of claim.boundaryRequirements)
            if (!execution.observedBoundaryIds.includes(requirement.boundaryId))
                gaps.push(`${execution.phase} did not observe required boundary '${requirement.boundaryId}'.`);
        if (claim.scope.kind === "finite-domain")
            gaps.push(...finiteDomainPhaseGaps(claim.scope, execution, policy));
        else if (policy.basis === "fresh-owner-observed") {
            const expected = execution.phase === "after" ? claim.fixedObservationSha256 : claim.buggyObservationSha256;
            if (execution.samples.length !== policy.minimumSamples[execution.phase] || execution.samples.some(sample => !validSample(sample, false) || sample.observationSha256 !== expected))
                gaps.push(`${execution.phase} observed execution lacks its exact sample count or frozen predicate result.`);
        }
        else if (execution.samples.length < policy.minimumSamples[execution.phase] || execution.samples.some((sample) => !validSample(sample, false)) || execution.samples.some((sample) => sampleCoordinate(sample) !== sampleCoordinate(execution.samples[0])))
            gaps.push(`${execution.phase} execution is nondeterministic or lacks policy-required host observations.`);
    }
    if (policy.basis === "closed-deterministic" && claim.scope.kind === "exact-fixture") {
        const baseSamples = [...before.samples, ...counterfactual.samples];
        if (baseSamples.length < 2 || baseSamples.some((sample) => sampleCoordinate(sample) !== sampleCoordinate(baseSamples[0])))
            gaps.push("Closed deterministic base coordinate lacks repeated B0/B1 parity.");
    }
    if (!sameExecutionCoordinate(before, after, ["sourceDigest", "patchDigest"]) || !sameExecutionCoordinate(before, counterfactual, []))
        gaps.push("Base, fix, and counterfactual coordinates are not matched.");
    if (before.sourceDigest === after.sourceDigest || before.patchDigest === after.patchDigest)
        gaps.push("Fix execution does not identify a distinct patched source coordinate.");
    if (claim.scope.kind === "finite-domain")
        gaps.push(...finiteDomainParityGaps(claim.scope, before, after, counterfactual));
    else {
        if (before.samples[0]?.observationSha256 !== claim.buggyObservationSha256 || counterfactual.samples[0]?.observationSha256 !== claim.buggyObservationSha256 || after.samples[0]?.observationSha256 !== claim.fixedObservationSha256)
            gaps.push("Before/after/counterfactual observations do not prove the frozen buggy→fixed→buggy flip.");
        if (policy.basis !== "fresh-owner-observed" && before.samples[0] && counterfactual.samples[0] && sampleCoordinate(before.samples[0]) !== sampleCoordinate(counterfactual.samples[0]))
            gaps.push("Counterfactual did not restore the exact normalized base observation, state, and boundary transcript.");
    }
    return gaps;
}
function validFiniteScope(scope) {
    if (!digestPattern.test(scope.domainSha256) || !Number.isInteger(scope.caseCount) || scope.caseCount < 2 || scope.cases.length !== scope.caseCount)
        return false;
    if (new Set(scope.cases.map(({ caseId }) => caseId)).size !== scope.cases.length || new Set(scope.cases.map(({ selectedValueSha256 }) => selectedValueSha256)).size !== scope.cases.length)
        return false;
    return scope.cases.every(({ caseId, selectedValueSha256, buggyObservationSha256, fixedObservationSha256 }) => [caseId, selectedValueSha256, buggyObservationSha256, fixedObservationSha256].every((value) => digestPattern.test(value)) && caseId === selectedValueSha256);
}
function finiteDomainPhaseGaps(scope, execution, policy) {
    const gaps = [], expected = new Set(scope.cases.map(({ caseId }) => caseId)), groups = groupCases(execution.samples);
    if (execution.samples.some((sample) => !validSample(sample, true)))
        gaps.push(`${execution.phase} finite-domain execution contains an invalid or unpartitioned host sample.`);
    if (!sameSet([...groups.keys()], [...expected]))
        gaps.push(`${execution.phase} finite-domain execution does not cover the exact authenticated selector case set.`);
    for (const [caseId, samples] of groups) {
        if (!expected.has(caseId))
            continue;
        if (samples.length < policy.minimumSamples[execution.phase] || samples.some((sample) => sampleCoordinate(sample) !== sampleCoordinate(samples[0])))
            gaps.push(`${execution.phase} selector case '${caseId}' is nondeterministic or lacks policy-required repetitions.`);
    }
    return gaps;
}
function finiteDomainParityGaps(scope, before, after, counterfactual) {
    const gaps = [], beforeCases = groupCases(before.samples), afterCases = groupCases(after.samples), counterCases = groupCases(counterfactual.samples);
    for (const item of scope.cases) {
        const b = beforeCases.get(item.caseId)?.[0], f = afterCases.get(item.caseId)?.[0], c = counterCases.get(item.caseId)?.[0];
        if (!b || !f || !c)
            continue;
        if (b.observationSha256 !== item.buggyObservationSha256 || c.observationSha256 !== item.buggyObservationSha256 || f.observationSha256 !== item.fixedObservationSha256)
            gaps.push(`Selector case '${item.caseId}' does not match its committed buggy→fixed→buggy observations.`);
        if (sampleCoordinate(b) !== sampleCoordinate(c))
            gaps.push(`Selector case '${item.caseId}' counterfactual did not restore its exact base observation, state, and transcript.`);
    }
    return gaps;
}
function groupCases(samples) {
    const groups = new Map();
    for (const sample of samples)
        if (sample.caseId)
            groups.set(sample.caseId, [...(groups.get(sample.caseId) ?? []), sample]);
    return groups;
}
function requiredFidelity(claim) {
    let index = fidelityIndex(claim.fidelityFloor);
    if (claim.realWorldDependencies.some(({ requirement }) => requirement === "controlled"))
        index = Math.max(index, fidelityIndex("hybrid"));
    if (claim.realWorldDependencies.some(({ requirement }) => requirement === "live-only"))
        index = fidelityIndex("live");
    return MICRO_WORLD_FIDELITY[index];
}
function phaseRecord(executions) {
    if (executions.length !== 3 || new Set(executions.map(({ phase }) => phase)).size !== 3)
        throw new Error("Candidate requires exactly one before, after, and counterfactual execution.");
    const find = (phase) => executions.find((item) => item.phase === phase);
    return { before: find("before"), after: find("after"), counterfactual: find("counterfactual") };
}
function phases(executions) { const value = phaseRecord(executions); return [value.before, value.after, value.counterfactual]; }
function sameExecutionCoordinate(left, right, except) {
    const keys = ["claimId", "worldId", "sliceId", "sourceDigest", "patchDigest", "fixtureDigest", "seed", "scheduleDigest", "toolchainDigest"];
    return keys.filter((key) => !except.includes(key)).every((key) => left[key] === right[key]);
}
function validSample(sample, requireCase) { return nonempty(sample.sampleId) && nonempty(sample.attemptId) && [sample.observationSha256, sample.stateSha256, sample.boundaryTranscriptSha256, sample.outsideSliceSha256].every((value) => digestPattern.test(value)) && (requireCase ? typeof sample.caseId === "string" && digestPattern.test(sample.caseId) : sample.caseId === undefined); }
function sampleCoordinate(sample) { return canonical({ observationSha256: sample.observationSha256, stateSha256: sample.stateSha256, boundaryTranscriptSha256: sample.boundaryTranscriptSha256, outsideSliceSha256: sample.outsideSliceSha256 }); }
export function microWorldRepetitionCoordinate(claim, world, slice) { return sha256(canonical({ claimId: claim.claimId, worldId: world.worldId, sliceId: slice.sliceId, fixtureDigest: world.fixtureDigest, seed: world.seed, scheduleDigest: world.scheduleDigest, toolchainDigest: world.toolchainDigest })); }
export function microWorldObservedReplayDigest(replay) { return sha256(canonical(replay)); }
export function microWorldProofManifestDigest(claim, candidate) { return sha256(canonical({ claim, world: candidate.world, slice: candidate.slice, capabilities: [...candidate.capabilities].sort((a, b) => a.capabilityId.localeCompare(b.capabilityId)), executions: phases(candidate.executions), repetitionPolicy: candidate.repetitionPolicy, parentParity: candidate.parentParity })); }
function validDigest(value) { return digestPattern.test(value); }
function nonempty(value) { return typeof value === "string" && Boolean(value.trim()); }
function validateDimensions(values) { if (new Set(values).size !== values.length || values.some((value) => !MICRO_WORLD_DIMENSIONS.includes(value)))
    throw new Error("MicroWorld dimensions are invalid or duplicated."); }
function fidelityIndex(value) { const index = MICRO_WORLD_FIDELITY.indexOf(value); if (index < 0)
    throw new Error(`Unknown MicroWorld fidelity '${value}'.`); return index; }
function sameSet(left, right) { return left.length === right.length && new Set(left).size === left.length && [...left].sort().every((value, index) => value === [...right].sort()[index]); }
function unique(values) { return [...new Set(values)]; }
function message(error) { return error instanceof Error ? error.message : String(error); }
function sha256(value) { return createHash("sha256").update(value).digest("hex"); }
function canonical(value) { return JSON.stringify(stable(value)); }
function stable(value) {
    if (Array.isArray(value))
        return value.map(stable);
    if (value && typeof value === "object")
        return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)]));
    return value;
}
