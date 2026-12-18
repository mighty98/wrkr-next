import { createHash } from "node:crypto"

/**
 * An in-memory model for the wrkr's isolated communications boundary.
 * It performs no network I/O and therefore cannot deliver outside the world.
 */
export class CommunicationsWorld {
	#worldId
	#now
	#sequence = 0
	#messages = []
	#faults = new Map()

	constructor({ worldId, now = 0 }) {
		if (!worldId?.trim()) throw new Error("worldId is required.")
		this.#worldId = worldId
		this.#now = now
	}

	mailbox(alias) {
		return `${safeAlias(alias)}.${shortHash(this.#worldId)}@pw.invalid`
	}

	phone(alias) {
		const digits = Number.parseInt(shortHash(`${this.#worldId}:${alias}`), 16)
		return `+1202555${String(100 + (digits % 100)).padStart(4, "0")}`
	}

	setFault({ channel, recipient, outcome, delayMs = 0, callbacks = 1 }) {
		assertChannel(channel)
		if (!["delivered", "rejected", "bounced", "expired"].includes(outcome)) {
			throw new Error(`Unsupported communication outcome '${outcome}'.`)
		}
		if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
			throw new Error("delayMs must be a non-negative integer.")
		}
		if (!Number.isSafeInteger(callbacks) || callbacks < 0) {
			throw new Error("callbacks must be a non-negative integer.")
		}
		this.#faults.set(`${channel}:${recipient}`, {
			outcome,
			delayMs,
			callbacks,
		})
	}

	sendEmail({ from, to, subject, text = "", html = "", headers = {} }) {
		return this.#send("email", {
			from,
			to,
			subject,
			text,
			html,
			headers: { ...headers },
		})
	}

	sendSms({ from, to, text }) {
		return this.#send("sms", { from, to, text })
	}

	injectInbound({ channel, from, to, text, subject }) {
		assertChannel(channel)
		return this.#record({
			channel,
			direction: "inbound",
			from,
			to,
			text,
			...(subject ? { subject } : {}),
			status: "received",
			availableAt: this.#now,
			callbacksRemaining: 0,
		})
	}

	advance(milliseconds) {
		if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
			throw new Error("advance requires a non-negative integer.")
		}
		this.#now += milliseconds
		for (const message of this.#messages) {
			if (
				message.status === "pending" &&
				message.availableAt <= this.#now
			) {
				message.status = message.scheduledOutcome
			}
		}
	}

	messages({ channel, recipient, direction } = {}) {
		return this.#messages
			.filter(
				message =>
					(!channel || message.channel === channel) &&
					(!recipient || message.to === recipient) &&
					(!direction || message.direction === direction),
			)
			.map(message => structuredClone(message))
	}

	extractOtp({ channel, recipient, pattern = /\b(\d{6})\b/u }) {
		const messages = this.messages({ channel, recipient }).reverse()
		for (const message of messages) {
			const match = pattern.exec(message.text ?? "")
			if (match) return match[1] ?? match[0]
		}
		throw new Error(`No OTP matched for ${channel} recipient '${recipient}'.`)
	}

	#send(channel, payload) {
		assertChannel(channel)
		const fault = this.#faults.get(`${channel}:${payload.to}`) ?? {
			outcome: "delivered",
			delayMs: 0,
			callbacks: 1,
		}
		return this.#record({
			channel,
			direction: "outbound",
			...payload,
			status: fault.delayMs === 0 ? fault.outcome : "pending",
			scheduledOutcome: fault.outcome,
			availableAt: this.#now + fault.delayMs,
			callbacksRemaining: fault.callbacks,
		})
	}

	#record(message) {
		const stored = {
			id: `${this.#worldId}:${++this.#sequence}`,
			worldId: this.#worldId,
			createdAt: this.#now,
			...message,
		}
		this.#messages.push(stored)
		return structuredClone(stored)
	}
}

function assertChannel(channel) {
	if (channel !== "email" && channel !== "sms") {
		throw new Error(`Unsupported communication channel '${channel}'.`)
	}
}

function safeAlias(value) {
	const result = String(value)
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-|-$/gu, "")
	if (!result) throw new Error("Communication alias is empty.")
	return result
}

function shortHash(value) {
	return createHash("sha256").update(value).digest("hex").slice(0, 8)
}
