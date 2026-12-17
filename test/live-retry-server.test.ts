import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	LIVE_RETRY_LIMITS,
	type RetryLimits,
	SCENARIO_DEADLINE_MS,
	executeWithRetries,
} from "./live/live-retry.ts";

interface StubServer {
	readonly url: string;
	/** Number of real HTTP requests the server received. */
	readonly hits: () => number;
	close(): Promise<void>;
}

/**
 * Local HTTP server that answers with a scripted status/Retry-After sequence.
 * Proves attempt counts are real upstream requests, with no API key.
 */
async function startStubServer(
	script: Array<{ status: number; retryAfter?: string }>,
): Promise<StubServer> {
	let index = 0;
	let hitCount = 0;
	const server: Server = createServer((_req, res) => {
		hitCount += 1;
		const step = script[Math.min(index, script.length - 1)];
		index += 1;
		if (step === undefined) {
			res.writeHead(500);
			res.end("{}");
			return;
		}
		res.writeHead(step.status, {
			"Content-Type": "application/json",
			...(step.retryAfter !== undefined ? { "Retry-After": step.retryAfter } : {}),
		});
		res.end(JSON.stringify({ ok: step.status === 200 }));
	});

	await new Promise<void>((resolveListen) => {
		server.listen(0, "127.0.0.1", () => resolveListen());
	});
	const { port } = server.address() as AddressInfo;

	return {
		url: `http://127.0.0.1:${String(port)}/chat/completions`,
		hits: () => hitCount,
		close: async () => {
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}

function limits(deadlineAt: number, overrides?: Partial<RetryLimits>): RetryLimits {
	return { ...LIVE_RETRY_LIMITS, deadlineAt, ...overrides };
}

describe("bounded retries against a real local HTTP server", () => {
	const servers: StubServer[] = [];

	afterEach(async () => {
		for (const s of servers.splice(0)) {
			await s.close();
		}
	});

	async function stub(script: Array<{ status: number; retryAfter?: string }>): Promise<StubServer> {
		const server = await startStubServer(script);
		servers.push(server);
		return server;
	}

	function fetchOnce(url: string): Promise<{ status: number; retryAfterRaw: string | null }> {
		return fetch(url, { method: "POST", body: "{}" }).then(async (res) => {
			await res.text();
			return { status: res.status, retryAfterRaw: res.headers.get("retry-after") };
		});
	}

	it("retries 429 then succeeds, counting real upstream requests", async () => {
		const server = await stub([{ status: 429, retryAfter: "0" }, { status: 200 }]);
		const sleeps: number[] = [];
		const result = await executeWithRetries({
			send: () => fetchOnce(server.url),
			now: () => Date.now(),
			sleep: async (ms) => {
				sleeps.push(ms);
			},
			random: () => 0.5,
			limits: limits(Date.now() + SCENARIO_DEADLINE_MS),
		});

		expect(result.kind).toBe("passed");
		expect(server.hits()).toBe(2);
		expect(sleeps).toEqual([0]); // honored Retry-After: 0
	});

	it("retries 503 then succeeds", async () => {
		const server = await stub([{ status: 503 }, { status: 200 }]);
		const result = await executeWithRetries({
			send: () => fetchOnce(server.url),
			now: () => Date.now(),
			sleep: async () => {},
			random: () => 0.5,
			limits: limits(Date.now() + SCENARIO_DEADLINE_MS, { jitterRatio: 0 }),
		});

		expect(result.kind).toBe("passed");
		expect(server.hits()).toBe(2);
	});

	it("does not retry a 401 from the server", async () => {
		const server = await stub([{ status: 401 }, { status: 200 }]);
		const result = await executeWithRetries({
			send: () => fetchOnce(server.url),
			now: () => Date.now(),
			sleep: async () => {},
			random: () => 0.5,
			limits: limits(Date.now() + SCENARIO_DEADLINE_MS),
		});

		expect(result.kind).toBe("failed");
		expect(server.hits()).toBe(1);
	});

	it("exhausts the attempt budget with real requests", async () => {
		const server = await stub([{ status: 429 }]);
		const result = await executeWithRetries({
			send: () => fetchOnce(server.url),
			now: () => Date.now(),
			sleep: async () => {},
			random: () => 0.5,
			limits: limits(Date.now() + SCENARIO_DEADLINE_MS, { maxAttempts: 5 }),
		});

		expect(result.kind).toBe("provider_blocked");
		expect(server.hits()).toBe(5);
		expect(result.attempts.map((a) => a.status)).toEqual([429, 429, 429, 429, 429]);
	});

	it("keeps the retried requests within the configured concurrency ceiling", async () => {
		// A tiny gate mirroring the proxy: at most one logical request at a time.
		let inFlight = 0;
		let peak = 0;
		const server = await stub([{ status: 429, retryAfter: "0" }, { status: 200 }]);

		const result = await executeWithRetries({
			send: async () => {
				inFlight += 1;
				peak = Math.max(peak, inFlight);
				try {
					return await fetchOnce(server.url);
				} finally {
					inFlight -= 1;
				}
			},
			now: () => Date.now(),
			sleep: async () => {},
			random: () => 0.5,
			limits: limits(Date.now() + SCENARIO_DEADLINE_MS),
		});

		expect(result.kind).toBe("passed");
		expect(peak).toBe(1);
		expect(server.hits()).toBe(2);
	});

	it("stops when Retry-After exceeds the remaining budget", async () => {
		const server = await stub([{ status: 429, retryAfter: "600" }]);
		const result = await executeWithRetries({
			send: () => fetchOnce(server.url),
			now: () => Date.now(),
			sleep: async () => {},
			random: () => 0.5,
			limits: limits(Date.now() + 60_000), // only one minute left
		});

		expect(result.kind).toBe("provider_blocked");
		expect(result.stopReason).toMatch(/Retry-After/i);
		expect(server.hits()).toBe(1);
	});
});
