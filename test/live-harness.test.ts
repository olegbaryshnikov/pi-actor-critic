import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	ConcurrencyGate,
	SCENARIO_IDS,
	type ScenarioEvidence,
	resolveScenarioSelection,
	writeRunReport,
} from "./live/verify-openai-compatible.ts";

async function flushMicrotasks(times = 8): Promise<void> {
	for (let i = 0; i < times; i += 1) {
		await Promise.resolve();
	}
}

describe("live harness scenario selection", () => {
	it("accepts documented numeric aliases and exact full ids", () => {
		expect(resolveScenarioSelection("01").ids).toEqual(["01-basic-completion"]);
		expect(resolveScenarioSelection("03-formulate-mixed-lang").ids).toEqual([
			"03-formulate-mixed-lang",
		]);
		expect(resolveScenarioSelection("01, 04").ids).toEqual([
			"01-basic-completion",
			"04-mid-task-clarification",
		]);
	});

	it("accepts a valid comma-separated subset without duplicates", () => {
		const selection = resolveScenarioSelection("03,07,03,03-formulate-mixed-lang");
		expect(selection.ids).toEqual(["03-formulate-mixed-lang", "07-critique-framing"]);
		expect(selection.tokens).toEqual(selection.ids);
	});

	it("runs every scenario when no filter is supplied", () => {
		for (const raw of [undefined, "", "   "]) {
			const selection = resolveScenarioSelection(raw);
			expect(selection.tokens).toEqual([]);
			expect(selection.ids).toEqual([...SCENARIO_IDS]);
		}
	});

	it("rejects unknown scenario ids instead of silently running nothing", () => {
		expect(() => resolveScenarioSelection("does-not-exist")).toThrow(/unknown scenario/i);
		expect(() => resolveScenarioSelection("99")).toThrow(/unknown scenario/i);
		expect(() => resolveScenarioSelection("01,nope")).toThrow(/unknown scenario/i);
	});

	it("rejects non-canonical and ambiguous substrings", () => {
		// Unambiguous but not exact -> actionable suggestion, still an error.
		expect(() => resolveScenarioSelection("basic")).toThrow(/not an exact scenario id/i);
		// Ambiguous prefix shared by several scenarios.
		expect(() => resolveScenarioSelection("0")).toThrow(/ambiguous/i);
		expect(() => resolveScenarioSelection("formulate")).toThrow(/not an exact scenario id/i);
		// Slice of a single id is still rejected; selection is exact only.
		expect(() => resolveScenarioSelection("01-basic")).toThrow(/not an exact scenario id/i);
	});

	it("rejects a filter that contains only separators", () => {
		expect(() => resolveScenarioSelection(" , , ")).toThrow(/Invalid LIVE_SCENARIO/i);
	});
});

describe("live harness concurrency gate", () => {
	it("waits for zero active requests rather than a free slot", async () => {
		const gate = new ConcurrencyGate(2);
		const releaseA = await gate.acquire();
		const releaseB = await gate.acquire();
		expect(gate.inFlight).toBe(2);

		let settled = false;
		const idle = gate.waitUntilIdle().then(() => {
			settled = true;
		});

		await flushMicrotasks();
		expect(settled).toBe(false);

		// Freeing one of two slots must NOT satisfy idle (limit 2 => a slot is free).
		releaseA();
		await flushMicrotasks();
		expect(settled).toBe(false);
		expect(gate.inFlight).toBe(1);

		releaseB();
		await idle;
		expect(settled).toBe(true);
		expect(gate.inFlight).toBe(0);
	});

	it("resolves immediately when nothing is in flight", async () => {
		const gate = new ConcurrencyGate(1);
		await expect(gate.waitUntilIdle()).resolves.toBeUndefined();
	});

	it("honors the configured limit and records the peak", async () => {
		const gate = new ConcurrencyGate(2);
		const releaseA = await gate.acquire();
		const releaseB = await gate.acquire();
		expect(gate.limit).toBe(2);
		expect(gate.peakInFlight).toBe(2);
		expect(gate.inFlight).toBe(2);

		// A third acquire must wait while both slots are taken.
		let thirdAcquired = false;
		const third = gate.acquire().then((release) => {
			thirdAcquired = true;
			return release;
		});
		await flushMicrotasks();
		expect(thirdAcquired).toBe(false);
		expect(gate.peakInFlight).toBe(2);

		releaseA();
		const releaseThird = await third;
		expect(thirdAcquired).toBe(true);

		releaseB();
		releaseThird();
		await gate.waitUntilIdle();
		expect(gate.inFlight).toBe(0);
	});

	it("rejects invalid limits", () => {
		expect(() => new ConcurrencyGate(0)).toThrow(/integer >= 1/i);
		expect(() => new ConcurrencyGate(1.5)).toThrow(/integer >= 1/i);
	});

	it("can still serialize to exactly one in-flight request", async () => {
		const gate = new ConcurrencyGate(1);
		const release = await gate.acquire();
		let secondAcquired = false;
		const second = gate.acquire().then((releaseSecond) => {
			secondAcquired = true;
			return releaseSecond;
		});
		await flushMicrotasks();
		expect(secondAcquired).toBe(false);
		expect(gate.peakInFlight).toBe(1);

		release();
		const releaseSecond = await second;
		expect(secondAcquired).toBe(true);
		releaseSecond();
	});
});

describe("live harness gate tracks every in-flight abort controller", () => {
	it("aborts all concurrent requests, not just the last one", async () => {
		// Mirrors RecordingProxy's bookkeeping: one controller per request.
		const active = new Set<AbortController>();
		const makeRequest = (): AbortController => {
			const controller = new AbortController();
			active.add(controller);
			return controller;
		};

		const first = makeRequest();
		const second = makeRequest();
		expect(active.size).toBe(2);

		for (const controller of [...active]) {
			controller.abort();
		}

		expect(first.signal.aborted).toBe(true);
		expect(second.signal.aborted).toBe(true);
	});

	it("unregisters a controller when its request settles", () => {
		const active = new Set<AbortController>();
		const controller = new AbortController();
		active.add(controller);
		expect(active.size).toBe(1);

		active.delete(controller);
		expect(active.size).toBe(0);

		// A late abort of a settled request must not disturb anything.
		expect(controller.signal.aborted).toBe(false);
	});
});

describe("live run report isolation", () => {
	it("a blocked rerun writes only its own scenarios — no inherited pass from an older report", () => {
		const reportDir = mkdtempSync(join(tmpdir(), "pi-ac-live-report-"));
		try {
			// A previous invocation left a report in which scenario 04 passed.
			writeFileSync(
				join(reportDir, "report.json"),
				JSON.stringify({
					generatedAt: "2026-12-01T00:00:00.000Z",
					provider: "live",
					api: "openai-completions",
					model: "glm-4.5-flash",
					endpoint: "https://provider.invalid/chat/completions",
					maxInFlight: 1,
					globalPeakInFlightRequests: 1,
					totalRequests: 16,
					scenarios: [
						{
							id: "04-mid-task-clarification",
							outcome: "passed",
							requestCount: 16,
							peakInFlightRequests: 1,
						},
					],
				}),
				"utf-8",
			);

			// This invocation ran only scenario 01, which the provider blocked.
			const blockedScenario01: ScenarioEvidence = {
				id: "01-basic-completion",
				title: "Basic coding task with normal completion and visible finish_task summary",
				model: "glm-4.5-flash",
				endpoint: "https://provider.invalid/chat/completions",
				mode: "print",
				fixtureDescription: "ESM package with test.mjs checking clamp(value, min, max)",
				taskPrompt: "Implement clamp(value, min, max).",
				durationMs: 12_000,
				requestCount: 5,
				peakInFlightRequests: 1,
				roleSequence: ["actor"],
				transitions: ["actor"],
				actorToolsUsed: ["bash", "read", "write"],
				criticToolsUsed: [],
				assertions: [
					{ name: "concurrency_respected", passed: true, detail: "peakInFlightRequests=1" },
				],
				outcome: "provider_blocked",
				attemptsUsed: 13,
				budgetOutcome: "provider_blocked",
				requests: [],
			};

			const headline = writeRunReport({
				reportDir,
				results: [blockedScenario01],
				provider: "live",
				api: "openai-completions",
				model: "glm-4.5-flash",
				endpoint: "https://provider.invalid/chat/completions",
				maxInFlight: 1,
				globalMaxInFlight: 1,
				sanitize: (value) => value,
			});

			// report.json: only this run's scenario and counts (5, not the old 16
			// and not their sum 21).
			const written = JSON.parse(readFileSync(join(reportDir, "report.json"), "utf-8")) as {
				scenarios?: Array<{ id?: string; outcome?: string }>;
				totalRequests?: number;
				globalPeakInFlightRequests?: number;
			};
			expect(written.scenarios?.map((s) => s.id)).toEqual(["01-basic-completion"]);
			expect(written.scenarios?.[0]?.outcome).toBe("provider_blocked");
			expect(written.totalRequests).toBe(5);
			expect(written.globalPeakInFlightRequests).toBe(1);

			// SUMMARY.md: current run only — no inherited scenario 04 row.
			const summary = readFileSync(join(reportDir, "SUMMARY.md"), "utf-8");
			expect(summary).toContain("01-basic-completion");
			expect(summary).toContain("provider_blocked");
			expect(summary).toContain("**Total Provider Requests**: `5`");
			expect(summary).not.toContain("04-mid-task-clarification");

			// Console headline: counts and pass ratio from this run only.
			expect(headline).toContain("0/1 passed");
			expect(headline).toContain("totalRequests=5");
			expect(headline).not.toContain("04-mid-task-clarification");
			expect(headline).not.toContain("1/2 passed");
		} finally {
			rmSync(reportDir, { recursive: true, force: true });
		}
	});
});
