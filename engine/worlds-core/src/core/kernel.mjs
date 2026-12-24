import { createHash } from "node:crypto"
import { verifyProviderPlan } from "@thewrkr/worlds-contracts/provider-contract"

export const WORLD_API_VERSION = "worlds.dev/v1alpha1"

export const FIDELITY = Object.freeze({
	FUNCTION_FAKE: "function-fake",
	CONTRACT_MOCK: "contract-mock",
	RECORD_REPLAY: "record-replay",
	STATEFUL_SIMULATOR: "stateful-simulator",
	EMULATOR: "emulator",
	REAL_SELF_HOSTED: "real-self-hosted",
	REAL_MANAGED: "real-managed",
})

const fidelityImplications = Object.freeze({
	[FIDELITY.FUNCTION_FAKE]: [FIDELITY.FUNCTION_FAKE],
	[FIDELITY.CONTRACT_MOCK]: [
		FIDELITY.CONTRACT_MOCK,
		FIDELITY.FUNCTION_FAKE,
	],
	[FIDELITY.RECORD_REPLAY]: [
		FIDELITY.RECORD_REPLAY,
		FIDELITY.CONTRACT_MOCK,
		FIDELITY.FUNCTION_FAKE,
	],
	[FIDELITY.STATEFUL_SIMULATOR]: [
		FIDELITY.STATEFUL_SIMULATOR,
		FIDELITY.CONTRACT_MOCK,
		FIDELITY.FUNCTION_FAKE,
	],
	[FIDELITY.EMULATOR]: [
		FIDELITY.EMULATOR,
		FIDELITY.STATEFUL_SIMULATOR,
		FIDELITY.CONTRACT_MOCK,
		FIDELITY.FUNCTION_FAKE,
	],
	[FIDELITY.REAL_SELF_HOSTED]: [
		FIDELITY.REAL_SELF_HOSTED,
		FIDELITY.EMULATOR,
		FIDELITY.STATEFUL_SIMULATOR,
		FIDELITY.CONTRACT_MOCK,
		FIDELITY.FUNCTION_FAKE,
	],
	[FIDELITY.REAL_MANAGED]: [
		FIDELITY.REAL_MANAGED,
		FIDELITY.CONTRACT_MOCK,
		FIDELITY.FUNCTION_FAKE,
	],
})

/**
 * Compile a declarative WorldSpec into an immutable, content-addressed plan.
 * Components provide capabilities and may require other capabilities. Claims are
 * roots. Only their transitive dependency closure enters the plan.
 */
export function compileWorldSpec(input) {
	const spec = structuredClone(input)
	validateSpec(spec)

	const componentByCapability = uniqueCapabilityProviders(
		spec.components,
		"component",
	)
	const boundaryByCapability = uniqueCapabilityProviders(
		spec.boundaries ?? [],
		"boundary",
	)
	const selectedComponents = new Map()
	const selectedBoundaries = new Map()
	const open = spec.claims.flatMap(claim => [
		...claim.requiresCapabilities,
		...[...new Set([...Object.keys(claim.minimumBoundaryFidelity ?? {}), ...Object.keys(claim.requiredProviderOperations ?? {})])]
			.flatMap(id => spec.boundaries?.find(b => b.id === id)?.provides ?? []),
	])
	const visitedCapabilities = new Set()

	while (open.length > 0) {
		const capability = open.shift()
		if (visitedCapabilities.has(capability)) continue
		visitedCapabilities.add(capability)

		const component = componentByCapability.get(capability)
		const boundary = boundaryByCapability.get(capability)
		if (component && boundary) {
			throw new Error(
				`Capability '${capability}' is ambiguous between component '${component.id}' and boundary '${boundary.id}'.`,
			)
		}
		if (!component && !boundary) {
			throw new Error(`No component or boundary provides '${capability}'.`)
		}
		if (component) {
			selectedComponents.set(component.id, component)
			open.push(...(component.requiresCapabilities ?? []))
		}
		if (boundary) { selectedBoundaries.set(boundary.id, boundary); open.push(...(boundary.requiresCapabilities ?? [])); }
	}

	for (const claim of spec.claims) {
		for (const [boundaryId, minimum] of Object.entries(
			claim.minimumBoundaryFidelity ?? {},
		)) {
			const boundary = spec.boundaries?.find(item => item.id === boundaryId)
			if (!boundary) {
				throw new Error(
					`Claim '${claim.id}' requires unknown boundary '${boundaryId}'.`,
				)
			}
			if (!fidelitySatisfies(boundary.fidelity, minimum)) {
				throw new Error(
					`Claim '${claim.id}' requires '${boundaryId}' fidelity '${minimum}', but the world provides '${boundary.fidelity}'.`,
				)
			}
			selectedBoundaries.set(boundary.id, boundary)
		}
	}

	const planWithoutDigest = {
		apiVersion: WORLD_API_VERSION,
		kind: "WorldPlan",
		name: spec.metadata.name,
		workload: spec.target.workload,
		workloadPackDigest: spec.target.workloadPackDigest,
		revisions: normalizeRevisions(spec.target.revisions),
		claims: [...spec.claims]
			.sort((left, right) => left.id.localeCompare(right.id))
			.map(claim => ({
				id: claim.id,
                ...(claim.requiredEvidenceKinds ? {requiredEvidenceKinds: [...claim.requiredEvidenceKinds].sort()} : {}),
				...(claim.requiredProviderOperations ? { requiredProviderOperations: sortRecord(Object.fromEntries(Object.entries(claim.requiredProviderOperations).map(([id, operations]) => [id, [...operations].sort()]))) } : {}),
				requiresCapabilities: [...claim.requiresCapabilities].sort(),
				minimumBoundaryFidelity: sortRecord(
					claim.minimumBoundaryFidelity ?? {},
				),
			})),
		components: [...selectedComponents.values()]
			.sort(byId)
			.map(normalizeProvider),
		boundaries: [...selectedBoundaries.values()]
			.sort(byId)
			.map(normalizeProvider),
		isolationClass: spec.isolationClass,
		publicEgress: spec.publicEgress === true,
	}
	const canonical = canonicalJson(planWithoutDigest)
	return deepFreeze({
		...planWithoutDigest,
		digest: `sha256:${createHash("sha256").update(canonical).digest("hex")}`,
	})
}

export function fidelitySatisfies(actual, minimum) {
	const implied = fidelityImplications[actual]
	if (!implied) throw new Error(`Unknown fidelity '${actual}'.`)
	if (!fidelityImplications[minimum]) {
		throw new Error(`Unknown minimum fidelity '${minimum}'.`)
	}
	return implied.includes(minimum)
}

export function canonicalJson(value) {
	return JSON.stringify(canonicalValue(value))
}

function validateSpec(spec) {
	if (!["trusted-product", "tenant-separated", "untrusted-build", "hostile-code"].includes(spec?.isolationClass)) throw new Error("Unsupported isolationClass");
	if (spec.publicEgress !== undefined && typeof spec.publicEgress !== "boolean") throw new Error("publicEgress must be boolean");
	if (spec?.apiVersion !== WORLD_API_VERSION || spec.kind !== "WorldSpec") {
		throw new Error(
			`WorldSpec must use apiVersion '${WORLD_API_VERSION}' and kind 'WorldSpec'.`,
		)
	}
	requireNonEmpty(spec.metadata?.name, "metadata.name")
	requireNonEmpty(spec.target?.workload, "target.workload")
	requireDigest(spec.target?.workloadPackDigest, "target.workloadPackDigest")
	if (!Array.isArray(spec.components) || spec.components.length === 0) {
		throw new Error("WorldSpec requires at least one component.")
	}
	if (!Array.isArray(spec.claims) || spec.claims.length === 0) {
		throw new Error("WorldSpec requires at least one claim.")
	}
	const ids = new Set();
	for (const provider of [...spec.components, ...(spec.boundaries ?? [])]) {
		if (ids.has(provider.id)) throw new Error("Duplicate provider id"); ids.add(provider.id);
		for (const cap of [...(provider.provides ?? []), ...(provider.requiresCapabilities ?? [])]) requireNonEmpty(cap, "capability");
		requireNonEmpty(provider.id, "provider.id")
		if (!Array.isArray(provider.provides) || provider.provides.length === 0) {
			throw new Error(`Provider '${provider.id}' must declare capabilities.`)
		}
		if (provider.fidelity) fidelitySatisfies(provider.fidelity, provider.fidelity)
		for (const probeName of ["providerCoverageProbe", "providerObservationProbe"]) if (provider[probeName] !== undefined) {
            const probe=provider[probeName];
            if(!provider.providerContract || !provider.componentId || !probe || Object.keys(probe).some(k=>!['argv','timeoutMs'].includes(k)) || probe.timeoutMs!==undefined&&(!Number.isInteger(probe.timeoutMs)||probe.timeoutMs<100||probe.timeoutMs>60000) || !Array.isArray(probe.argv) || !probe.argv.length || probe.argv.length>32 || probe.argv.some(v=>typeof v!=='string'||v.length>8192||v.includes('\0'))) throw new Error('Invalid owned provider coverage or observation probe');
        }
		if (provider.providerContract !== undefined) {
			const contract = verifyProviderPlan(provider.providerContract)
			if (provider.fidelity && !fidelitySatisfies(contract.fidelity, provider.fidelity)) throw new Error(`Boundary '${provider.id}' fidelity exceeds its provider contract`)
		}
	}
	const claimIds = new Set();
	for (const claim of spec.claims) {
		if (claimIds.has(claim.id)) throw new Error("Duplicate claim id"); claimIds.add(claim.id);
		requireNonEmpty(claim.id, "claim.id")
		if (
			!Array.isArray(claim.requiresCapabilities) ||
			claim.requiresCapabilities.length === 0
		) {
			throw new Error(`Claim '${claim.id}' must require capabilities.`)
		}
		if (claim.requiredProviderOperations !== undefined) {
			const requirements = claim.requiredProviderOperations
			if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)) throw new Error('requiredProviderOperations must be a boundary operation map')
			for (const [boundaryId, operations] of Object.entries(requirements)) {
				const boundary = spec.boundaries?.find(item => item.id === boundaryId)
				if (!boundary?.providerContract) throw new Error(`Claim '${claim.id}' requires a provider contract for boundary '${boundaryId}'`)
				if (!Array.isArray(operations) || !operations.length || new Set(operations).size !== operations.length || operations.some(operation => typeof operation !== 'string' || !boundary.providerContract.selectedOperations.includes(operation))) throw new Error(`Claim '${claim.id}' requires an unselected or invalid provider operation for '${boundaryId}'`)
			}
		}
	}
}

function uniqueCapabilityProviders(providers, label) {
	const result = new Map()
	for (const provider of providers) {
		for (const capability of provider.provides) {
			if (result.has(capability)) {
				throw new Error(
					`Two ${label}s provide '${capability}': '${result.get(capability).id}' and '${provider.id}'.`,
				)
			}
			result.set(capability, provider)
		}
	}
	return result
}

function normalizeRevisions(revisions) {
	const baseline = revisions?.baseline
	const candidate = revisions?.candidate
	if (!baseline || !candidate) {
		throw new Error("WorldSpec requires baseline and candidate revisions.")
	}
	return { baseline, candidate }
}

function normalizeProvider(provider) {
	return {
		id: provider.id,
        ...(provider.providerObservationProbe !== undefined ? {providerObservationProbe:structuredClone(provider.providerObservationProbe)} : {}),
        ...(provider.providerCoverageProbe !== undefined ? {providerCoverageProbe:structuredClone(provider.providerCoverageProbe)} : {}),
		...(provider.providerContract !== undefined ? { providerContract: structuredClone(provider.providerContract) } : {}),
        ...(provider.componentId ? {componentId: provider.componentId} : {}),
        ...(provider.destination ? {destination: structuredClone(provider.destination)} : {}),
		provides: [...provider.provides].sort(),
		requiresCapabilities: [...(provider.requiresCapabilities ?? [])].sort(),
		...(provider.fidelity ? { fidelity: provider.fidelity } : {}),
		...(provider.artifactDigest
			? { artifactDigest: provider.artifactDigest }
			: {}),
	}
}

function canonicalValue(value) {
	if (Array.isArray(value)) return value.map(canonicalValue)
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map(key => [key, canonicalValue(value[key])]),
		)
	}
	return value
}

function sortRecord(record) {
	return Object.fromEntries(
		Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
	)
}

function requireNonEmpty(value, field) {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`${field} must be a non-empty string.`)
	}
}

function requireDigest(value, field) {
	if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value)) {
		throw new Error(`${field} must be a sha256 digest.`)
	}
}

function byId(left, right) {
	return left.id.localeCompare(right.id)
}

function deepFreeze(value) {
	if (!value || typeof value !== "object" || Object.isFrozen(value)) return value
	Object.freeze(value)
	for (const child of Object.values(value)) deepFreeze(child)
	return value
}
