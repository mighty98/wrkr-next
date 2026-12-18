import assert from "node:assert/strict"
import test from "node:test"
import { CommunicationsWorld } from "@thewrkr/worlds-boundary/core/communications"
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

test("email and SMS stay isolated by world and use virtual time", () => {
	const first = new CommunicationsWorld({ worldId: "world-a" })
	const second = new CommunicationsWorld({ worldId: "world-b" })
	const email = first.mailbox("Admin User")
	const phone = first.phone("Admin User")
	assert.notEqual(email, second.mailbox("Admin User"))
	assert.notEqual(phone, second.phone("Admin User"))

	first.setFault({
		channel: "email",
		recipient: email,
		outcome: "delivered",
		delayMs: 5_000,
	})
	const pending = first.sendEmail({
		from: "product@pw.invalid",
		to: email,
		subject: "Your code",
		text: "Code 123456 expires soon",
	})
	first.sendSms({ from: "product", to: phone, text: "Code 654321" })
	assert.equal(pending.status, "pending")
	assert.equal(first.extractOtp({ channel: "email", recipient: email }), "123456")
	assert.equal(first.extractOtp({ channel: "sms", recipient: phone }), "654321")
	first.advance(5_000)
	assert.equal(first.messages({ channel: "email" })[0].status, "delivered")
	assert.equal(second.messages().length, 0)
})

test("communications faults model rejection without external delivery", () => {
	const world = new CommunicationsWorld({ worldId: "world-fault" })
	const phone = world.phone("member")
	world.setFault({
		channel: "sms",
		recipient: phone,
		outcome: "rejected",
		callbacks: 0,
	})
	const message = world.sendSms({ from: "product", to: phone, text: "hello" })
	assert.equal(message.status, "rejected")
	assert.equal(message.worldId, "world-fault")
})
