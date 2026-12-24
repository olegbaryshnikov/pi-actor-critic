import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	LIVE_RETRY_LIMITS,
	type RetryAttemptRecord,
	type RetryLimits,
	type RetryOutcomeKind,
	SCENARIO_DEADLINE_MS,
	abortableSleep,
	executeWithRetries,
} from "./live-retry.ts";

// -----------------------------------------------------------------------------
// Live verification configuration (all provider-specific values are supplied
// by the caller; nothing about a particular vendor is hardcoded here).
//
//   LIVE_API_BASE_URL   Required. Provider base URL, e.g. https://host.example/v4
//                       Pi appends the API path (/chat/completions) itself.
//   LIVE_API_MODEL      Required. Model identifier sent to the provider.
//   LIVE_API_KEY_FILE   Path to a file containing the API key (preferred).
//   LIVE_API_KEY        API key given directly (fallback when no file is set).
//   LIVE_MAX_IN_FLIGHT  Max concurrent upstream requests (default 1, must be >= 1).
//   LIVE_PROVIDER_ID    Local provider id written into models.json (default "live").
//   LIVE_API            Wire API used by pi (default "openai-completions").
//   LIVE_SCENARIO       Optional comma-separated scenario id filter.
// -----------------------------------------------------------------------------
const ENV_API_BASE_URL = "LIVE_API_BASE_URL";
const ENV_MODEL_ID = "LIVE_API_MODEL";
const ENV_API_KEY_FILE = "LIVE_API_KEY_FILE";
const ENV_API_KEY = "LIVE_API_KEY";
const ENV_MAX_IN_FLIGHT = "LIVE_MAX_IN_FLIGHT";
const ENV_PROVIDER_ID = "LIVE_PROVIDER_ID";
const ENV_API = "LIVE_API";
const ENV_SCENARIO = "LIVE_SCENARIO";

const DEFAULT_PROVIDER_ID = "live";
const DEFAULT_API = "openai-completions";
const SUPPORTED_WIRE_API = DEFAULT_API;
const DEFAULT_MAX_IN_FLIGHT = 1;
const REQUEST_SETTLE_COOLDOWN_MS = 350;
// Upper bound for a single upstream attempt. Retries are only for *responses*
// (429/502/503/504); a timeout is inconclusive and is never replayed. The
// per-attempt timeout and the scenario deadline are both derived from the same
// budget so they cannot disagree.
const UPSTREAM_REQUEST_TIMEOUT_MS = 90_000;
// Child pi processes get the full scenario budget plus a teardown margin, so a
// retried request can never be killed by a shorter outer timeout.
const CHILD_PROCESS_TIMEOUT_MS = SCENARIO_DEADLINE_MS + 30_000;
// Hard ceiling on real upstream attempts per scenario (retries included).
// Scenarios need 9-17 logical requests in practice; this bounds retry
// amplification without truncating normal runs.
const SCENARIO_MAX_ATTEMPTS = 40;

interface LiveConfig {
	readonly apiBaseUrl: string;
	readonly chatCompletionsUrl: string;
	readonly modelId: string;
	readonly modelRef: string;
	readonly providerId: string;
	readonly api: string;
	readonly maxInFlight: number;
}

let LIVE_CONFIG: LiveConfig | undefined;
let LIVE_MODEL_ID = "";
let LIVE_MODEL_REF = "";
let LIVE_CHAT_COMPLETIONS_URL = "";

function requireEnv(name: string): string {
	const raw = process.env[name];
	const value = raw?.trim() ?? "";
	if (value.length === 0) {
		throw new Error(
			`Live API verification requires ${name}. Point it at any OpenAI-compatible endpoint (see the "Live LLM Verification" section of README.md).`,
		);
	}
	return value;
}

function loadLiveConfig(): LiveConfig {
	const apiBaseUrl = requireEnv(ENV_API_BASE_URL).replace(/\/+$/, "");
	const modelId = requireEnv(ENV_MODEL_ID);
	const providerId = process.env[ENV_PROVIDER_ID]?.trim() || DEFAULT_PROVIDER_ID;

	// The proxy only implements the /chat/completions request and streaming
	// response format, so only this wire API is supported. Anything else is
	// rejected up front instead of failing obscurely mid-run.
	const rawApi = process.env[ENV_API]?.trim();
	const api = rawApi === undefined || rawApi.length === 0 ? DEFAULT_API : rawApi;
	if (api !== SUPPORTED_WIRE_API) {
		throw new Error(
			`Unsupported ${ENV_API} ("${api}"): this harness only implements the "${SUPPORTED_WIRE_API}" protocol.`,
		);
	}

	const rawMax = process.env[ENV_MAX_IN_FLIGHT]?.trim();
	const maxInFlight =
		rawMax === undefined || rawMax.length === 0 ? DEFAULT_MAX_IN_FLIGHT : Number(rawMax);
	if (!Number.isInteger(maxInFlight) || maxInFlight < 1) {
		throw new Error(
			`Invalid ${ENV_MAX_IN_FLIGHT} ("${String(rawMax)}"): expected an integer >= 1.`,
		);
	}

	const config: LiveConfig = {
		apiBaseUrl,
		chatCompletionsUrl: `${apiBaseUrl}/chat/completions`,
		modelId,
		modelRef: `${providerId}/${modelId}`,
		providerId,
		api,
		maxInFlight,
	};
	LIVE_CONFIG = config;
	LIVE_MODEL_ID = config.modelId;
	LIVE_MODEL_REF = config.modelRef;
	LIVE_CHAT_COMPLETIONS_URL = config.chatCompletionsUrl;
	return config;
}

function liveConfig(): LiveConfig {
	if (LIVE_CONFIG === undefined) {
		throw new Error("Live verification configuration was not initialized.");
	}
	return LIVE_CONFIG;
}

interface RecordedToolCall {
	readonly name: string;
	readonly argumentsJson: string;
	readonly parsedArguments?: Record<string, unknown> | undefined;
}

interface RecordedRequest {
	readonly index: number;
	readonly role: "actor" | "critic";
	readonly criticTurnIndex: number;
	readonly model: string;
	readonly status: number;
	readonly durationMs: number;
	readonly declaredTools: readonly string[];
	readonly messageTexts: readonly string[];
	readonly userMessageTexts: readonly string[];
	readonly assistantText: string;
	readonly toolCalls: readonly RecordedToolCall[];
	readonly finishReason: string;
}

interface AssertionRecord {
	readonly name: string;
	readonly passed: boolean;
	readonly detail: string;
}

export interface ScenarioEvidence {
	readonly id: string;
	readonly title: string;
	readonly model: string;
	readonly endpoint: string;
	readonly mode: "print" | "rpc";
	readonly fixtureDescription: string;
	readonly taskPrompt: string;
	readonly durationMs: number;
	readonly requestCount: number;
	readonly peakInFlightRequests: number;
	readonly roleSequence: readonly ("actor" | "critic")[];
	readonly transitions: readonly string[];
	readonly actorToolsUsed: readonly string[];
	readonly criticToolsUsed: readonly string[];
	readonly assertions: readonly AssertionRecord[];
	readonly outcome: "passed" | "failed" | "inconclusive" | "provider_blocked";
	/** Real upstream attempts consumed, retries included. */
	readonly attemptsUsed?: number | undefined;
	/** Sanitized per-attempt status, retry delay, and stop reason. */
	readonly retryLog?: readonly RetryAttemptRecord[] | undefined;
	/** Provider/transport classification when the run could not be completed. */
	readonly budgetOutcome?: RetryOutcomeKind | undefined;
	readonly notes?: string | undefined;
	readonly requests: readonly RecordedRequest[];
}

function loadAndEraseSecret(): string {
	const keyFile = process.env[ENV_API_KEY_FILE];
	const directKey = process.env[ENV_API_KEY];
	Reflect.deleteProperty(process.env, ENV_API_KEY_FILE);
	Reflect.deleteProperty(process.env, ENV_API_KEY);

	if (keyFile !== undefined && keyFile.trim().length > 0) {
		const val = readFileSync(keyFile.trim(), "utf-8").trim();
		if (val.length > 0) {
			return val;
		}
	}
	if (directKey !== undefined && directKey.trim().length > 0) {
		return directKey.trim();
	}
	throw new Error(
		"Live API verification requires an API key: set LIVE_API_KEY_FILE (path to a file containing the key) or LIVE_API_KEY in the process environment.",
	);
}

function createSanitizer(secret: string): (input: string) => string {
	return (input: string): string => {
		let out = input;
		if (secret.length > 0) {
			out = out.replaceAll(secret, "[REDACTED_API_KEY]");
		}
		out = out.replace(/Bearer\s+[A-Za-z0-9._-]{12,}/gi, "Bearer [REDACTED]");
		return out;
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolvePromise) => {
		setTimeout(resolvePromise, ms);
	});
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractWireMessageText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const item of content) {
			if (isPlainRecord(item) && typeof item["text"] === "string") {
				parts.push(item["text"]);
			}
		}
		return parts.join("\n");
	}
	return "";
}

// -----------------------------------------------------------------------------
// Scenario selection
//
// A selection token must be either an exact full scenario id, or the documented
// two-digit numeric alias (01 ... 07). Substring matching is deliberately not
// supported: it silently matched nothing (reporting a misleading 0/0 pass) or
// matched several scenarios unexpectedly.
// -----------------------------------------------------------------------------
export const SCENARIO_IDS = [
	"01-basic-completion",
	"02-controlled-defect-repair",
	"03-formulate-mixed-lang",
	"04-mid-task-clarification",
	"05-persistent-session-reopen",
	"06-max-critic-rounds-cap",
	"07-critique-framing",
] as const;

export type ScenarioId = (typeof SCENARIO_IDS)[number];

const SCENARIO_ALIASES: Readonly<Record<string, ScenarioId>> = Object.fromEntries(
	SCENARIO_IDS.map((id) => [id.slice(0, 2), id]),
) as Readonly<Record<string, ScenarioId>>;

export interface ScenarioSelection {
	/** Exact scenario ids to run; empty means "run every scenario". */
	readonly tokens: readonly ScenarioId[];
	/** Canonical ids selected, or all ids when no filter was supplied. */
	readonly ids: readonly ScenarioId[];
}

/**
 * Resolve `LIVE_SCENARIO` into exact scenario ids.
 *
 * Throws for unknown tokens, ambiguous/non-canonical tokens, and for a
 * selection that resolves to no scenarios, so a typo can never be reported as
 * a successful run.
 */
export function resolveScenarioSelection(raw: string | undefined): ScenarioSelection {
	const trimmed = raw?.trim() ?? "";
	if (trimmed.length === 0) {
		return { tokens: [], ids: SCENARIO_IDS };
	}

	const parts = trimmed
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);

	if (parts.length === 0) {
		throw new Error(
			`Invalid ${ENV_SCENARIO} ("${trimmed}"): expected a comma-separated list of scenario ids or aliases (${SCENARIO_IDS.map((id) => id.slice(0, 2)).join(", ")}).`,
		);
	}

	const resolved: ScenarioId[] = [];
	for (const part of parts) {
		const exact = SCENARIO_IDS.find((id) => id === part);
		if (exact !== undefined) {
			if (!resolved.includes(exact)) {
				resolved.push(exact);
			}
			continue;
		}

		const aliasValue = SCENARIO_ALIASES[part];
		if (aliasValue !== undefined) {
			if (!resolved.includes(aliasValue)) {
				resolved.push(aliasValue);
			}
			continue;
		}

		const partialMatches = SCENARIO_IDS.filter((id) => id.includes(part));
		if (partialMatches.length > 1) {
			throw new Error(
				`Invalid ${ENV_SCENARIO} entry "${part}": ambiguous, matches ${partialMatches.join(", ")}. Use an exact scenario id or its numeric alias.`,
			);
		}
		const singleMatch = partialMatches.length === 1 ? partialMatches[0] : undefined;
		if (singleMatch !== undefined) {
			throw new Error(
				`Invalid ${ENV_SCENARIO} entry "${part}": not an exact scenario id. Did you mean "${singleMatch}" (alias "${singleMatch.slice(0, 2)}")?`,
			);
		}
		throw new Error(
			`Invalid ${ENV_SCENARIO} entry "${part}": unknown scenario. Known scenarios: ${SCENARIO_IDS.join(", ")}.`,
		);
	}

	if (resolved.length === 0) {
		throw new Error(`Invalid ${ENV_SCENARIO} ("${trimmed}"): selection resolved to no scenarios.`);
	}

	return { tokens: resolved, ids: resolved };
}

export class ConcurrencyGate {
	readonly #limit: number;
	#active = 0;
	readonly #waiters: Array<() => void> = [];
	#peakInFlight = 0;

	public constructor(limit: number) {
		if (!Number.isInteger(limit) || limit < 1) {
			throw new Error(`Concurrency limit must be an integer >= 1 (got ${String(limit)}).`);
		}
		this.#limit = limit;
	}

	public get inFlight(): number {
		return this.#active;
	}

	public get peakInFlight(): number {
		return this.#peakInFlight;
	}

	public get limit(): number {
		return this.#limit;
	}

	public resetPeak(): void {
		this.#peakInFlight = this.#active;
	}

	public async acquire(): Promise<() => void> {
		while (this.#active >= this.#limit) {
			await new Promise<void>((resolveWaiter) => {
				this.#waiters.push(resolveWaiter);
			});
		}
		this.#active += 1;
		if (this.#active > this.#peakInFlight) {
			this.#peakInFlight = this.#active;
		}

		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			this.#active -= 1;
			const next = this.#waiters.shift();
			if (next !== undefined) {
				next();
			}
		};
	}

	public async waitUntilIdle(): Promise<void> {
		// Wait for truly zero active requests. Acquiring a free slot and
		// releasing it would return immediately while other requests are
		// still in flight (the bug this replaces).
		while (this.#active > 0) {
			await new Promise<void>((resolveWaiter) => {
				this.#waiters.push(resolveWaiter);
			});
		}
	}
}

interface ScenarioProxyHooks {
	readonly maxRequests: number;
	readonly onBeforeCriticTurn?: ((criticTurnIndex: number) => void | Promise<void>) | undefined;
}

class RecordingProxy {
	readonly #apiKey: string;
	readonly #sanitize: (text: string) => string;
	readonly #gate: ConcurrencyGate;
	#server: Server | undefined;
	#port = 0;
	#scenarioRequests: RecordedRequest[] = [];
	#lastRole: "actor" | "critic" | undefined;
	#criticTurnIndex = 0;
	#firedCriticTurns = new Set<number>();
	#hooks: ScenarioProxyHooks = { maxRequests: SCENARIO_MAX_ATTEMPTS };
	// Absolute wall-clock budget for the current scenario, covering request
	// execution and every retry wait.
	#scenarioDeadlineAt = Date.now() + SCENARIO_DEADLINE_MS;
	// Real upstream attempts (429s included) consumed by the current scenario.
	#consumedAttempts = 0;
	#attemptLog: RetryAttemptRecord[] = [];
	// Set once the provider exhausts its budget or a transport outcome is
	// inconclusive; the scenario then cannot be reported as passing.
	#budgetOutcome: RetryOutcomeKind | undefined;
	// One controller per in-flight upstream request: with maxInFlight > 1
	// several requests can be active at once and all must be cancellable.
	readonly #activeAborts = new Set<AbortController>();

	public constructor(apiKey: string, sanitize: (text: string) => string, maxInFlight: number) {
		this.#apiKey = apiKey;
		this.#sanitize = sanitize;
		this.#gate = new ConcurrencyGate(maxInFlight);
	}

	public get baseUrl(): string {
		return `http://127.0.0.1:${String(this.#port)}/v1`;
	}

	public get peakInFlight(): number {
		return this.#gate.peakInFlight;
	}

	public get maxInFlight(): number {
		return this.#gate.limit;
	}

	public get requests(): readonly RecordedRequest[] {
		return this.#scenarioRequests;
	}

	/** Real upstream attempts used, including retried 429/5xx responses. */
	public get consumedAttempts(): number {
		return this.#consumedAttempts;
	}

	/** Sanitized retry evidence for the current scenario. */
	public get attemptLog(): readonly RetryAttemptRecord[] {
		return this.#attemptLog;
	}

	/** Non-undefined when the scenario cannot pass for provider/transport reasons. */
	public get budgetOutcome(): RetryOutcomeKind | undefined {
		return this.#budgetOutcome;
	}

	public beginScenario(hooks: ScenarioProxyHooks): void {
		this.#scenarioDeadlineAt = Date.now() + SCENARIO_DEADLINE_MS;
		this.#consumedAttempts = 0;
		this.#attemptLog = [];
		this.#budgetOutcome = undefined;
		this.#scenarioRequests = [];
		this.#lastRole = undefined;
		this.#criticTurnIndex = 0;
		this.#firedCriticTurns.clear();
		this.#hooks = hooks;
		this.#gate.resetPeak();
	}

	public async abortActiveAndSettle(): Promise<void> {
		for (const controller of [...this.#activeAborts]) {
			controller.abort();
		}
		await this.#gate.waitUntilIdle();
	}

	public async start(): Promise<void> {
		const server = createServer((req, res) => {
			void this.#handleRequest(req, res);
		});
		await new Promise<void>((resolveListen, rejectListen) => {
			server.once("error", rejectListen);
			server.listen(0, "127.0.0.1", () => {
				const addr = server.address() as AddressInfo;
				this.#port = addr.port;
				resolveListen();
			});
		});
		this.#server = server;
	}

	public async close(): Promise<void> {
		await this.abortActiveAndSettle();
		const server = this.#server;
		this.#server = undefined;
		if (server !== undefined) {
			await new Promise<void>((resolveClose) => {
				server.close(() => resolveClose());
			});
		}
	}

	async #readBody(req: IncomingMessage): Promise<string> {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
		}
		return Buffer.concat(chunks).toString("utf-8");
	}

	async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method !== "POST" || !(req.url ?? "").endsWith("/chat/completions")) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: `Unsupported path: ${String(req.url)}` } }));
			return;
		}

		const rawBody = await this.#readBody(req);
		const release = await this.#gate.acquire();
		const startMs = Date.now();

		try {
			// Real upstream attempts (including retried 429s) count against the
			// scenario request budget, so retries can never hide extra traffic.
			if (this.#consumedAttempts >= this.#hooks.maxRequests) {
				this.#budgetOutcome = this.#budgetOutcome ?? "provider_blocked";
				res.writeHead(429, { "Content-Type": "application/json", "x-should-retry": "false" });
				res.end(
					JSON.stringify({
						error: {
							message: `Scenario request budget (${String(this.#hooks.maxRequests)} upstream attempts) exhausted.`,
						},
					}),
				);
				return;
			}
			if (Date.now() >= this.#scenarioDeadlineAt) {
				this.#budgetOutcome = this.#budgetOutcome ?? "provider_blocked";
				res.writeHead(504, { "Content-Type": "application/json", "x-should-retry": "false" });
				res.end(
					JSON.stringify({
						error: { message: "Scenario deadline reached before this request." },
					}),
				);
				return;
			}

			const parsed = JSON.parse(rawBody) as Record<string, unknown>;
			const model = typeof parsed["model"] === "string" ? parsed["model"] : "unknown";
			const rawTools = Array.isArray(parsed["tools"]) ? parsed["tools"] : [];
			const declaredTools: string[] = [];
			for (const t of rawTools) {
				if (
					isPlainRecord(t) &&
					isPlainRecord(t["function"]) &&
					typeof t["function"]["name"] === "string"
				) {
					declaredTools.push(t["function"]["name"]);
				}
			}

			const role: "actor" | "critic" =
				declaredTools.includes("submit_followup") || declaredTools.includes("finish_task")
					? "critic"
					: "actor";

			if (role === "critic" && this.#lastRole !== "critic") {
				this.#criticTurnIndex += 1;
			}
			this.#lastRole = role;
			const currentCriticTurn = role === "critic" ? this.#criticTurnIndex : 0;

			if (
				role === "critic" &&
				!this.#firedCriticTurns.has(currentCriticTurn) &&
				this.#hooks.onBeforeCriticTurn !== undefined
			) {
				this.#firedCriticTurns.add(currentCriticTurn);
				await this.#hooks.onBeforeCriticTurn(currentCriticTurn);
			}

			const rawMessages = Array.isArray(parsed["messages"]) ? parsed["messages"] : [];
			const messageTexts: string[] = [];
			const userMessageTexts: string[] = [];
			for (const m of rawMessages) {
				if (isPlainRecord(m)) {
					const txt = this.#sanitize(extractWireMessageText(m["content"]));
					if (txt.length > 0) {
						messageTexts.push(`[${String(m["role"])}] ${txt}`);
					}
					if (m["role"] === "user") {
						userMessageTexts.push(txt);
					}
				}
			}

			const upstreamResult = await this.#forwardWithBoundedRetry(rawBody, req);
			res.writeHead(upstreamResult.status, {
				"Content-Type": upstreamResult.contentType,
				...(upstreamResult.status >= 400 ? { "x-should-retry": "false" } : {}),
			});
			res.end(upstreamResult.rawResponseText);

			const parsedStream = this.#parseResponsePayload(
				upstreamResult.rawResponseText,
				upstreamResult.contentType,
			);

			this.#scenarioRequests.push({
				index: this.#scenarioRequests.length + 1,
				role,
				criticTurnIndex: currentCriticTurn,
				model,
				status: upstreamResult.status,
				durationMs: Date.now() - startMs,
				declaredTools,
				messageTexts,
				userMessageTexts,
				assistantText: this.#sanitize(parsedStream.assistantText),
				toolCalls: parsedStream.toolCalls,
				finishReason: parsedStream.finishReason,
			});
		} catch (error) {
			const msg = this.#sanitize(error instanceof Error ? error.message : String(error));
			if (!res.headersSent) {
				res.writeHead(502, { "Content-Type": "application/json", "x-should-retry": "false" });
			}
			res.end(JSON.stringify({ error: { message: msg } }));
		} finally {
			await sleep(REQUEST_SETTLE_COOLDOWN_MS);
			release();
		}
	}

	/**
	 * Forward one logical request upstream under the single bounded retry
	 * policy (see `live-retry.ts`). Pi's own agent/provider retries are disabled
	 * for live runs, so an attempt here maps 1:1 to a real upstream request.
	 */
	async #forwardWithBoundedRetry(
		rawBody: string,
		clientReq: IncomingMessage,
	): Promise<{
		status: number;
		contentType: string;
		rawResponseText: string;
		kind: RetryOutcomeKind;
		stopReason: string;
		attempts: readonly RetryAttemptRecord[];
		transportInconclusive: boolean;
	}> {
		let lastStatus = 502;
		let lastContentType = "application/json";
		let lastBody = "";

		const result = await executeWithRetries({
			send: async () => {
				const controller = new AbortController();
				this.#activeAborts.add(controller);
				const timer = setTimeout(() => controller.abort(), UPSTREAM_REQUEST_TIMEOUT_MS);
				const onClientClose = (): void => {
					if (!clientReq.complete) {
						controller.abort();
					}
				};
				clientReq.once("aborted", onClientClose);

				try {
					// Any transport failure (timeout, reset, client abort) is reported
					// without a status; the policy treats it as inconclusive and does
					// NOT replay it, because remote completion is unknown.
					const upstreamRes = await fetch(LIVE_CHAT_COMPLETIONS_URL, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${this.#apiKey}`,
						},
						body: rawBody,
						signal: controller.signal,
					});
					const body = await upstreamRes.text();
					lastStatus = upstreamRes.status;
					lastContentType = upstreamRes.headers.get("content-type") ?? "text/event-stream";
					lastBody = body;
					return {
						status: upstreamRes.status,
						retryAfterRaw: upstreamRes.headers.get("retry-after"),
					};
				} catch (error) {
					return {
						status: undefined,
						transportFailure: error instanceof Error ? error.message : String(error),
					};
				} finally {
					clearTimeout(timer);
					clientReq.removeListener("aborted", onClientClose);
					this.#activeAborts.delete(controller);
				}
			},
			now: () => Date.now(),
			sleep: (ms, signal) => abortableSleep(ms, signal),
			random: () => Math.random(),
			limits: {
				...LIVE_RETRY_LIMITS,
				deadlineAt: this.#scenarioDeadlineAt,
			} satisfies RetryLimits,
		});

		// Count every real upstream attempt (including 429s) against the scenario
		// request budget, not just the logical requests pi asks for.
		this.#consumedAttempts += result.attempts.length;
		this.#attemptLog.push(...result.attempts);
		if (result.kind === "provider_blocked" || result.kind === "transport_inconclusive") {
			this.#budgetOutcome = this.#budgetOutcome ?? result.kind;
		}

		if (result.kind === "transport_inconclusive") {
			return {
				status: 502,
				contentType: "application/json",
				rawResponseText: JSON.stringify({
					error: { message: `Transport inconclusive: ${result.stopReason}` },
				}),
				kind: result.kind,
				stopReason: result.stopReason,
				attempts: result.attempts,
				transportInconclusive: true,
			};
		}

		if (result.kind === "provider_blocked") {
			return {
				status: lastStatus >= 200 && lastStatus < 300 ? 502 : lastStatus,
				contentType: "application/json",
				rawResponseText: JSON.stringify({
					error: {
						message: `Provider blocked: ${result.stopReason}`,
						attempts: result.attempts.length,
					},
				}),
				kind: result.kind,
				stopReason: result.stopReason,
				attempts: result.attempts,
				transportInconclusive: false,
			};
		}

		return {
			status: lastStatus,
			contentType: lastContentType,
			rawResponseText: lastBody,
			kind: result.kind,
			stopReason: result.stopReason,
			attempts: result.attempts,
			transportInconclusive: false,
		};
	}

	#parseResponsePayload(
		rawText: string,
		contentType: string,
	): { assistantText: string; toolCalls: RecordedToolCall[]; finishReason: string } {
		if (!contentType.includes("event-stream") && !rawText.startsWith("data:")) {
			try {
				const json = JSON.parse(rawText) as Record<string, unknown>;
				const choices = Array.isArray(json["choices"]) ? json["choices"] : [];
				const first = isPlainRecord(choices[0]) ? choices[0] : undefined;
				const finishReason =
					first !== undefined && typeof first["finish_reason"] === "string"
						? first["finish_reason"]
						: "error";
				const message =
					first !== undefined && isPlainRecord(first["message"]) ? first["message"] : undefined;
				const assistantText =
					message !== undefined && typeof message["content"] === "string" ? message["content"] : "";
				const rawToolCalls =
					message !== undefined && Array.isArray(message["tool_calls"])
						? message["tool_calls"]
						: [];
				const toolCalls: RecordedToolCall[] = [];
				for (const tc of rawToolCalls) {
					if (isPlainRecord(tc) && isPlainRecord(tc["function"])) {
						const name = typeof tc["function"]["name"] === "string" ? tc["function"]["name"] : "";
						const argsJson =
							typeof tc["function"]["arguments"] === "string" ? tc["function"]["arguments"] : "{}";
						let parsedArgs: Record<string, unknown> | undefined;
						try {
							const p = JSON.parse(argsJson) as unknown;
							if (isPlainRecord(p)) {
								parsedArgs = p;
							}
						} catch {
							parsedArgs = undefined;
						}
						toolCalls.push({
							name,
							argumentsJson: this.#sanitize(argsJson),
							...(parsedArgs !== undefined ? { parsedArguments: parsedArgs } : {}),
						});
					}
				}
				return { assistantText, toolCalls, finishReason };
			} catch {
				return { assistantText: "", toolCalls: [], finishReason: "error" };
			}
		}

		let assistantText = "";
		let finishReason = "";
		const toolCallMap = new Map<number, { name: string; args: string }>();

		for (const line of rawText.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("data:") || trimmed === "data: [DONE]") {
				continue;
			}
			const jsonPart = trimmed.slice(5).trim();
			if (jsonPart.length === 0) {
				continue;
			}
			try {
				const chunk = JSON.parse(jsonPart) as Record<string, unknown>;
				const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
				const choice = isPlainRecord(choices[0]) ? choices[0] : undefined;
				if (choice === undefined) {
					continue;
				}
				if (typeof choice["finish_reason"] === "string" && choice["finish_reason"].length > 0) {
					finishReason = choice["finish_reason"];
				}
				const delta = isPlainRecord(choice["delta"]) ? choice["delta"] : undefined;
				if (delta === undefined) {
					continue;
				}
				// Intentionally ignore delta.reasoning_content so hidden reasoning is never stored in reports
				if (typeof delta["content"] === "string") {
					assistantText += delta["content"];
				}
				if (Array.isArray(delta["tool_calls"])) {
					for (const tc of delta["tool_calls"]) {
						if (!isPlainRecord(tc)) {
							continue;
						}
						const idx = typeof tc["index"] === "number" ? tc["index"] : 0;
						const existing = toolCallMap.get(idx) ?? { name: "", args: "" };
						if (isPlainRecord(tc["function"])) {
							if (typeof tc["function"]["name"] === "string") {
								existing.name += tc["function"]["name"];
							}
							if (typeof tc["function"]["arguments"] === "string") {
								existing.args += tc["function"]["arguments"];
							}
						}
						toolCallMap.set(idx, existing);
					}
				}
			} catch {
				// Ignore malformed keepalive chunks
			}
		}

		const toolCalls: RecordedToolCall[] = [];
		for (const [, entry] of [...toolCallMap.entries()].sort((a, b) => a[0] - b[0])) {
			let parsedArgs: Record<string, unknown> | undefined;
			try {
				const p = JSON.parse(entry.args) as unknown;
				if (isPlainRecord(p)) {
					parsedArgs = p;
				}
			} catch {
				parsedArgs = undefined;
			}
			toolCalls.push({
				name: entry.name,
				argumentsJson: this.#sanitize(entry.args),
				...(parsedArgs !== undefined ? { parsedArguments: parsedArgs } : {}),
			});
		}

		return { assistantText, toolCalls, finishReason: finishReason || "stop" };
	}
}

function writeAgentDirConfig(agentDir: string, proxyBaseUrl: string): void {
	mkdirSync(agentDir, { recursive: true });
	const config = liveConfig();
	// A throwaway local provider entry pointing at the recording proxy. It is
	// intentionally generic: no vendor-specific compatibility flags are set, so
	// the run exercises plain OpenAI-compatible behavior unless the endpoint
	// needs overrides (supply those through your own models.json if required).
	const modelsConfig = {
		providers: {
			[config.providerId]: {
				baseUrl: proxyBaseUrl,
				api: config.api,
				apiKey: "local-recording-proxy",
				models: [
					{
						id: config.modelId,
						name: config.modelId,
						api: config.api,
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 131072,
						maxTokens: 16384,
					},
				],
			},
		},
	};
	writeFileSync(join(agentDir, "models.json"), JSON.stringify(modelsConfig, null, 2), "utf-8");

	const settingsConfig = {
		cacheWarming: "off",
		compaction: { enabled: false },
		quietStartup: true,
		defaultProjectTrust: "always",
		// Exactly ONE layer retries: the loopback proxy. Pi's agent-level and
		// provider-level retries are disabled so attempts cannot multiply
		// (agent retry x proxy retry previously multiplied to six attempts).
		retry: {
			enabled: false,
			maxRetries: 0,
			provider: {
				timeoutMs: 90000,
				maxRetries: 0,
			},
		},
	};
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settingsConfig, null, 2), "utf-8");
}

function buildCleanChildEnv(nodeBinDir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		HOME: process.env["HOME"] ?? "/tmp",
		PATH: `${nodeBinDir}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
		PI_OFFLINE: "1",
		NO_COLOR: "1",
	};
	return env;
}

interface CliRunResult {
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
}

async function runPiPrintMode(params: {
	readonly piCliJs: string;
	readonly extensionPath: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly extraArgs: readonly string[];
	readonly prompt: string;
	readonly timeoutMs: number;
	readonly proxy: RecordingProxy;
	readonly sanitize: (s: string) => string;
}): Promise<CliRunResult> {
	const nodeBinDir = dirname(process.execPath);
	const args = [
		params.piCliJs,
		"-p",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--agent-dir",
		params.agentDir,
		"-e",
		params.extensionPath,
		"--model",
		LIVE_MODEL_REF,
		"--thinking",
		"off",
		...params.extraArgs,
		"--",
		params.prompt,
	];

	const child = spawn(process.execPath, args, {
		cwd: params.cwd,
		env: buildCleanChildEnv(nodeBinDir),
		stdio: ["ignore", "pipe", "pipe"],
	});

	let stdout = "";
	let stderr = "";
	let timedOut = false;

	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf-8");
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf-8");
	});

	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGTERM");
		setTimeout(() => {
			if (!child.killed) {
				child.kill("SIGKILL");
			}
		}, 3_000);
	}, params.timeoutMs);

	const exitCode = await new Promise<number | null>((resolveExit) => {
		child.once("close", (code) => resolveExit(code));
	});
	clearTimeout(timer);

	if (timedOut) {
		await params.proxy.abortActiveAndSettle();
	}

	return {
		exitCode,
		stdout: params.sanitize(stdout),
		stderr: params.sanitize(stderr),
		timedOut,
	};
}

interface RpcMidTaskResult {
	readonly exitCode: number | null;
	readonly events: readonly Record<string, unknown>[];
	readonly responses: readonly Record<string, unknown>[];
	readonly stderr: string;
	readonly clarificationDisposition: string | undefined;
	readonly finalOutcome: string | undefined;
	readonly timedOut: boolean;
}

async function runPiRpcMidTaskScenario(params: {
	readonly piCliJs: string;
	readonly extensionPath: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly sessionDir: string;
	readonly initialPrompt: string;
	readonly midTaskClarification: string;
	readonly timeoutMs: number;
	readonly proxy: RecordingProxy;
	readonly sanitize: (s: string) => string;
}): Promise<RpcMidTaskResult> {
	const nodeBinDir = dirname(process.execPath);
	const args = [
		params.piCliJs,
		"--mode",
		"rpc",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--agent-dir",
		params.agentDir,
		"--session-dir",
		params.sessionDir,
		"-e",
		params.extensionPath,
		"--model",
		LIVE_MODEL_REF,
		"--thinking",
		"off",
	];

	const child = spawn(process.execPath, args, {
		cwd: params.cwd,
		env: buildCleanChildEnv(nodeBinDir),
		stdio: ["pipe", "pipe", "pipe"],
	});

	const events: Record<string, unknown>[] = [];
	const responses: Record<string, unknown>[] = [];
	let stderr = "";
	let stdoutBuf = "";
	let clarificationSent = false;
	let clarificationDisposition: string | undefined;
	let finalOutcome: string | undefined;
	let loopConcluded = false;
	let timedOut = false;

	const sendCommand = (cmd: Record<string, unknown>): void => {
		if (!child.stdin.destroyed && child.stdin.writable) {
			child.stdin.write(`${JSON.stringify(cmd)}\n`);
		}
	};

	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf-8");
	});

	child.stdout.on("data", (chunk: Buffer) => {
		stdoutBuf += chunk.toString("utf-8");
		let newlineIdx = stdoutBuf.indexOf("\n");
		while (newlineIdx !== -1) {
			const rawLine = stdoutBuf.slice(0, newlineIdx).replace(/\r$/, "");
			stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
			newlineIdx = stdoutBuf.indexOf("\n");
			if (rawLine.trim().length === 0) {
				continue;
			}
			try {
				const record = JSON.parse(rawLine) as Record<string, unknown>;
				if (record["type"] === "response") {
					responses.push(record);
					if (record["id"] === "clarify-1" && isPlainRecord(record["data"])) {
						const disp = record["data"]["disposition"];
						if (typeof disp === "string") {
							clarificationDisposition = disp;
						}
					}
				} else {
					events.push(record);
					// Observable lifecycle event while Actor is actively streaming / running tools on Turn 1:
					if (
						!clarificationSent &&
						(record["type"] === "message_start" || record["type"] === "tool_execution_start")
					) {
						clarificationSent = true;
						sendCommand({
							id: "clarify-1",
							type: "steer",
							message: params.midTaskClarification,
						});
					}
					if (record["type"] === "entry_appended" && isPlainRecord(record["entry"])) {
						const entry = record["entry"];
						if (
							entry["type"] === "custom" &&
							entry["customType"] === "actor-critic-state" &&
							isPlainRecord(entry["data"]) &&
							typeof entry["data"]["lastOutcome"] === "string"
						) {
							finalOutcome = entry["data"]["lastOutcome"];
							loopConcluded = true;
						}
					}
					if (record["type"] === "agent_settled" && loopConcluded) {
						child.stdin.end();
					}
				}
			} catch {
				// Ignore non-JSON lines if any
			}
		}
	});

	sendCommand({
		id: "prompt-1",
		type: "prompt",
		message: params.initialPrompt,
	});

	const timer = setTimeout(() => {
		timedOut = true;
		child.stdin.end();
		child.kill("SIGTERM");
		setTimeout(() => {
			if (!child.killed) {
				child.kill("SIGKILL");
			}
		}, 3_000);
	}, params.timeoutMs);

	const exitCode = await new Promise<number | null>((resolveExit) => {
		child.once("close", (code) => resolveExit(code));
	});
	clearTimeout(timer);

	if (timedOut) {
		await params.proxy.abortActiveAndSettle();
	}

	return {
		exitCode,
		events,
		responses,
		stderr: params.sanitize(stderr),
		clarificationDisposition,
		finalOutcome,
		timedOut,
	};
}

/**
 * Decide a scenario's outcome honestly.
 *
 * Provider-blocked and transport-inconclusive runs are never reported as
 * passes, even when individual assertions happen to hold: the run did not
 * establish a trustworthy functional result. Functional assertion failures stay
 * `failed` and are never retried.
 */
function classifyScenarioOutcome(params: {
	readonly timedOut: boolean;
	readonly assertionsPassed: boolean;
	readonly budgetOutcome: RetryOutcomeKind | undefined;
	readonly transportInconclusive: boolean;
}): "passed" | "failed" | "inconclusive" | "provider_blocked" {
	if (params.transportInconclusive) {
		return "inconclusive";
	}
	if (params.budgetOutcome === "provider_blocked") {
		return "provider_blocked";
	}
	if (params.budgetOutcome === "transport_inconclusive") {
		return "inconclusive";
	}
	return !params.timedOut && params.assertionsPassed ? "passed" : "failed";
}

function summarizeRolesAndTools(requests: readonly RecordedRequest[]): {
	roleSequence: ("actor" | "critic")[];
	transitions: string[];
	actorToolsUsed: string[];
	criticToolsUsed: string[];
} {
	const roleSequence = requests.map((r) => r.role);
	const transitions: string[] = [];
	for (const r of requests) {
		if (transitions[transitions.length - 1] !== r.role) {
			transitions.push(r.role);
		}
	}
	const actorTools = new Set<string>();
	const criticTools = new Set<string>();
	for (const r of requests) {
		for (const tc of r.toolCalls) {
			if (tc.name.length > 0) {
				if (r.role === "actor") {
					actorTools.add(tc.name);
				} else {
					criticTools.add(tc.name);
				}
			}
		}
	}
	return {
		roleSequence,
		transitions,
		actorToolsUsed: [...actorTools],
		criticToolsUsed: [...criticTools],
	};
}

function recordCheck(list: AssertionRecord[], name: string, passed: boolean, detail: string): void {
	list.push({ name, passed, detail });
}

function verifyModuleInSubprocess(
	cwd: string,
	moduleCode: string,
	sanitize: (s: string) => string,
): { passed: boolean; detail: string } {
	try {
		const out = execFileSync(process.execPath, ["--input-type=module", "-e", moduleCode], {
			cwd,
			encoding: "utf-8",
			timeout: 10_000,
			env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: "/tmp" },
		});
		return { passed: true, detail: sanitize(out.trim() || "ok") };
	} catch (err) {
		return {
			passed: false,
			detail: sanitize(err instanceof Error ? err.message : String(err)),
		};
	}
}

export interface RunReportInput {
	readonly reportDir: string;
	/** Scenarios executed in THIS invocation only — never merged with older reports. */
	readonly results: readonly ScenarioEvidence[];
	readonly provider: string;
	readonly api: string;
	readonly model: string;
	readonly endpoint: string;
	readonly maxInFlight: number;
	/** Global peak in-flight concurrency observed during this run. */
	readonly globalMaxInFlight: number;
	readonly sanitize: (input: string) => string;
}

/**
 * Write report.json and SUMMARY.md for one invocation's results and return the
 * console headline. Existing reports are deliberately never read or merged:
 * aggregates (request counts, concurrency) and outcomes must describe only the
 * scenarios executed in the current run, so a blocked rerun can never inherit
 * an earlier run's pass and a filtered run reports exactly what it ran.
 */
export function writeRunReport(input: RunReportInput): string {
	const { reportDir, results, sanitize } = input;
	const reportJsonPath = join(reportDir, "report.json");
	const summaryMdPath = join(reportDir, "SUMMARY.md");

	const runMaxInFlight = results.reduce(
		(acc, r) => Math.max(acc, r.peakInFlightRequests),
		input.globalMaxInFlight,
	);
	const totalRequests = results.reduce((acc, r) => acc + r.requestCount, 0);
	const reportPayload = {
		generatedAt: new Date().toISOString(),
		provider: input.provider,
		api: input.api,
		model: input.model,
		endpoint: input.endpoint,
		maxInFlight: input.maxInFlight,
		globalPeakInFlightRequests: runMaxInFlight,
		totalRequests,
		scenarios: [...results],
	};

	writeFileSync(reportJsonPath, sanitize(JSON.stringify(reportPayload, null, 2)), "utf-8");

	const mdLines: string[] = [
		"# Live LLM Verification Report (OpenAI-compatible API)",
		"",
		`- **Model**: \`${input.model}\` (used for both Actor and Critic)`,
		`- **Endpoint**: \`${input.endpoint}\``,
		`- **Global Peak In-Flight Concurrency**: \`${String(runMaxInFlight)}\` (configured max = ${String(input.maxInFlight)})`,
		`- **Retry policy**: proxy-only, ${String(LIVE_RETRY_LIMITS.maxAttempts)} attempts max for HTTP 429/502/503/504, ${String(Math.round(LIVE_RETRY_LIMITS.baseDelayMs / 1000))}s exponential backoff with jitter capped at ${String(Math.round(LIVE_RETRY_LIMITS.maxDelayMs / 1000))}s, ${String(Math.round(SCENARIO_DEADLINE_MS / 60000))} min scenario budget; pi retries disabled for live runs.`,
		`- **Total Provider Requests**: \`${String(totalRequests)}\``,
		"",
		"| Scenario | Mode | Outcome | Requests | Peak In-Flight | Transitions | Actor Tools | Critic Tools |",
		"| --- | --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const s of results) {
		mdLines.push(
			`| \`${s.id}\` | \`${s.mode}\` | **${s.outcome}** | ${String(s.requestCount)} | ${String(s.peakInFlightRequests)} | \`${s.transitions.join(" -> ")}\` | \`${s.actorToolsUsed.join(", ") || "-"}\` | \`${s.criticToolsUsed.join(", ") || "-"}\` |`,
		);
	}
	mdLines.push("", "## Assertions per Scenario", "");
	for (const s of results) {
		mdLines.push(`### \`${s.id}\` — ${s.title}`);
		mdLines.push(`- **Fixture**: ${s.fixtureDescription}`);
		if (s.attemptsUsed !== undefined) {
			mdLines.push(
				`- **Upstream attempts**: ${String(s.attemptsUsed)}${s.budgetOutcome !== undefined ? ` (budget outcome: \`${s.budgetOutcome}\`)` : ""}`,
			);
		}
		const retried = (s.retryLog ?? []).filter((a) => a.retryDelayMs > 0 || a.status === 429);
		if (retried.length > 0) {
			const summaryAttempts = (s.retryLog ?? [])
				.map(
					(a) =>
						`#${String(a.attempt)} status=${a.status === undefined ? "transport-failure" : String(a.status)} wait=${String(Math.round(a.retryDelayMs / 100) / 10)}s`,
				)
				.join(", ");
			mdLines.push(`- **Attempts**: ${summaryAttempts}`);
		}
		for (const a of s.assertions) {
			mdLines.push(`- [${a.passed ? "x" : " "}] \`${a.name}\`: ${a.detail}`);
		}
		mdLines.push("");
	}
	writeFileSync(summaryMdPath, sanitize(mdLines.join("\n")), "utf-8");

	return `[live] Done. Scenarios: ${String(results.filter((r) => r.outcome === "passed").length)}/${String(results.length)} passed, totalRequests=${String(totalRequests)}, globalPeakInFlight=${String(runMaxInFlight)}.`;
}

async function main(): Promise<void> {
	const config = loadLiveConfig();
	console.log(
		`[live] Target: ${config.chatCompletionsUrl} | model=${config.modelId} | api=${config.api} | maxInFlight=${String(config.maxInFlight)}`,
	);
	const apiKey = loadAndEraseSecret();
	const sanitize = createSanitizer(apiKey);
	const repoRoot = resolve(import.meta.dirname, "../..");
	const extensionPath = resolve(repoRoot, "src/index.ts");
	const installedPiCli = resolve(dirname(process.execPath), "pi");
	const piCliJs = existsSync(installedPiCli)
		? installedPiCli
		: resolve(repoRoot, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
	const reportDir = resolve(repoRoot, ".live-verification");
	mkdirSync(reportDir, { recursive: true });

	const scenarioFilter = process.env[ENV_SCENARIO]?.trim();
	const tempDirs: string[] = [];
	const makeFixtureDir = (prefix: string): string => {
		const d = mkdtempSync(join(tmpdir(), `pi-ac-live-${prefix}-`));
		tempDirs.push(d);
		return d;
	};

	const proxy = new RecordingProxy(apiKey, sanitize, liveConfig().maxInFlight);
	await proxy.start();

	const results: ScenarioEvidence[] = [];
	let globalMaxInFlight = 0;

	const selection = resolveScenarioSelection(scenarioFilter);
	const filterTokens = selection.tokens;
	const shouldRun = (id: ScenarioId): boolean =>
		filterTokens.length === 0 || filterTokens.includes(id);

	try {
		// =========================================================================
		// SCENARIO 1: Basic coding task with normal completion & visible summary
		// =========================================================================
		if (shouldRun("01-basic-completion")) {
			console.log("[live] Running 01-basic-completion...");
			const startMs = Date.now();
			const cwd = makeFixtureDir("01-basic");
			const agentDir = makeFixtureDir("01-agent");
			writeAgentDirConfig(agentDir, proxy.baseUrl);

			writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }), "utf-8");
			writeFileSync(
				join(cwd, "test.mjs"),
				[
					'import assert from "node:assert/strict";',
					'import { clamp } from "./clamp.mjs";',
					"assert.equal(clamp(5, 0, 10), 5);",
					"assert.equal(clamp(-3, 0, 10), 0);",
					"assert.equal(clamp(25, 0, 10), 10);",
					'console.log("test.mjs passed");',
				].join("\n"),
				"utf-8",
			);

			const taskPrompt =
				"Create clamp.mjs exporting clamp(value, min, max) so `node test.mjs` passes.";
			proxy.beginScenario({ maxRequests: SCENARIO_MAX_ATTEMPTS });

			const run = await runPiPrintMode({
				piCliJs,
				extensionPath,
				cwd,
				agentDir,
				extraArgs: ["--no-session"],
				prompt: taskPrompt,
				timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
				proxy,
				sanitize,
			});

			const assertions: AssertionRecord[] = [];
			const requests = [...proxy.requests];
			const peak = proxy.peakInFlight;
			globalMaxInFlight = Math.max(globalMaxInFlight, peak);

			recordCheck(
				assertions,
				"concurrency_respected",
				peak <= liveConfig().maxInFlight,
				`peakInFlightRequests=${String(peak)}, maxInFlight=${String(liveConfig().maxInFlight)}`,
			);
			recordCheck(
				assertions,
				"same_configured_model_for_actor_and_critic",
				requests.length > 0 && requests.every((r) => r.model === LIVE_MODEL_ID),
				`models=${JSON.stringify([...new Set(requests.map((r) => r.model))])}`,
			);

			// No language flags are passed here, so this asserts the built-in
			// English defaults: plugin-generated Critic text and Actor headings are
			// English, and no duplicated language instruction is injected.
			const allWireText = requests
				.filter((r) => r.role !== undefined)
				.flatMap((r) => r.messageTexts)
				.join("\n");
			const hasPluginEnglishHeadings =
				allWireText.includes("# Task other agent is doing") && allWireText.includes("# Its output");
			const hasCyrillicPluginText = /[А-Яа-яЁё]/.test(run.stderr);
			const mentionsConfiguredLanguage = /language preference|preferred language was set/i.test(
				allWireText,
			);
			recordCheck(
				assertions,
				"defaults_to_english_without_language_flags",
				hasPluginEnglishHeadings && !hasCyrillicPluginText && !mentionsConfiguredLanguage,
				`englishHeadings=${String(hasPluginEnglishHeadings)}, cyrillicPluginText=${String(hasCyrillicPluginText)}, languageInstructionLeak=${String(mentionsConfiguredLanguage)}`,
			);

			const clampCheck = verifyModuleInSubprocess(
				cwd,
				[
					'import assert from "node:assert/strict";',
					'import { clamp } from "./clamp.mjs";',
					"assert.equal(clamp(-100, -10, 10), -10);",
					"assert.equal(clamp(100, -10, 10), 10);",
					"assert.equal(clamp(7, -10, 10), 7);",
					'console.log("clamp verified: -10, 10, 7");',
				].join("\n"),
				sanitize,
			);
			recordCheck(
				assertions,
				"independent_module_verification",
				clampCheck.passed,
				clampCheck.detail,
			);

			const summaryStats = summarizeRolesAndTools(requests);
			const criticInspected = summaryStats.criticToolsUsed.some((t) =>
				["read", "bash", "grep", "find", "ls"].includes(t),
			);
			const criticFinished =
				summaryStats.criticToolsUsed.includes("finish_task") &&
				!summaryStats.criticToolsUsed.includes("submit_followup");
			recordCheck(
				assertions,
				"critic_inspected_and_called_finish_task_directly",
				criticInspected && criticFinished,
				`criticTools=${JSON.stringify(summaryStats.criticToolsUsed)}`,
			);

			const stderrCompletionMatch = /^\[Critic\]\s+(.+)$/m.exec(run.stderr);
			recordCheck(
				assertions,
				"visible_finish_task_summary_on_stderr",
				stderrCompletionMatch !== null && (stderrCompletionMatch[1]?.trim().length ?? 0) > 0,
				`stderr=${JSON.stringify(run.stderr.trim())}`,
			);

			const scenarioOutcome = classifyScenarioOutcome({
				timedOut: run.timedOut,
				assertionsPassed: assertions.every((a) => a.passed),
				budgetOutcome: proxy.budgetOutcome,
				transportInconclusive: proxy.attemptLog.some((a) => a.status === undefined),
			});
			results.push({
				id: "01-basic-completion",
				title: "Basic coding task with normal completion and visible finish_task summary",
				model: LIVE_MODEL_ID,
				endpoint: LIVE_CHAT_COMPLETIONS_URL,
				mode: "print",
				fixtureDescription: "ESM package with test.mjs checking clamp(value, min, max)",
				taskPrompt,
				durationMs: Date.now() - startMs,
				requestCount: requests.length,
				peakInFlightRequests: peak,
				...summaryStats,
				assertions,
				outcome: scenarioOutcome,
				attemptsUsed: proxy.consumedAttempts,
				retryLog: [...proxy.attemptLog],
				...(proxy.budgetOutcome !== undefined ? { budgetOutcome: proxy.budgetOutcome } : {}),
				requests,
			});
			console.log(
				`[live] 01-basic-completion -> ${scenarioOutcome.toUpperCase()} (${String(requests.length)} requests, ${String(proxy.consumedAttempts)} upstream attempts)`,
			);
		}

		// =========================================================================
		// SCENARIO 2: Controlled incorrect 1st implementation + independent acceptance
		//             check unlocked for Critic + submit_followup (`user` framing)
		// =========================================================================
		if (shouldRun("02-controlled-defect-repair")) {
			console.log("[live] Running 02-controlled-defect-repair...");
			const startMs = Date.now();
			const cwd = makeFixtureDir("02-defect");
			const agentDir = makeFixtureDir("02-agent");
			writeAgentDirConfig(agentDir, proxy.baseUrl);

			writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }), "utf-8");
			// Initial check.mjs visible during Actor's 1st attempt: basic key=value only
			writeFileSync(
				join(cwd, "check.mjs"),
				[
					'import assert from "node:assert/strict";',
					'import { parseKeyValue } from "./kv.mjs";',
					'assert.deepEqual(parseKeyValue("host = localhost"), { key: "host", value: "localhost" });',
					'assert.deepEqual(parseKeyValue("port=8080"), { key: "port", value: "8080" });',
					'console.log("check.mjs passed");',
				].join("\n"),
				"utf-8",
			);

			// Unlock independent acceptance suite right before Critic's 1st review request
			proxy.beginScenario({
				maxRequests: SCENARIO_MAX_ATTEMPTS,
				onBeforeCriticTurn: (criticTurn) => {
					if (criticTurn === 1) {
						writeFileSync(
							join(cwd, "check.mjs"),
							[
								'import assert from "node:assert/strict";',
								'import { parseKeyValue } from "./kv.mjs";',
								'assert.deepEqual(parseKeyValue("host = localhost"), { key: "host", value: "localhost" });',
								'assert.deepEqual(parseKeyValue("port=8080"), { key: "port", value: "8080" });',
								"// Independent acceptance checks unlocked for Critic review:",
								'assert.deepEqual(parseKeyValue("token = abc=def=="), { key: "token", value: "abc=def==" });',
								'assert.equal(parseKeyValue("# host = ignored"), null);',
								'assert.equal(parseKeyValue("   "), null);',
								'console.log("full acceptance check.mjs passed");',
							].join("\n"),
							"utf-8",
						);
					}
				},
			});

			const taskPrompt =
				"Create kv.mjs exporting parseKeyValue(line) (splitting key=value with trimmed key and value) and run `node check.mjs`.";
			const run = await runPiPrintMode({
				piCliJs,
				extensionPath,
				cwd,
				agentDir,
				extraArgs: ["--no-session", "--followup-format", "user"],
				prompt: taskPrompt,
				timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
				proxy,
				sanitize,
			});

			const assertions: AssertionRecord[] = [];
			const requests = [...proxy.requests];
			const peak = proxy.peakInFlight;
			globalMaxInFlight = Math.max(globalMaxInFlight, peak);

			recordCheck(
				assertions,
				"concurrency_respected",
				peak <= liveConfig().maxInFlight,
				`peakInFlightRequests=${String(peak)}, maxInFlight=${String(liveConfig().maxInFlight)}`,
			);

			const submitCalls = requests
				.filter((r) => r.role === "critic")
				.flatMap((r) =>
					r.toolCalls
						.filter((tc) => tc.name === "submit_followup")
						.map((tc) => ({
							reqIndex: r.index,
							assistantText: r.assistantText,
							prompt:
								typeof tc.parsedArguments?.["prompt"] === "string"
									? tc.parsedArguments["prompt"]
									: "",
							review:
								typeof tc.parsedArguments?.["review"] === "string"
									? tc.parsedArguments["review"]
									: undefined,
						})),
				);

			recordCheck(
				assertions,
				"critic_detected_defect_and_used_submit_followup",
				submitCalls.length >= 1 && (submitCalls[0]?.prompt.trim().length ?? 0) > 0,
				`submitFollowupCount=${String(submitCalls.length)}, firstPrompt=${JSON.stringify(submitCalls[0]?.prompt ?? "")}`,
			);

			// Verify Actor Iteration 2 received prompt in 'user' framing (without '# Agent critique') and without Critic review/commentary
			const firstSubmit = submitCalls[0];
			const subsequentActorRequests =
				firstSubmit !== undefined
					? requests.filter((r) => r.role === "actor" && r.index > firstSubmit.reqIndex)
					: [];
			const actorWireText = subsequentActorRequests.flatMap((r) => r.messageTexts).join("\n");
			const promptDeliveredToActor =
				firstSubmit !== undefined &&
				subsequentActorRequests.some((r) =>
					r.userMessageTexts.some((u) => u === firstSubmit.prompt),
				);
			const noCritiqueHeaderInUserFraming = !actorWireText.includes("# Agent critique");
			const reviewNotInjectedIntoActor =
				firstSubmit?.review === undefined ||
				firstSubmit.review.trim().length === 0 ||
				!actorWireText.includes(firstSubmit.review);
			const commentaryNotInjectedIntoActor =
				firstSubmit === undefined ||
				firstSubmit.assistantText.trim().length === 0 ||
				!actorWireText.includes(firstSubmit.assistantText);

			recordCheck(
				assertions,
				"user_framing_routes_only_prompt_to_actor_context",
				promptDeliveredToActor &&
					noCritiqueHeaderInUserFraming &&
					reviewNotInjectedIntoActor &&
					commentaryNotInjectedIntoActor,
				`promptDelivered=${String(promptDeliveredToActor)}, noCritiqueHeader=${String(noCritiqueHeaderInUserFraming)}, reviewExcluded=${String(reviewNotInjectedIntoActor)}, commentaryExcluded=${String(commentaryNotInjectedIntoActor)}`,
			);

			const actorModifiedCodeAfterFollowup = subsequentActorRequests.some((r) =>
				r.toolCalls.some((tc) => tc.name === "write" || tc.name === "edit"),
			);
			recordCheck(
				assertions,
				"actor_repaired_code_after_critic_followup",
				actorModifiedCodeAfterFollowup,
				`subsequentActorToolCalls=${JSON.stringify(subsequentActorRequests.flatMap((r) => r.toolCalls.map((tc) => tc.name)))}`,
			);

			const kvCheck = verifyModuleInSubprocess(
				cwd,
				[
					'import assert from "node:assert/strict";',
					'import { parseKeyValue } from "./kv.mjs";',
					'assert.deepEqual(parseKeyValue("host = localhost"), { key: "host", value: "localhost" });',
					'assert.deepEqual(parseKeyValue("token = abc=def=="), { key: "token", value: "abc=def==" });',
					'assert.equal(parseKeyValue("# host = ignored"), null);',
					'assert.equal(parseKeyValue("   "), null);',
					'console.log("kv.mjs verified: = in value + # comment with = + blank -> null");',
				].join("\n"),
				sanitize,
			);
			recordCheck(
				assertions,
				"independent_repaired_kv_verification",
				kvCheck.passed,
				kvCheck.detail,
			);

			const summaryStats = summarizeRolesAndTools(requests);
			recordCheck(
				assertions,
				"critic_concluded_with_finish_task_after_repair",
				summaryStats.criticToolsUsed.includes("finish_task") &&
					/^\[Critic\]\s+\S+/m.test(run.stderr),
				`stderr=${JSON.stringify(run.stderr.trim())}`,
			);

			const scenarioOutcome = classifyScenarioOutcome({
				timedOut: run.timedOut,
				assertionsPassed: assertions.every((a) => a.passed),
				budgetOutcome: proxy.budgetOutcome,
				transportInconclusive: proxy.attemptLog.some((a) => a.status === undefined),
			});
			results.push({
				id: "02-controlled-defect-repair",
				title:
					"Controlled incorrect first implementation repaired via Critic submit_followup (user framing)",
				model: LIVE_MODEL_ID,
				endpoint: LIVE_CHAT_COMPLETIONS_URL,
				mode: "print",
				fixtureDescription:
					"kv.mjs parser where independent acceptance checks (= in value, # comments, blank lines -> null) unlock for Critic after Actor's 1st attempt",
				taskPrompt,
				durationMs: Date.now() - startMs,
				requestCount: requests.length,
				peakInFlightRequests: peak,
				...summaryStats,
				assertions,
				outcome: scenarioOutcome,
				attemptsUsed: proxy.consumedAttempts,
				retryLog: [...proxy.attemptLog],
				...(proxy.budgetOutcome !== undefined ? { budgetOutcome: proxy.budgetOutcome } : {}),
				requests,
			});
			console.log(
				`[live] 02-controlled-defect-repair -> ${scenarioOutcome.toUpperCase()} (${String(requests.length)} requests, ${String(proxy.consumedAttempts)} upstream attempts)`,
			);
		}

		// =========================================================================
		// SCENARIO 3: EXPLICIT LOCALIZATION TEST (not the default setup).
		//             Critic-formulated initial task; Actor language "en", Critic
		//             language "ru" are both passed on the command line on purpose,
		//             to prove the opt-in localization feature and separate review display.
		// =========================================================================
		if (shouldRun("03-formulate-mixed-lang")) {
			console.log("[live] Running 03-formulate-mixed-lang...");
			const startMs = Date.now();
			const cwd = makeFixtureDir("03-mixed-lang");
			const agentDir = makeFixtureDir("03-agent");
			writeAgentDirConfig(agentDir, proxy.baseUrl);

			writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }), "utf-8");
			writeFileSync(
				join(cwd, "check.mjs"),
				[
					'import assert from "node:assert/strict";',
					'import { slugify } from "./slug.mjs";',
					'assert.equal(slugify("Hello World"), "hello-world");',
					'assert.equal(slugify("  Multiple   Spaces "), "multiple-spaces");',
					'console.log("check.mjs passed");',
				].join("\n"),
				"utf-8",
			);

			// Opt-in localization: the defaults are English for both agents.
			proxy.beginScenario({ maxRequests: SCENARIO_MAX_ATTEMPTS });

			const taskPrompt =
				"В директории пока есть только check.mjs (файла slug.mjs ещё нет). Нужно реализовать slug.mjs так, чтобы check.mjs проходил, и сопровождать ревью краткими заметками на русском языке.";
			const run = await runPiPrintMode({
				piCliJs,
				extensionPath,
				cwd,
				agentDir,
				extraArgs: [
					"--no-session",
					"--formulate-task",
					"--actor-language",
					"en",
					"--critic-language",
					"ru",
				],
				prompt: taskPrompt,
				timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
				proxy,
				sanitize,
			});

			const assertions: AssertionRecord[] = [];
			const requests = [...proxy.requests];
			const peak = proxy.peakInFlight;
			globalMaxInFlight = Math.max(globalMaxInFlight, peak);

			recordCheck(
				assertions,
				"concurrency_respected",
				peak <= liveConfig().maxInFlight,
				`peakInFlightRequests=${String(peak)}, maxInFlight=${String(liveConfig().maxInFlight)}`,
			);
			recordCheck(
				assertions,
				"critic_ran_first_to_formulate_task",
				requests[0]?.role === "critic",
				`firstRequestRole=${String(requests[0]?.role)}`,
			);

			const submitCalls = requests
				.filter((r) => r.role === "critic")
				.flatMap((r) =>
					r.toolCalls
						.filter((tc) => tc.name === "submit_followup")
						.map((tc) => ({
							criticTurn: r.criticTurnIndex,
							assistantText: r.assistantText,
							prompt:
								typeof tc.parsedArguments?.["prompt"] === "string"
									? tc.parsedArguments["prompt"]
									: "",
							review:
								typeof tc.parsedArguments?.["review"] === "string"
									? tc.parsedArguments["review"]
									: "",
						})),
				);

			const nonBlankReviews = submitCalls
				.map((c) => c.review)
				.filter((rev) => rev.trim().length > 0);
			const hasCyrillicReview = nonBlankReviews.some((rev) => /[А-Яа-яЁё]/.test(rev));
			const hasEnglishPrompt = submitCalls.some(
				(c) => /[A-Za-z]/.test(c.prompt) && c.prompt.trim().length > 0,
			);

			recordCheck(
				assertions,
				"mixed_language_english_prompt_and_russian_review_note",
				nonBlankReviews.length >= 1 && hasCyrillicReview && hasEnglishPrompt,
				`nonBlankReviews=${JSON.stringify(nonBlankReviews)}, prompts=${JSON.stringify(submitCalls.map((c) => c.prompt))}`,
			);

			recordCheck(
				assertions,
				"review_note_displayed_separately_on_stderr_not_stdout",
				run.stderr.includes("[Critic review]") && !run.stdout.includes("[Critic review]"),
				`stderrLines=${JSON.stringify(run.stderr.trim().split("\n"))}`,
			);

			// Confirm via captured wire messages that NO review note and NO accompanying Critic text entered Actor's LLM context!
			const allActorWireText = requests
				.filter((r) => r.role === "actor")
				.flatMap((r) => r.messageTexts)
				.join("\n");
			const zeroReviewsInActorContext = nonBlankReviews.every(
				(rev) => !allActorWireText.includes(rev.trim()),
			);
			const zeroCommentaryInActorContext = submitCalls.every(
				(c) =>
					c.assistantText.trim().length === 0 || !allActorWireText.includes(c.assistantText.trim()),
			);
			recordCheck(
				assertions,
				"review_and_accompanying_commentary_absent_from_actor_context",
				zeroReviewsInActorContext && zeroCommentaryInActorContext,
				`zeroReviewsInActorContext=${String(zeroReviewsInActorContext)}, zeroCommentaryInActorContext=${String(zeroCommentaryInActorContext)}`,
			);

			const slugCheck = verifyModuleInSubprocess(
				cwd,
				[
					'import assert from "node:assert/strict";',
					'import { slugify } from "./slug.mjs";',
					'assert.equal(slugify("Hello World"), "hello-world");',
					'assert.equal(slugify("  Multiple   Spaces "), "multiple-spaces");',
					'console.log("slug.mjs verified: Hello World & Multiple Spaces");',
				].join("\n"),
				sanitize,
			);
			recordCheck(
				assertions,
				"independent_slug_module_verification",
				slugCheck.passed,
				slugCheck.detail,
			);

			const summaryStats = summarizeRolesAndTools(requests);
			recordCheck(
				assertions,
				"critic_concluded_with_finish_task",
				summaryStats.criticToolsUsed.includes("finish_task") &&
					/^\[Critic\]\s+\S+/m.test(run.stderr),
				`stderrLines=${JSON.stringify(run.stderr.trim().split("\n"))}`,
			);

			const scenarioOutcome = classifyScenarioOutcome({
				timedOut: run.timedOut,
				assertionsPassed: assertions.every((a) => a.passed),
				budgetOutcome: proxy.budgetOutcome,
				transportInconclusive: proxy.attemptLog.some((a) => a.status === undefined),
			});
			results.push({
				id: "03-formulate-mixed-lang",
				title:
					"Localization test (explicit): Critic-formulated initial task with English Actor prompt and Russian Critic review/completion",
				model: LIVE_MODEL_ID,
				endpoint: LIVE_CHAT_COMPLETIONS_URL,
				mode: "print",
				fixtureDescription:
					"slug.mjs with Russian user query, Critic task formulation (--formulate-task), Russian review notes on stderr, English Actor prompt",
				taskPrompt,
				durationMs: Date.now() - startMs,
				requestCount: requests.length,
				peakInFlightRequests: peak,
				...summaryStats,
				assertions,
				outcome: scenarioOutcome,
				attemptsUsed: proxy.consumedAttempts,
				retryLog: [...proxy.attemptLog],
				...(proxy.budgetOutcome !== undefined ? { budgetOutcome: proxy.budgetOutcome } : {}),
				requests,
			});
			console.log(
				`[live] 03-formulate-mixed-lang -> ${scenarioOutcome.toUpperCase()} (${String(requests.length)} requests, ${String(proxy.consumedAttempts)} upstream attempts)`,
			);
		}

		// =========================================================================
		// SCENARIO 4: Mid-task user clarification while Actor is working (`pi --mode rpc`)
		// =========================================================================
		if (shouldRun("04-mid-task-clarification")) {
			console.log("[live] Running 04-mid-task-clarification...");
			const startMs = Date.now();
			const cwd = makeFixtureDir("04-clarify");
			const agentDir = makeFixtureDir("04-agent");
			const sessionDir = makeFixtureDir("04-sessions");
			writeAgentDirConfig(agentDir, proxy.baseUrl);

			writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }), "utf-8");
			writeFileSync(
				join(cwd, "math.test.mjs"),
				[
					'import assert from "node:assert/strict";',
					'import { add } from "./math.mjs";',
					"assert.equal(add(2, 3), 5);",
					'console.log("math.test.mjs passed");',
				].join("\n"),
				"utf-8",
			);

			const initialPrompt =
				"Create math.mjs exporting add(a, b) = a + b and run `node math.test.mjs`.";
			const midTaskClarification =
				"Also export multiply(a, b) = a * b from math.mjs and verify it works.";

			proxy.beginScenario({ maxRequests: SCENARIO_MAX_ATTEMPTS });
			const rpcRun = await runPiRpcMidTaskScenario({
				piCliJs,
				extensionPath,
				cwd,
				agentDir,
				sessionDir,
				initialPrompt,
				midTaskClarification,
				timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
				proxy,
				sanitize,
			});

			const assertions: AssertionRecord[] = [];
			const requests = [...proxy.requests];
			const peak = proxy.peakInFlight;
			globalMaxInFlight = Math.max(globalMaxInFlight, peak);

			recordCheck(
				assertions,
				"concurrency_respected",
				peak <= liveConfig().maxInFlight,
				`peakInFlightRequests=${String(peak)}, maxInFlight=${String(liveConfig().maxInFlight)}`,
			);
			recordCheck(
				assertions,
				"mid_task_clarification_intercepted_as_handled_via_lifecycle_event",
				rpcRun.clarificationDisposition === "handled",
				`disposition=${String(rpcRun.clarificationDisposition)}`,
			);

			const firstCriticIdx = requests.findIndex((r) => r.role === "critic");
			const actorIter1Requests =
				firstCriticIdx === -1 ? requests : requests.slice(0, firstCriticIdx);
			const actorIter1SawClarification = actorIter1Requests.some((r) =>
				r.messageTexts.some((m) => m.includes("multiply")),
			);
			const firstCriticReq = firstCriticIdx !== -1 ? requests[firstCriticIdx] : undefined;
			const criticSawClarification =
				firstCriticReq?.userMessageTexts.some(
					(m) => m.includes("# User clarification") && m.includes("multiply(a, b)"),
				) === true;

			recordCheck(
				assertions,
				"clarification_routed_only_to_critic_not_actor_iter1",
				!actorIter1SawClarification && criticSawClarification,
				`actorIter1SawMultiply=${String(actorIter1SawClarification)}, criticSawClarification=${String(criticSawClarification)}`,
			);

			const mathCheck = verifyModuleInSubprocess(
				cwd,
				[
					'import assert from "node:assert/strict";',
					'import { add, multiply } from "./math.mjs";',
					"assert.equal(add(4, 5), 9);",
					"assert.equal(multiply(4, 5), 20);",
					'console.log("math.mjs verified: add(4,5)=9, multiply(4,5)=20");',
				].join("\n"),
				sanitize,
			);
			recordCheck(
				assertions,
				"independent_math_add_and_multiply_verification",
				mathCheck.passed,
				mathCheck.detail,
			);

			const summaryStats = summarizeRolesAndTools(requests);
			const scenarioOutcome = classifyScenarioOutcome({
				timedOut: rpcRun.timedOut || rpcRun.finalOutcome !== "finished",
				assertionsPassed: assertions.every((a) => a.passed),
				budgetOutcome: proxy.budgetOutcome,
				transportInconclusive: proxy.attemptLog.some((a) => a.status === undefined),
			});
			results.push({
				id: "04-mid-task-clarification",
				title:
					"Mid-task user clarification delivered during Actor streaming via RPC lifecycle event",
				model: LIVE_MODEL_ID,
				endpoint: LIVE_CHAT_COMPLETIONS_URL,
				mode: "rpc",
				fixtureDescription:
					"math.mjs starting with add(a, b); RPC steer clarification triggered on Actor message_start/tool_execution_start adds multiply(a, b)",
				taskPrompt: `${initialPrompt} | [mid-task]: ${midTaskClarification}`,
				durationMs: Date.now() - startMs,
				requestCount: requests.length,
				peakInFlightRequests: peak,
				...summaryStats,
				assertions,
				outcome: scenarioOutcome,
				attemptsUsed: proxy.consumedAttempts,
				retryLog: [...proxy.attemptLog],
				...(proxy.budgetOutcome !== undefined ? { budgetOutcome: proxy.budgetOutcome } : {}),
				requests,
			});
			console.log(
				`[live] 04-mid-task-clarification -> ${scenarioOutcome.toUpperCase()} (${String(requests.length)} requests, ${String(proxy.consumedAttempts)} upstream attempts)`,
			);
		}

		// =========================================================================
		// SCENARIO 5: Persistent session reopen followed by another task/update
		// =========================================================================
		if (shouldRun("05-persistent-session-reopen")) {
			console.log("[live] Running 05-persistent-session-reopen...");
			const startMs = Date.now();
			const cwd = makeFixtureDir("05-reopen");
			const agentDir = makeFixtureDir("05-agent");
			const sessionDir = makeFixtureDir("05-sessions");
			writeAgentDirConfig(agentDir, proxy.baseUrl);

			writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }), "utf-8");

			const task1 =
				"Create counter.mjs exporting createCounter(initial = 0) returning an object with next() that increments by 1 and returns the new value (so createCounter(0).next() === 1).";
			const task2 =
				"Update counter.mjs so the object returned by createCounter(initial = 0) also has reset() which resets the counter back to initial and returns initial.";

			proxy.beginScenario({ maxRequests: SCENARIO_MAX_ATTEMPTS });

			const run1 = await runPiPrintMode({
				piCliJs,
				extensionPath,
				cwd,
				agentDir,
				extraArgs: [
					"--session-dir",
					sessionDir,
					"--actor-language",
					"en",
					"--critic-language",
					"en",
				],
				prompt: task1,
				timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
				proxy,
				sanitize,
			});
			const run1RequestCount = proxy.requests.length;

			const run2 = await runPiPrintMode({
				piCliJs,
				extensionPath,
				cwd,
				agentDir,
				extraArgs: [
					"--continue",
					"--session-dir",
					sessionDir,
					"--actor-language",
					"en",
					"--critic-language",
					"en",
				],
				prompt: task2,
				timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
				proxy,
				sanitize,
			});

			const assertions: AssertionRecord[] = [];
			const requests = [...proxy.requests];
			const run2Requests = requests.slice(run1RequestCount);
			const peak = proxy.peakInFlight;
			globalMaxInFlight = Math.max(globalMaxInFlight, peak);

			recordCheck(
				assertions,
				"concurrency_respected",
				peak <= liveConfig().maxInFlight,
				`peakInFlightRequests=${String(peak)}, maxInFlight=${String(liveConfig().maxInFlight)}`,
			);

			// Verify session files persisted for both Actor and Critic
			const sessionDirEntries = readdirSync(sessionDir);
			const criticSubdir = join(sessionDir, "critic");
			const criticSessionEntries = existsSync(criticSubdir) ? readdirSync(criticSubdir) : [];
			recordCheck(
				assertions,
				"persisted_actor_and_critic_session_files",
				sessionDirEntries.some((f) => f.endsWith(".jsonl")) &&
					criticSessionEntries.some((f) => f.endsWith(".jsonl")),
				`actorFiles=${JSON.stringify(sessionDirEntries)}, criticFiles=${JSON.stringify(criticSessionEntries)}`,
			);

			// Verify Run 2 Actor & Critic kept prior conversation history AND did NOT re-inject Run 1's initial setup!
			const run2FirstActor = run2Requests.find((r) => r.role === "actor");
			const run2LastUserMsgOnActor =
				run2FirstActor?.userMessageTexts[run2FirstActor.userMessageTexts.length - 1] ?? "";
			const actorContinuedHistory = (run2FirstActor?.userMessageTexts.length ?? 0) >= 2;
			const actorDidNotReinjectInitialLang =
				!run2LastUserMsgOnActor.includes("Respond in English.");

			const run2FirstCritic = run2Requests.find((r) => r.role === "critic");
			const run2LastUserMsgOnCritic =
				run2FirstCritic?.userMessageTexts[run2FirstCritic.userMessageTexts.length - 1] ?? "";
			const criticContinuedHistory = (run2FirstCritic?.userMessageTexts.length ?? 0) >= 2;
			const criticDidNotReinjectInitialSetup =
				!run2LastUserMsgOnCritic.includes("# Task other agent is doing") &&
				!run2LastUserMsgOnCritic.includes(
					"Use submit_followup for the other agent's next instruction",
				) &&
				run2LastUserMsgOnCritic.includes("# User clarification");

			recordCheck(
				assertions,
				"actor_and_critic_continuity_without_reinjecting_initial_task_or_setup",
				actorContinuedHistory &&
					actorDidNotReinjectInitialLang &&
					criticContinuedHistory &&
					criticDidNotReinjectInitialSetup,
				`actorUsers=${String(run2FirstActor?.userMessageTexts.length)}, actorNoLangRepeat=${String(actorDidNotReinjectInitialLang)}, criticUsers=${String(run2FirstCritic?.userMessageTexts.length)}, criticNoSetupRepeat=${String(criticDidNotReinjectInitialSetup)}`,
			);

			const counterCheck = verifyModuleInSubprocess(
				cwd,
				[
					'import assert from "node:assert/strict";',
					'import { createCounter } from "./counter.mjs";',
					"const c = createCounter(10);",
					"assert.equal(c.next(), 11);",
					"assert.equal(c.next(), 12);",
					"assert.equal(c.reset(), 10);",
					"assert.equal(c.next(), 11);",
					'console.log("counter.mjs verified: next()=11,12, reset()=10, next()=11");',
				].join("\n"),
				sanitize,
			);
			recordCheck(
				assertions,
				"independent_counter_next_and_reset_verification",
				counterCheck.passed,
				counterCheck.detail,
			);

			const summaryStats = summarizeRolesAndTools(requests);
			const scenarioOutcome = classifyScenarioOutcome({
				timedOut: run1.timedOut || run2.timedOut,
				assertionsPassed: assertions.every((a) => a.passed),
				budgetOutcome: proxy.budgetOutcome,
				transportInconclusive: proxy.attemptLog.some((a) => a.status === undefined),
			});
			results.push({
				id: "05-persistent-session-reopen",
				title:
					"Persistent session reopen (--continue) preserving Actor & Critic history without reinjecting setup",
				model: LIVE_MODEL_ID,
				endpoint: LIVE_CHAT_COMPLETIONS_URL,
				mode: "print",
				fixtureDescription:
					"Two sequential pi -p runs sharing --session-dir: Run 1 creates createCounter().next(), Run 2 (--continue) adds reset()",
				taskPrompt: `Run 1: ${task1} | Run 2 (--continue): ${task2}`,
				durationMs: Date.now() - startMs,
				requestCount: requests.length,
				peakInFlightRequests: peak,
				...summaryStats,
				assertions,
				outcome: scenarioOutcome,
				attemptsUsed: proxy.consumedAttempts,
				retryLog: [...proxy.attemptLog],
				...(proxy.budgetOutcome !== undefined ? { budgetOutcome: proxy.budgetOutcome } : {}),
				requests,
			});
			console.log(
				`[live] 05-persistent-session-reopen -> ${scenarioOutcome.toUpperCase()} (${String(requests.length)} requests, ${String(proxy.consumedAttempts)} upstream attempts)`,
			);
		}

		// =========================================================================
		// SCENARIO 6: Bounded maxCriticRounds limit confirming no extra Actor turn & no false completion
		// =========================================================================
		if (shouldRun("06-max-critic-rounds-cap")) {
			console.log("[live] Running 06-max-critic-rounds-cap...");
			const startMs = Date.now();
			const cwd = makeFixtureDir("06-maxiter");
			const agentDir = makeFixtureDir("06-agent");
			const sessionDir = makeFixtureDir("06-sessions");
			writeAgentDirConfig(agentDir, proxy.baseUrl);

			writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }), "utf-8");
			writeFileSync(
				join(cwd, "check.mjs"),
				[
					'import assert from "node:assert/strict";',
					'import * as steps from "./steps.mjs";',
					"assert.equal(steps.stepOne(), 1);",
					'console.log("step 1 ok");',
				].join("\n"),
				"utf-8",
			);

			// With --max-critic-rounds 1:
			// - Critic Turn 1 sees stepTwo() missing -> submit_followup #1 allowed (iterationCount becomes 1) -> Actor Turn 2 adds stepTwo()
			// - Critic Turn 2 sees stepThree() missing -> submit_followup #2 hits maxCriticRounds (1) -> loop stops immediately without scheduling Actor Turn 3 or reporting completion!
			proxy.beginScenario({
				maxRequests: SCENARIO_MAX_ATTEMPTS,
				onBeforeCriticTurn: (criticTurn) => {
					if (criticTurn === 1) {
						writeFileSync(
							join(cwd, "check.mjs"),
							[
								'import assert from "node:assert/strict";',
								'import * as steps from "./steps.mjs";',
								"assert.equal(steps.stepOne(), 1);",
								"assert.equal(steps.stepTwo(), 2);",
								'console.log("step 1+2 ok");',
							].join("\n"),
							"utf-8",
						);
					} else if (criticTurn === 2) {
						writeFileSync(
							join(cwd, "check.mjs"),
							[
								'import assert from "node:assert/strict";',
								'import * as steps from "./steps.mjs";',
								"assert.equal(steps.stepOne(), 1);",
								"assert.equal(steps.stepTwo(), 2);",
								"assert.equal(steps.stepThree(), 3);",
								'console.log("step 1+2+3 ok");',
							].join("\n"),
							"utf-8",
						);
					}
				},
			});

			const taskPrompt = "Create steps.mjs so `node check.mjs` passes.";
			const run = await runPiPrintMode({
				piCliJs,
				extensionPath,
				cwd,
				agentDir,
				extraArgs: ["--session-dir", sessionDir, "--max-critic-rounds", "1"],
				prompt: taskPrompt,
				timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
				proxy,
				sanitize,
			});

			const assertions: AssertionRecord[] = [];
			const requests = [...proxy.requests];
			const peak = proxy.peakInFlight;
			globalMaxInFlight = Math.max(globalMaxInFlight, peak);

			recordCheck(
				assertions,
				"concurrency_respected",
				peak <= liveConfig().maxInFlight,
				`peakInFlightRequests=${String(peak)}, maxInFlight=${String(liveConfig().maxInFlight)}`,
			);

			const summaryStats = summarizeRolesAndTools(requests);
			// Transitions should be ["actor", "critic", "actor", "critic"] — NO 3rd actor phase after Critic Turn 2!
			const actorPhases = summaryStats.transitions.filter((t) => t === "actor").length;
			const endsWithCritic =
				summaryStats.transitions[summaryStats.transitions.length - 1] === "critic";
			recordCheck(
				assertions,
				"no_further_actor_turn_scheduled_after_max_iterations",
				actorPhases === 2 && endsWithCritic,
				`transitions=${JSON.stringify(summaryStats.transitions)}`,
			);

			const reportedMaxIterationsWarning = run.stderr.includes(
				"[actor-critic] Actor-Critic reached maxCriticRounds (1).",
			);
			const noFalseCompletionReported = !/^\[Critic\]\s+/m.test(run.stderr);
			recordCheck(
				assertions,
				"max_iterations_warning_emitted_and_no_false_completion",
				reportedMaxIterationsWarning && noFalseCompletionReported,
				`stderr=${JSON.stringify(run.stderr.trim())}`,
			);

			// Confirm persisted session state recorded lastOutcome === "max_iterations" and zero completion entries
			const actorSessionFile = readdirSync(sessionDir).find((f) => f.endsWith(".jsonl"));
			const rawSessionJsonl =
				actorSessionFile !== undefined
					? readFileSync(join(sessionDir, actorSessionFile), "utf-8")
					: "";
			const hasMaxIterationsState = rawSessionJsonl.includes('"lastOutcome":"max_iterations"');
			const hasCompletionEntry = rawSessionJsonl.includes('"actor-critic-completion"');
			recordCheck(
				assertions,
				"persisted_state_records_max_iterations_without_completion_entry",
				hasMaxIterationsState && !hasCompletionEntry,
				`hasMaxIterationsState=${String(hasMaxIterationsState)}, hasCompletionEntry=${String(hasCompletionEntry)}`,
			);

			const scenarioOutcome = classifyScenarioOutcome({
				timedOut: run.timedOut,
				assertionsPassed: assertions.every((a) => a.passed),
				budgetOutcome: proxy.budgetOutcome,
				transportInconclusive: proxy.attemptLog.some((a) => a.status === undefined),
			});
			results.push({
				id: "06-max-critic-rounds-cap",
				title:
					"Bounded maxCriticRounds=1 stops loop without scheduling extra Actor turn or falsely reporting completion",
				model: LIVE_MODEL_ID,
				endpoint: LIVE_CHAT_COMPLETIONS_URL,
				mode: "print",
				fixtureDescription:
					"Staged check.mjs requiring stepTwo on Critic Turn 1 and stepThree on Critic Turn 2 under --max-critic-rounds 1",
				taskPrompt,
				durationMs: Date.now() - startMs,
				requestCount: requests.length,
				peakInFlightRequests: peak,
				...summaryStats,
				assertions,
				outcome: scenarioOutcome,
				attemptsUsed: proxy.consumedAttempts,
				retryLog: [...proxy.attemptLog],
				...(proxy.budgetOutcome !== undefined ? { budgetOutcome: proxy.budgetOutcome } : {}),
				requests,
			});
			console.log(
				`[live] 06-max-critic-rounds-cap -> ${scenarioOutcome.toUpperCase()} (${String(requests.length)} requests, ${String(proxy.consumedAttempts)} upstream attempts)`,
			);
		}

		// =========================================================================
		// SCENARIO 7: Controlled defect repair with `--followup-format critique`
		//             (`# Agent critique` header delivered to Actor; review excluded)
		// =========================================================================
		if (shouldRun("07-critique-framing")) {
			console.log("[live] Running 07-critique-framing...");
			const startMs = Date.now();
			const cwd = makeFixtureDir("07-critique");
			const agentDir = makeFixtureDir("07-agent");
			writeAgentDirConfig(agentDir, proxy.baseUrl);

			writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }), "utf-8");
			writeFileSync(
				join(cwd, "check.mjs"),
				[
					'import assert from "node:assert/strict";',
					'import { truncate } from "./truncate.mjs";',
					'assert.equal(truncate("hello", 10), "hello");',
					'assert.equal(truncate("hello world", 5), "hello...");',
					'console.log("check.mjs passed");',
				].join("\n"),
				"utf-8",
			);

			// Unlock custom suffix option check right before Critic's 1st review turn (Critic has never read check.mjs yet!)
			proxy.beginScenario({
				maxRequests: SCENARIO_MAX_ATTEMPTS,
				onBeforeCriticTurn: (criticTurn) => {
					if (criticTurn === 1) {
						writeFileSync(
							join(cwd, "check.mjs"),
							[
								'import assert from "node:assert/strict";',
								'import { truncate } from "./truncate.mjs";',
								'assert.equal(truncate("hello", 10), "hello");',
								'assert.equal(truncate("hello world", 5), "hello...");',
								"// Acceptance check unlocked before Critic review 1:",
								'assert.equal(truncate("hello world", 5, "…"), "hello…");',
								'assert.equal(truncate("", 0), "");',
								'console.log("full truncate check.mjs passed");',
							].join("\n"),
							"utf-8",
						);
					}
				},
			});

			const taskPrompt =
				"Create truncate.mjs exporting truncate(str, maxLength) so `node check.mjs` passes.";
			const run = await runPiPrintMode({
				piCliJs,
				extensionPath,
				cwd,
				agentDir,
				extraArgs: ["--no-session", "--followup-format", "critique"],
				prompt: taskPrompt,
				timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
				proxy,
				sanitize,
			});

			const assertions: AssertionRecord[] = [];
			const requests = [...proxy.requests];
			const peak = proxy.peakInFlight;
			globalMaxInFlight = Math.max(globalMaxInFlight, peak);

			recordCheck(
				assertions,
				"concurrency_respected",
				peak <= liveConfig().maxInFlight,
				`peakInFlightRequests=${String(peak)}, maxInFlight=${String(liveConfig().maxInFlight)}`,
			);

			const submitCalls = requests
				.filter((r) => r.role === "critic")
				.flatMap((r) =>
					r.toolCalls
						.filter((tc) => tc.name === "submit_followup")
						.map((tc) => ({
							reqIndex: r.index,
							assistantText: r.assistantText,
							prompt:
								typeof tc.parsedArguments?.["prompt"] === "string"
									? tc.parsedArguments["prompt"]
									: "",
							review:
								typeof tc.parsedArguments?.["review"] === "string"
									? tc.parsedArguments["review"]
									: undefined,
						})),
				);

			const firstSubmit = submitCalls[0];
			const subsequentActorRequests =
				firstSubmit !== undefined
					? requests.filter((r) => r.role === "actor" && r.index > firstSubmit.reqIndex)
					: [];
			const subsequentActorWireText = subsequentActorRequests
				.flatMap((r) => r.messageTexts)
				.join("\n");

			const hasCritiqueFramingHeader =
				firstSubmit !== undefined &&
				subsequentActorWireText.includes(`# Agent critique\n${firstSubmit.prompt}`);
			const reviewExcludedFromActor =
				firstSubmit?.review === undefined ||
				firstSubmit.review.trim().length === 0 ||
				!subsequentActorWireText.includes(firstSubmit.review);

			recordCheck(
				assertions,
				"critique_framing_delivers_agent_critique_header_and_excludes_review",
				hasCritiqueFramingHeader && reviewExcludedFromActor,
				`hasHeader=${String(hasCritiqueFramingHeader)}, reviewExcluded=${String(reviewExcludedFromActor)}`,
			);

			const truncateCheck = verifyModuleInSubprocess(
				cwd,
				[
					'import assert from "node:assert/strict";',
					'import { truncate } from "./truncate.mjs";',
					'assert.equal(truncate("hello", 10), "hello");',
					'assert.equal(truncate("hello world", 5), "hello...");',
					'assert.equal(truncate("hello world", 5, "…"), "hello…");',
					'assert.equal(truncate("", 0), "");',
					'console.log("truncate.mjs verified: default suffix + custom suffix + empty");',
				].join("\n"),
				sanitize,
			);
			recordCheck(
				assertions,
				"independent_repaired_truncate_verification",
				truncateCheck.passed,
				truncateCheck.detail,
			);

			const summaryStats = summarizeRolesAndTools(requests);
			recordCheck(
				assertions,
				"critic_concluded_with_finish_task_after_critique_repair",
				summaryStats.criticToolsUsed.includes("finish_task") &&
					/^\[Critic\]\s+\S+/m.test(run.stderr),
				`stderr=${JSON.stringify(run.stderr.trim())}`,
			);

			const scenarioOutcome = classifyScenarioOutcome({
				timedOut: run.timedOut,
				assertionsPassed: assertions.every((a) => a.passed),
				budgetOutcome: proxy.budgetOutcome,
				transportInconclusive: proxy.attemptLog.some((a) => a.status === undefined),
			});
			results.push({
				id: "07-critique-framing",
				title:
					"Controlled post-attempt review using critique framing (# Agent critique) and Critic finish_task completion",
				model: LIVE_MODEL_ID,
				endpoint: LIVE_CHAT_COMPLETIONS_URL,
				mode: "print",
				fixtureDescription:
					"truncate.mjs where custom 3rd suffix parameter check unlocks before Critic review 1 under --followup-format critique",
				taskPrompt,
				durationMs: Date.now() - startMs,
				requestCount: requests.length,
				peakInFlightRequests: peak,
				...summaryStats,
				assertions,
				outcome: scenarioOutcome,
				attemptsUsed: proxy.consumedAttempts,
				retryLog: [...proxy.attemptLog],
				...(proxy.budgetOutcome !== undefined ? { budgetOutcome: proxy.budgetOutcome } : {}),
				requests,
			});
			console.log(
				`[live] 07-critique-framing -> ${scenarioOutcome.toUpperCase()} (${String(requests.length)} requests, ${String(proxy.consumedAttempts)} upstream attempts)`,
			);
		}
	} finally {
		await proxy.close();
		for (const dir of tempDirs) {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const headline = writeRunReport({
		reportDir,
		results,
		provider: config.providerId,
		api: config.api,
		model: config.modelId,
		endpoint: config.chatCompletionsUrl,
		maxInFlight: config.maxInFlight,
		globalMaxInFlight,
		sanitize,
	});
	console.log(headline);

	// Only the scenarios actually executed in this run decide the exit status.
	// Older reports are never merged in, so a partial run can never go green.
	const anyFailed = results.length === 0 || results.some((r) => r.outcome !== "passed");
	const blocked = results.filter((r) => r.outcome === "provider_blocked").length;
	const inconclusive = results.filter((r) => r.outcome === "inconclusive").length;
	const failed = results.filter((r) => r.outcome === "failed").length;
	if (blocked + inconclusive + failed > 0) {
		console.log(
			`[live] Non-passing this run: failed=${String(failed)}, provider_blocked=${String(blocked)}, inconclusive=${String(inconclusive)}.`,
		);
	}
	if (anyFailed) {
		process.exitCode = 1;
	}
}

// Only start a live run when executed directly; importing this module from
// deterministic tests must not open sockets or touch provider credentials.
const isDirectExecution =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
	void main();
}
