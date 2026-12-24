import assert from "node:assert/strict"
import test from "node:test"
import {
	FIDELITY,
	WORLD_API_VERSION,
	compileWorldSpec,
} from "../src/core/kernel.mjs"

const digest = `sha256:${"a".repeat(64)}`

function spec() {
	return {
		apiVersion: WORLD_API_VERSION,
		kind: "WorldSpec",
		metadata: { name: "invite-flow" },
		target: {
			workload: "example-product",
			workloadPackDigest: digest,
			revisions: { baseline: "main-sha", candidate: "branch-sha" },
		},
		isolationClass: "tenant-separated",
		components: [
			{
				id: "web",
				provides: ["ui.invite"],
				requiresCapabilities: ["api.invite"],
			},
			{
				id: "api",
				provides: ["api.invite"],
				requiresCapabilities: ["communication.email"],
			},
			{ id: "unrelated-worker", provides: ["jobs.unrelated"] },
		],
		boundaries: [
			{
				id: "email",
				provides: ["communication.email"],
				fidelity: FIDELITY.STATEFUL_SIMULATOR,
			},
		],
		claims: [
			{
				id: "invite-delivered",
				requiresCapabilities: ["ui.invite"],
				minimumBoundaryFidelity: {
					email: FIDELITY.STATEFUL_SIMULATOR,
				},
			},
		],
	}
}

test("compiler selects the claim dependency closure and omits the universe", () => {
	const plan = compileWorldSpec(spec())
	assert.deepEqual(
		plan.components.map(component => component.id),
		["api", "web"],
	)
	assert.deepEqual(
		plan.boundaries.map(boundary => boundary.id),
		["email"],
	)
	assert.deepEqual(plan.revisions, {
		baseline: "main-sha",
		candidate: "branch-sha",
	})
	assert.equal(plan.publicEgress, false)
})

test("the same spec always produces the same immutable plan", () => {
	const first = compileWorldSpec(spec())
	const second = compileWorldSpec(spec())
	assert.equal(first.digest, second.digest)
	assert.throws(() => first.components.push({}), TypeError)
})

test("claim fidelity rejects a weaker boundary", () => {
	const input = spec()
	input.boundaries[0].fidelity = FIDELITY.CONTRACT_MOCK
	assert.throws(
		() => compileWorldSpec(input),
		/requires 'email' fidelity 'stateful-simulator'/u,
	)
})

