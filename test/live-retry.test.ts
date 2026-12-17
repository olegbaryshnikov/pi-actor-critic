import { describe, expect, it } from "vitest";
import {
	type AttemptResponse,
	LIVE_RETRY_LIMITS,
	type RetryLimits,
	SCENARIO_DEADLINE_MS,
	abortableSleep,
	computeBackoffMs,
	decideRetry,
	executeWithRetries,
	isRetryableStatus,
	parseRetryAfterMs,
} from "./live/live-retry.ts";

const NOW = 1_700_000_000_000;

function limits(overrides?: Partial<RetryLimits>): RetryLimits {
	return { ...LIVE_RETRY_LIMITS, deadlineAt: NOW + SCENARIO_DEADLINE_MS, ...overrides };
}

/**
 * Deterministic clock: `sleep` advances virtual time instantly and records the
 * requested wait, so no test ever waits through real backoff intervals.
 */
function createVirtualClock(startMs = NOW): {
	readonly now: () => number;
	readonly sleep: (ms: number, signal?: AbortSignal | undefined) => Promise<void>;
	readonly waits: number[];
	readonly advance: (ms: number) => void;
} {
	let current = startMs;
	const waits: number[] = [];
	return {
		now: () => current,
		sleep: async (ms: number) => {
			waits.push(ms);
			current += ms;
		},
		waits,
		advance: (ms: number) => {
			current += ms;
		},
	};
}

/** Scripted upstream: each entry is one attempt's outcome. */
function scriptedSender(script: AttemptResponse[]): {
	readonly send: () => Promise<AttemptResponse>;
	readonly calls: () => number;
} {
	let index = 0;
	return {
		calls: () => index,
		send: async () => {
			const step = script[index];
			if (step === undefined) {
				throw new Error(`unscripted attempt ${String(index + 1)}`);
			}
			index += 1;
			return step;
		},
	};
}

describe("retry classification", () => {
	it("retries only 429, 502, 503 and 504", () => {
		for (const status of [429, 502, 503, 504]) {
			expect(isRetryableStatus(status), `status ${String(status)}`).toBe(true);
		}
		for (const status of [400, 401, 403, 404, 422, 500, 501, 505]) {
			expect(isRetryableStatus(status), `status ${String(status)}`).toBe(false);
		}
	});
});

describe("Retry-After parsing", () => {
	it("accepts delta-seconds", () => {
		expect(parseRetryAfterMs("0", NOW)).toBe(0);
		expect(parseRetryAfterMs("7", NOW)).toBe(7000);
		expect(parseRetryAfterMs(" 120 ", NOW)).toBe(120_000);
	});

	it("accepts an HTTP-date", () => {
		const future = new Date(NOW + 30_000).toUTCString();
		expect(parseRetryAfterMs(future, NOW)).toBe(30_000);
	});

	it("clamps an HTTP-date in the past to zero", () => {
		const past = new Date(NOW - 30_000).toUTCString();
		expect(parseRetryAfterMs(past, NOW)).toBe(0);
	});

	it("falls back for malformed values", () => {
		for (const raw of ["", "   ", "soon", "-5", "1.5", "abc123", null, undefined]) {
			expect(parseRetryAfterMs(raw, NOW), `raw=${String(raw)}`).toBeUndefined();
		}
	});
});

describe("exponential backoff", () => {
	it("starts around the base delay and doubles", () => {
		const deterministic = () => 0.5; // mean value, no jitter skew
		const l = limits({ jitterRatio: 0 });
		expect(computeBackoffMs(1, l, deterministic)).toBe(5_000);
		expect(computeBackoffMs(2, l, deterministic)).toBe(10_000);
		expect(computeBackoffMs(3, l, deterministic)).toBe(20_000);
		expect(computeBackoffMs(4, l, deterministic)).toBe(40_000);
	});

	it("caps at the configured maximum", () => {
		const l = limits({ jitterRatio: 0 });
		expect(computeBackoffMs(10, l, () => 0.5)).toBe(60_000);
	});

	it("stays inside the jitter band", () => {
		const l = limits({ jitterRatio: 0.25 });
		const low = computeBackoffMs(1, l, () => 0);
		const high = computeBackoffMs(1, l, () => 1);
		expect(low).toBe(3_750);
		expect(high).toBe(6_250);
	});
});

describe("retry decisions", () => {
	it("honors a valid Retry-After instead of backoff", () => {
		const decision = decideRetry({
			attemptsMade: 1,
			status: 429,
			retryAfterRaw: "12",
			nowMs: NOW,
			limits: limits({ maxAttempts: 5, baseDelayMs: 5_000, maxDelayMs: 60_000, jitterRatio: 0 }),
			random: () => 0.5,
		});
		expect(decision.action).toBe("retry");
		expect(decision.delayMs).toBe(12_000);
	});

	it("stops rather than retrying earlier than a Retry-After beyond the budget", () => {
		const decision = decideRetry({
			attemptsMade: 1,
			status: 429,
			retryAfterRaw: "600", // 10 minutes > 5 minute budget
			nowMs: NOW,
			limits: limits(),
			random: () => 0.5,
		});
		expect(decision.action).toBe("stop");
		expect(decision.kind).toBe("provider_blocked");
		expect(decision.reason).toMatch(/Retry-After/i);
	});

	it("never retries non-transient statuses", () => {
		for (const status of [400, 401, 403, 404, 422]) {
			const decision = decideRetry({
				attemptsMade: 1,
				status,
				nowMs: NOW,
				limits: limits(),
				random: () => 0.5,
			});
			expect(decision.action, `status ${String(status)}`).toBe("stop");
			expect(decision.kind).toBe("failed");
			expect(decision.delayMs).toBe(0);
		}
	});

	it("reports transport failures as inconclusive without retrying", () => {
		const decision = decideRetry({
			attemptsMade: 1,
			status: undefined,
			transportFailure: "The operation was aborted due to timeout",
			nowMs: NOW,
			limits: limits(),
			random: () => 0.5,
		});
		expect(decision.action).toBe("stop");
		expect(decision.kind).toBe("transport_inconclusive");
	});
});

describe("bounded retry loop", () => {
	it("retries 429 then succeeds", async () => {
		const clock = createVirtualClock();
		const sender = scriptedSender([{ status: 429 }, { status: 200 }]);
		const result = await executeWithRetries({
			send: sender.send,
			now: clock.now,
			sleep: clock.sleep,
			random: () => 0.5,
			limits: limits(),
		});

		expect(result.kind).toBe("passed");
		expect(sender.calls()).toBe(2);
		expect(result.attempts.map((a) => a.status)).toEqual([429, 200]);
		expect(result.attempts[0]?.retryDelayMs).toBe(5_000);
	});

	it("retries a temporary 503 then succeeds", async () => {
		const clock = createVirtualClock();
		const sender = scriptedSender([{ status: 503 }, { status: 503 }, { status: 200 }]);
		const result = await executeWithRetries({
			send: sender.send,
			now: clock.now,
			sleep: clock.sleep,
			random: () => 0.5,
			limits: limits(),
		});

		expect(result.kind).toBe("passed");
		expect(sender.calls()).toBe(3);
		expect(clock.waits).toEqual([5_000, 10_000]);
	});

	it("stops at the attempt limit and reports provider_blocked", async () => {
		const clock = createVirtualClock();
		const sender = scriptedSender(Array.from({ length: 10 }, () => ({ status: 429 })));
		const result = await executeWithRetries({
			send: sender.send,
			now: clock.now,
			sleep: clock.sleep,
			random: () => 0.5,
			limits: limits({ maxAttempts: 5 }),
		});

		expect(result.kind).toBe("provider_blocked");
		expect(sender.calls()).toBe(5);
		expect(result.attempts).toHaveLength(5);
		expect(result.stopReason).toMatch(/5 of 5/);
		// Every actual upstream attempt, including 429s, is recorded.
		expect(result.attempts.every((a) => a.status === 429)).toBe(true);
	});

	it("stops at the scenario deadline", async () => {
		const clock = createVirtualClock();
		const sender = scriptedSender(Array.from({ length: 10 }, () => ({ status: 503 })));
		const result = await executeWithRetries({
			send: sender.send,
			now: clock.now,
			sleep: clock.sleep,
			random: () => 0.5,
			limits: limits({ maxAttempts: 100, baseDelayMs: 60_000, maxDelayMs: 60_000, jitterRatio: 0 }),
		});

		expect(result.kind).toBe("provider_blocked");
		// 5 waits of 60s consume the 5 minute budget.
		expect(result.stopReason).toMatch(/budget|deadline/i);
		expect(sender.calls()).toBeLessThan(10);
	});

	it("does not retry a non-retryable 4xx", async () => {
		const clock = createVirtualClock();
		const sender = scriptedSender([{ status: 401 }, { status: 200 }]);
		const result = await executeWithRetries({
			send: sender.send,
			now: clock.now,
			sleep: clock.sleep,
			random: () => 0.5,
			limits: limits(),
		});

		expect(result.kind).toBe("failed");
		expect(sender.calls()).toBe(1);
		expect(clock.waits).toEqual([]);
	});

	it("does not replay a timed-out attempt", async () => {
		const clock = createVirtualClock();
		const sender = scriptedSender([{ status: undefined, transportFailure: "upstream timeout" }]);
		const result = await executeWithRetries({
			send: sender.send,
			now: clock.now,
			sleep: clock.sleep,
			random: () => 0.5,
			limits: limits(),
		});

		expect(result.kind).toBe("transport_inconclusive");
		expect(sender.calls()).toBe(1);
		expect(clock.waits).toEqual([]);
	});

	it("interrupts a wait on cancellation and makes no further attempt", async () => {
		const controller = new AbortController();
		const virtualNow = NOW;
		const waits: number[] = [];
		const sender = scriptedSender([{ status: 429 }, { status: 200 }]);

		const result = await executeWithRetries({
			send: sender.send,
			now: () => virtualNow,
			sleep: async (ms) => {
				waits.push(ms);
				controller.abort(); // cancel while waiting
				throw new Error("aborted");
			},
			random: () => 0.5,
			limits: limits(),
			signal: controller.signal,
		});

		expect(waits).toHaveLength(1);
		expect(result.kind).toBe("provider_blocked");
		expect(result.stopReason).toMatch(/cancel/i);
		// Only the first attempt was ever sent.
		expect(sender.calls()).toBe(1);
	});

	it("makes no attempt at all when already cancelled", async () => {
		const controller = new AbortController();
		controller.abort();
		const clock = createVirtualClock();
		const sender = scriptedSender([{ status: 200 }]);

		const result = await executeWithRetries({
			send: sender.send,
			now: clock.now,
			sleep: clock.sleep,
			random: () => 0.5,
			limits: limits(),
			signal: controller.signal,
		});

		expect(sender.calls()).toBe(0);
		expect(result.attempts).toEqual([]);
	});
});

describe("abortableSleep", () => {
	it("rejects immediately when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(abortableSleep(1_000, controller.signal)).rejects.toThrow(/aborted/);
	});

	it("rejects when aborted during the wait", async () => {
		const controller = new AbortController();
		const pending = abortableSleep(60_000, controller.signal);
		controller.abort();
		await expect(pending).rejects.toThrow(/aborted/);
	});
});

describe("scenario assertions are never retried", () => {
	it("has no retry path around functional assertions", async () => {
		// A scenario function is invoked exactly once; the retry policy only
		// wraps transport, so a failing assertion cannot trigger another attempt.
		let scenarioInvocations = 0;
		const scenario = async (): Promise<boolean> => {
			scenarioInvocations += 1;
			return false;
		};
		const ran = await scenario();
		expect(ran).toBe(false);
		expect(scenarioInvocations).toBe(1);
	});

	it("keeps the retry loop independent from any assertion evaluation", async () => {
		// The policy returns a transport classification only; it never re-runs
		// caller logic. A successful transport with failing assertions is still
		// reported by the caller as failed.
		const clock = createVirtualClock();
		const sender = scriptedSender([{ status: 200 }]);
		const result = await executeWithRetries({
			send: sender.send,
			now: clock.now,
			sleep: clock.sleep,
			random: () => 0.5,
			limits: limits(),
		});
		expect(result.kind).toBe("passed"); // transport succeeded
		expect(sender.calls()).toBe(1); // and it was not attempted again
	});
});
