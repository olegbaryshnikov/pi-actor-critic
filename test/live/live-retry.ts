// -----------------------------------------------------------------------------
// Single bounded retry policy for the opt-in live verification harness.
//
// Exactly ONE layer retries: the loopback proxy in front of the provider. Pi's
// agent-level and provider-level retries are disabled for live runs so attempts
// cannot multiply (previously proxy x3 and agent x1 could produce six attempts).
//
// Only explicit transient responses are retried: HTTP 429, 502, 503 and 504.
// Authentication, permission, invalid-model and invalid-request failures are
// surfaced immediately. A local timeout or aborted fetch is NEVER replayed,
// because it does not prove the remote generation has finished.
// -----------------------------------------------------------------------------

/** Statuses that indicate a transient provider condition worth one more attempt. */
export const RETRYABLE_STATUSES: readonly number[] = [429, 502, 503, 504];

export function isRetryableStatus(status: number): boolean {
	return RETRYABLE_STATUSES.includes(status);
}

export interface RetryLimits {
	/** Total attempts per logical request, including the first one. */
	readonly maxAttempts: number;
	/** First backoff step; later steps double from here. */
	readonly baseDelayMs: number;
	/** Hard ceiling for any single backoff wait. */
	readonly maxDelayMs: number;
	/** Absolute epoch ms by which the whole scenario must be finished. */
	readonly deadlineAt: number;
	/** Jitter band as a fraction of the computed delay (0.25 = +/-25%). */
	readonly jitterRatio: number;
}

export const LIVE_RETRY_LIMITS: Omit<RetryLimits, "deadlineAt"> = {
	maxAttempts: 5,
	baseDelayMs: 5_000,
	maxDelayMs: 60_000,
	jitterRatio: 0.25,
};

/** Whole-scenario budget: request execution plus every retry wait. */
export const SCENARIO_DEADLINE_MS = 5 * 60_000;

export type RetryOutcomeKind = "passed" | "provider_blocked" | "transport_inconclusive" | "failed";

export interface RetryAttemptRecord {
	readonly attempt: number;
	/** HTTP status, or undefined when the attempt never produced a response. */
	readonly status: number | undefined;
	/** Why this attempt did not settle the request, when it did not. */
	readonly reason?: string | undefined;
	/** Wait applied before the next attempt; 0 on the final attempt. */
	readonly retryDelayMs: number;
}

export interface RetryResult {
	readonly kind: RetryOutcomeKind;
	/** Human-readable, sanitized explanation of why retrying stopped. */
	readonly stopReason: string;
	readonly attempts: readonly RetryAttemptRecord[];
	/** The last HTTP status seen, if any attempt produced a response. */
	readonly lastStatus: number | undefined;
}

/**
 * Parse a `Retry-After` header value into milliseconds.
 *
 * Accepts both documented forms: a non-negative integer number of seconds and
 * an HTTP-date. Returns undefined when the value is missing or malformed so the
 * caller can fall back to exponential backoff.
 */
export function parseRetryAfterMs(
	raw: string | null | undefined,
	nowMs: number,
): number | undefined {
	if (raw === null || raw === undefined) {
		return undefined;
	}
	const value = raw.trim();
	if (value.length === 0) {
		return undefined;
	}

	// delta-seconds
	if (/^\d+$/.test(value)) {
		const seconds = Number(value);
		if (!Number.isFinite(seconds)) {
			return undefined;
		}
		return seconds * 1000;
	}

	// HTTP-date. Require a month name so numeric-only garbage ("-5") is not
	// silently accepted by Date.parse as a date.
	const looksLikeHttpDate = /[A-Za-z]{3}/.test(value);
	if (!looksLikeHttpDate) {
		return undefined;
	}
	const parsed = Date.parse(value);
	if (!Number.isNaN(parsed)) {
		return Math.max(0, parsed - nowMs);
	}

	return undefined;
}

/**
 * Exponential backoff with jitter.
 *
 * `attempt` is 1-based for the attempt that just failed, so the first wait is
 * around `baseDelayMs`. The jittered value is clamped to `maxDelayMs`.
 */
export function computeBackoffMs(
	attempt: number,
	limits: Pick<RetryLimits, "baseDelayMs" | "maxDelayMs" | "jitterRatio">,
	random: () => number,
): number {
	const step = Math.max(1, attempt);
	const raw = limits.baseDelayMs * 2 ** (step - 1);
	const band = Math.min(0.9, Math.max(0, limits.jitterRatio));
	const jittered = raw * (1 - band + 2 * band * random());
	return Math.min(limits.maxDelayMs, Math.round(jittered));
}

export interface RetryDecision {
	readonly action: "retry" | "stop";
	readonly kind: RetryOutcomeKind;
	readonly delayMs: number;
	readonly reason: string;
}

export interface RetryDecisionInput {
	/** Attempts already made, including the one being judged. */
	readonly attemptsMade: number;
	/** HTTP status of the attempt being judged; undefined means no response. */
	readonly status: number | undefined;
	/** Raw `Retry-After` header, when present. */
	readonly retryAfterRaw?: string | null | undefined;
	readonly nowMs: number;
	readonly limits: RetryLimits;
	readonly random: () => number;
	/** Set when the attempt failed without a response (timeout/abort/reset). */
	readonly transportFailure?: string | undefined;
}

/**
 * Decide what to do after a single attempt.
 *
 * Order matters:
 * 1. A transport failure (timeout/abort) is never replayed -> inconclusive.
 * 2. Non-transient statuses stop immediately -> failed.
 * 3. Attempt budget exhaustion -> provider_blocked for transient statuses.
 * 4. A `Retry-After` beyond the remaining budget stops rather than retrying
 *    earlier than the provider asked -> provider_blocked.
 */
export function decideRetry(input: RetryDecisionInput): RetryDecision {
	const { attemptsMade, status, limits, nowMs, random } = input;
	const remainingMs = limits.deadlineAt - nowMs;

	if (input.transportFailure !== undefined) {
		return {
			action: "stop",
			kind: "transport_inconclusive",
			delayMs: 0,
			reason: `Transport failure (${input.transportFailure}); not replayed because remote completion is unknown.`,
		};
	}

	if (status !== undefined && !isRetryableStatus(status)) {
		const retryableNote = isRetryableStatus(status) ? "" : "non-retryable status";
		return {
			action: "stop",
			kind: "failed",
			delayMs: 0,
			reason: `HTTP ${String(status)} (${retryableNote}).`,
		};
	}

	if (attemptsMade >= limits.maxAttempts) {
		return {
			action: "stop",
			kind: "provider_blocked",
			delayMs: 0,
			reason: `Provider still returning HTTP ${String(status ?? "n/a")} after ${String(attemptsMade)} of ${String(limits.maxAttempts)} allowed attempts.`,
		};
	}

	if (remainingMs <= 0) {
		return {
			action: "stop",
			kind: "provider_blocked",
			delayMs: 0,
			reason: `Scenario deadline reached after ${String(attemptsMade)} attempt(s).`,
		};
	}

	const retryAfterMs = parseRetryAfterMs(input.retryAfterRaw, nowMs);
	if (retryAfterMs !== undefined) {
		if (retryAfterMs > remainingMs) {
			return {
				action: "stop",
				kind: "provider_blocked",
				delayMs: 0,
				reason: `Provider asked for ${String(Math.ceil(retryAfterMs / 1000))}s via Retry-After but only ${String(Math.max(0, Math.floor(remainingMs / 1000)))}s of the scenario budget remains.`,
			};
		}
		return {
			action: "retry",
			kind: "provider_blocked",
			delayMs: retryAfterMs,
			reason: `HTTP ${String(status)} with Retry-After; honoring ${String(Math.ceil(retryAfterMs / 1000))}s.`,
		};
	}

	const delayMs = computeBackoffMs(attemptsMade, limits, random);
	if (delayMs >= remainingMs) {
		return {
			action: "stop",
			kind: "provider_blocked",
			delayMs: 0,
			reason: `Next backoff of ${String(Math.ceil(delayMs / 1000))}s exceeds the ${String(Math.max(0, Math.floor(remainingMs / 1000)))}s remaining in the scenario budget.`,
		};
	}

	return {
		action: "retry",
		kind: "provider_blocked",
		delayMs,
		reason: `HTTP ${String(status)} (transient); exponential backoff ${String(Math.round(delayMs / 100) / 10)}s.`,
	};
}

export interface AttemptResponse {
	/** HTTP status when a response was received. */
	readonly status: number | undefined;
	/** Transport failure description when no response was completed. */
	readonly transportFailure?: string | undefined;
	readonly retryAfterRaw?: string | null | undefined;
}

export interface RetryExecutorDeps {
	/** Performs exactly one upstream attempt. */
	readonly send: () => Promise<AttemptResponse>;
	/** Epoch milliseconds; injectable for deterministic tests. */
	readonly now: () => number;
	/** Abortable wait; injectable so tests never sleep through backoff. */
	readonly sleep: (ms: number, signal?: AbortSignal | undefined) => Promise<void>;
	readonly random: () => number;
	readonly limits: RetryLimits;
	readonly signal?: AbortSignal | undefined;
}

export interface RetryLoopResult {
	readonly kind: RetryOutcomeKind;
	readonly stopReason: string;
	readonly attempts: readonly RetryAttemptRecord[];
	readonly lastStatus: number | undefined;
	readonly lastResponse: AttemptResponse | undefined;
}

/**
 * Run one logical request under the bounded retry policy.
 *
 * Every attempt is recorded, including ones answered with 429, so callers can
 * count real upstream attempts against their request budget.
 */
export async function executeWithRetries(deps: RetryExecutorDeps): Promise<RetryLoopResult> {
	const attempts: RetryAttemptRecord[] = [];
	let lastResponse: AttemptResponse | undefined;

	for (let attempt = 1; attempt <= deps.limits.maxAttempts; attempt += 1) {
		if (deps.signal?.aborted === true) {
			return {
				kind: "provider_blocked",
				stopReason: "Cancelled before an attempt could be made.",
				attempts,
				lastStatus: lastResponse?.status,
				lastResponse,
			};
		}

		let response: AttemptResponse;
		try {
			response = await deps.send();
		} catch (error) {
			response = {
				status: undefined,
				transportFailure: error instanceof Error ? error.message : String(error),
			};
		}
		lastResponse = response;

		// A completed non-retryable response settles the logical request. Only
		// transient statuses and transport failures fall through to the policy.
		if (response.status !== undefined && !isRetryableStatus(response.status)) {
			const passed = response.status >= 200 && response.status < 300;
			attempts.push({
				attempt,
				status: response.status,
				...(passed ? {} : { reason: `HTTP ${String(response.status)} (non-retryable).` }),
				retryDelayMs: 0,
			});
			return {
				kind: passed ? "passed" : "failed",
				stopReason: passed
					? "Completed."
					: `HTTP ${String(response.status)} is not a transient status; not retried.`,
				attempts,
				lastStatus: response.status,
				lastResponse,
			};
		}

		const decision = decideRetry({
			attemptsMade: attempt,
			status: response.status,
			retryAfterRaw: response.retryAfterRaw,
			transportFailure: response.transportFailure,
			nowMs: deps.now(),
			limits: deps.limits,
			random: deps.random,
		});

		if (decision.action === "stop") {
			attempts.push({
				attempt,
				status: response.status,
				reason: response.transportFailure ?? decision.reason,
				retryDelayMs: 0,
			});
			return {
				kind: decision.kind,
				stopReason: decision.reason,
				attempts,
				lastStatus: response.status,
				lastResponse,
			};
		}

		attempts.push({
			attempt,
			status: response.status,
			reason: decision.reason,
			retryDelayMs: decision.delayMs,
		});

		try {
			await deps.sleep(decision.delayMs, deps.signal);
		} catch {
			return {
				kind: "provider_blocked",
				stopReason: "Retry wait cancelled.",
				attempts,
				lastStatus: response.status,
				lastResponse,
			};
		}
	}

	const last = attempts[attempts.length - 1];
	return {
		kind: "provider_blocked",
		stopReason: `Exhausted ${String(deps.limits.maxAttempts)} attempts.`,
		attempts,
		lastStatus: last?.status,
		lastResponse,
	};
}

/** Abortable sleep helper used by the live proxy. */
export function abortableSleep(ms: number, signal?: AbortSignal | undefined): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted === true) {
			reject(new Error("aborted"));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
