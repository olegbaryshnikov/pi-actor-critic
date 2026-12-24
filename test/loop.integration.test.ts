import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Message,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_FILE_NAME, type ConfigFile } from "../src/config.ts";
import { FINISH_TOOL, FOLLOWUP_TOOL } from "../src/core/decision.ts";
import { createActorCriticExtension } from "../src/index.ts";
import { STATE_ENTRY } from "../src/loop.ts";
import {
	COMPLETION_ENTRY,
	type CompletionEntry,
	CRITIQUE_MESSAGE,
	REVIEW_ENTRY,
	type ReviewEntry,
} from "../src/view.ts";

// -----------------------------------------------------------------------------
// Lifecycle barrier: park a Critic session initialization on an explicit gate.
// Critic sessions are the only ones that register the custom handoff tools, so
// the wrapper can identify them without touching plugin internals. Deterministic
// (no sleeps, no polling); unused gates are inert.
// -----------------------------------------------------------------------------
interface InitGate {
	readonly waitUntilEntered: () => Promise<void>;
	readonly release: () => void;
	active: boolean;
}

const activeInitGates: Array<InitGate & { entered: () => void; park: Promise<void> }> = [];

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	const realCreate = actual["createAgentSession"] as (
		options: Record<string, unknown>,
	) => Promise<unknown>;
	return {
		...actual,
		createAgentSession: async (options: Record<string, unknown>) => {
			const customTools = options["customTools"] as unknown[] | undefined;
			const isCriticSession = Array.isArray(customTools) && customTools.length > 0;
			const gate = isCriticSession ? activeInitGates.find((g) => g.active) : undefined;
			if (gate !== undefined) {
				gate.entered();
				await gate.park;
			}
			return realCreate(options);
		},
	};
});

function createInitGate(): InitGate {
	let releaseFn: (() => void) | undefined;
	let enteredFn: (() => void) | undefined;
	const park = new Promise<void>((resolvePark) => {
		releaseFn = resolvePark;
	});
	const entered = new Promise<void>((resolveEntered) => {
		enteredFn = resolveEntered;
	});
	const gate = {
		active: true,
		park,
		waitUntilEntered: async () => entered,
		release: () => {
			gate.active = false;
			releaseFn?.();
		},
		entered: () => {
			enteredFn?.();
		},
	};
	activeInitGates.push(gate);
	return gate;
}

// Interactive pre-review checkpoint: a fake TUI text-input layered over the
// harness's default print-mode UI. Partial `as never` matches the established
// uiContext pattern used elsewhere in this file; only `input` behaves, the
// rest are no-ops the plugin may call when hasUI is true. `input` forwards
// the dialog options so tests can assert the operation-scoped AbortSignal.
function createCheckpointUi(): {
	readonly ui: never;
	readonly inputTitles: string[];
	readonly inputSignals: (AbortSignal | undefined)[];
	answerWith(
		handler: (title: string, opts?: { signal?: AbortSignal }) => Promise<string | undefined>,
	): void;
} {
	const inputTitles: string[] = [];
	const inputSignals: (AbortSignal | undefined)[] = [];
	let handler: (title: string, opts?: { signal?: AbortSignal }) => Promise<string | undefined> =
		async () => undefined;
	return {
		inputTitles,
		inputSignals,
		answerWith: (next) => {
			handler = next;
		},
		ui: {
			input: (title: string, _placeholder?: string, opts?: { signal?: AbortSignal }) => {
				inputTitles.push(title);
				inputSignals.push(opts?.signal);
				return handler(title, opts);
			},
			notify: () => {},
			setStatus: () => {},
			setWorkingMessage: () => {},
			setWidget: () => {},
			onTerminalInput: () => () => {},
			theme: {
				fg: (_color: string, text: string) => text,
				bg: (_color: string, text: string) => text,
			},
		} as never,
	};
}

function getCompletionMessages(session: AgentSession): string[] {
	return session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY)
		.map((entry) => (entry.type === "custom" ? (entry.data as CompletionEntry).message : ""));
}

function getReviewEntries(session: AgentSession): ReviewEntry[] {
	return session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === REVIEW_ENTRY)
		.map((entry) =>
			entry.type === "custom" ? (entry.data as ReviewEntry) : { review: "", iteration: 0 },
		);
}

function getMessageText(message: Message): string {
	if (typeof message.content === "string") {
		return message.content;
	}
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function getUserMessages(context: TranscriptContext): string[] {
	return context.messages.filter((msg) => msg.role === "user").map(getMessageText);
}

interface HarnessOptions {
	readonly config?: ConfigFile | undefined;
	readonly persistentSession?: boolean | undefined;
	readonly existingSessionFile?: string | undefined;
	readonly cwd?: string | undefined;
	readonly agentDir?: string | undefined;
	readonly useSameModelForCritic?: boolean | undefined;
}

interface TestHarness {
	readonly cwd: string;
	readonly agentDir: string;
	readonly sessionDir: string;
	readonly actorFaux: FauxProviderHandle;
	readonly criticFaux: FauxProviderHandle;
	readonly modelRuntime: ModelRuntime;
	readonly session: AgentSession;
	dispose(): void;
}

describe("pi-actor-critic end-to-end integration", () => {
	const tempDirs: string[] = [];
	const activeSessions: AgentSession[] = [];

	function makeTempDir(prefix: string): string {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	async function createHarness(options?: HarnessOptions): Promise<TestHarness> {
		const cwd = options?.cwd ?? makeTempDir("pi-ac-work-");
		const agentDir = options?.agentDir ?? makeTempDir("pi-ac-agent-");
		const sessionDir = makeTempDir("pi-ac-sessions-");

		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			refreshOnCreate: false,
		});

		const actorFaux = fauxProvider({
			provider: "faux-actor",
			models: [{ id: "actor-v1", name: "Actor Faux" }],
		});
		const criticFaux = fauxProvider({
			provider: "faux-critic",
			models: [{ id: "critic-v1", name: "Critic Faux" }],
		});

		modelRuntime.registerNativeProvider(actorFaux.provider);
		modelRuntime.registerNativeProvider(criticFaux.provider);

		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: false },
			cacheWarming: "off",
		});

		const effectiveProgrammaticConfig: ConfigFile = {
			...(options?.useSameModelForCritic ? {} : { criticModel: "faux-critic/critic-v1" }),
			...options?.config,
		};

		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			packageCommandOutput: "capture",
			extensionFactories: [
				{
					name: "actor-critic",
					factory: createActorCriticExtension({
						config: effectiveProgrammaticConfig,
						agentDir,
						modelRuntime,
					}),
				},
			],
		});
		await resourceLoader.reload();

		const sessionManager =
			options?.existingSessionFile !== undefined
				? SessionManager.open(options.existingSessionFile)
				: options?.persistentSession
					? SessionManager.create(cwd, sessionDir)
					: SessionManager.inMemory(cwd);

		const actorModel = actorFaux.getModel("actor-v1");
		if (actorModel === undefined) {
			throw new Error("Expected actor model to exist");
		}

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: actorModel,
			thinkingLevel: "off",
			modelRuntime,
			resourceLoader,
			sessionManager,
			settingsManager,
		});

		await session.bindExtensions({ mode: "print" });
		activeSessions.push(session);

		return {
			cwd,
			agentDir,
			sessionDir,
			actorFaux,
			criticFaux,
			modelRuntime,
			session,
			dispose: () => {
				session.dispose();
			},
		};
	}

	afterEach(() => {
		for (const session of activeSessions.splice(0)) {
			session.dispose();
		}
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runs multi-iteration Actor-Critic loop in shared cwd, squashing Actor messages and sending task ONLY in first dialog", async () => {
		const harness = await createHarness();
		const actorPromptsSeen: string[][] = [];
		const criticPromptsSeen: string[][] = [];

		const task = "Create calc.mjs exporting add(a, b) that returns their sum.";

		harness.actorFaux.setResponses([
			// Actor Iteration 1, Turn 1: writes buggy implementation (a - b)
			(ctx) => {
				actorPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxText("Writing initial calc.mjs module."),
					fauxToolCall("write", {
						path: "calc.mjs",
						content: "export function add(a, b) { return a - b; }\n",
					}),
				]);
			},
			// Actor Iteration 1, Turn 2: concludes iteration 1 with second assistant message
			() => fauxAssistantMessage("Created calc.mjs with add(a, b)."),

			// Actor Iteration 2, Turn 1: fixes bug after Critic's transparent user follow-up
			(ctx) => {
				actorPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxText("Fixing subtraction bug in calc.mjs."),
					fauxToolCall("write", {
						path: "calc.mjs",
						content: "export function add(a, b) { return a + b; }\n",
					}),
				]);
			},
			// Actor Iteration 2, Turn 2: finishes fix
			() => fauxAssistantMessage("Updated add(a, b) to return a + b."),
		]);

		harness.criticFaux.setResponses([
			// Critic Iteration 1, Turn 1: inspects calc.mjs in the same working dir using `read`
			(ctx) => {
				criticPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxText("Let me inspect calc.mjs."),
					fauxToolCall("read", { path: "calc.mjs" }),
				]);
			},
			// Critic Iteration 1, Turn 2: sees `a - b` and issues follow-up prompt to Actor
			() =>
				fauxAssistantMessage(
					"calc.mjs returns `a - b` instead of `a + b`. Fix add(a, b) to return the sum.",
				),

			// Critic Iteration 2, Turn 1: reads updated calc.mjs
			(ctx) => {
				criticPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall("read", { path: "calc.mjs" })]);
			},
			// Critic Iteration 2, Turn 2: verifies fix and calls finish_task (terminating tool)
			(ctx) => {
				const lastToolMsg = ctx.messages[ctx.messages.length - 1];
				expect(lastToolMsg?.role).toBe("toolResult");
				expect(lastToolMsg ? getMessageText(lastToolMsg) : "").toContain("return a + b;");
				return fauxAssistantMessage([
					fauxToolCall(FINISH_TOOL, { summary: "Verified calc.mjs returns a + b" }),
				]);
			},
		]);

		await harness.session.prompt(task);

		// Verify final repo file state
		expect(readFileSync(join(harness.cwd, "calc.mjs"), "utf-8")).toContain("return a + b;");

		// Verify Critic's 1st dialog had task + squashed Actor iteration 1 messages + critic instruction
		expect(criticPromptsSeen.length).toBe(2);
		const criticFirstUserMsg = criticPromptsSeen[0]?.[0] ?? "";
		expect(criticFirstUserMsg).toContain(`# Task other agent is doing\n${task}`);
		expect(criticFirstUserMsg).toContain(
			"# Its output\nWriting initial calc.mjs module.\n\nCreated calc.mjs with add(a, b).",
		);
		expect(criticFirstUserMsg).toContain("You are in the same working dir.");

		// Verify Critic's 2nd dialog is continuous AND does NOT re-inject task or critic instruction!
		expect(criticPromptsSeen[1]?.length).toBe(2);
		const criticSecondUserMsg = criticPromptsSeen[1]?.[1] ?? "";
		expect(criticSecondUserMsg).toBe(
			"# Its output\nFixing subtraction bug in calc.mjs.\n\nUpdated add(a, b) to return a + b.",
		);
		expect(criticSecondUserMsg).not.toContain(task);
		expect(criticSecondUserMsg).not.toContain("# Task other agent is doing");

		// Verify Actor received transparent user message in Iteration 2 (no critique wrapper)
		expect(actorPromptsSeen[1]).toEqual([
			task,
			"calc.mjs returns `a - b` instead of `a + b`. Fix add(a, b) to return the sum.",
		]);

		// Verify Critic usage was recorded in Actor session entries without storing task text anywhere
		const entries = harness.session.sessionManager.getEntries();
		const usageEntries = entries.filter((e) => e.type === "usage" && e.kind === "critic");
		expect(usageEntries.length).toBeGreaterThan(0);

		const stateEntries = entries.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
		expect(stateEntries.length).toBeGreaterThan(0);
		for (const stateEntry of stateEntries) {
			expect(JSON.stringify(stateEntry)).not.toContain(task);
		}
	});

	it("frames Critic follow-ups explicitly as agent critique when followupAs is 'critique'", async () => {
		const harness = await createHarness({
			config: { followupAs: "critique" },
		});

		const actorPromptsSeen: string[][] = [];

		harness.actorFaux.setResponses([
			() => fauxAssistantMessage("Drafted implementation."),
			(ctx) => {
				actorPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage("Added missing input validation.");
			},
		]);

		harness.criticFaux.setResponses([
			() => fauxAssistantMessage("Validate that input is a finite number."),
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]),
		]);

		await harness.session.prompt("Implement validatePort(port).");

		expect(actorPromptsSeen[0]?.[1]).toBe(
			"# Agent critique\nValidate that input is a finite number.",
		);

		const customCritiques = harness.session.messages.filter(
			(m) => m.role === "custom" && m.customType === CRITIQUE_MESSAGE,
		);
		expect(customCritiques.length).toBe(1);
	});

	it("routes mid-task user clarifications exclusively to Critic alongside subsequent squashed output", async () => {
		const harness = await createHarness();
		const actorUserTurns: string[][] = [];
		const criticUserTurns: string[][] = [];

		let midTaskClarificationSent = false;

		// When Actor executes its tool call during Iteration 1, simulate user submitting mid-task clarification!
		harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && !midTaskClarificationSent) {
				midTaskClarificationSent = true;
				void harness.session.steer("Also export subtract(a, b).", undefined, {
					source: "interactive",
				});
			}
		});

		harness.actorFaux.setResponses([
			// Iteration 1: runs a tool call (during which user sends mid-task clarification)
			(ctx) => {
				actorUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxText("Creating math.mjs with add."),
					fauxToolCall("write", {
						path: "math.mjs",
						content: "export const add = (a, b) => a + b;\n",
					}),
				]);
			},
			(ctx) => {
				// Must NOT have received the user's mid-task steer directly!
				actorUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Finished math.mjs with add.");
			},
			// Iteration 2: receives Critic's follow-up incorporating user's clarification
			(ctx) => {
				actorUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxToolCall("write", {
						path: "math.mjs",
						content:
							"export const add = (a, b) => a + b;\nexport const subtract = (a, b) => a - b;\n",
					}),
				]);
			},
			() => fauxAssistantMessage("Added subtract(a, b) to math.mjs."),
		]);

		harness.criticFaux.setResponses([
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Please also export subtract(a, b) = a - b from math.mjs.");
			},
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]);
			},
		]);

		await harness.session.prompt("Create math.mjs exporting add(a, b).");

		// Actor turn 2 within Iteration 1 NEVER saw "Also export subtract(a, b)."
		expect(actorUserTurns[1]).toEqual(["Create math.mjs exporting add(a, b)."]);
		// Actor Iteration 2 ONLY saw Critic's follow-up
		expect(actorUserTurns[2]).toEqual([
			"Create math.mjs exporting add(a, b).",
			"Please also export subtract(a, b) = a - b from math.mjs.",
		]);

		// Critic Turn 1 received BOTH the initial task, the mid-task user clarification, and Actor's squashed output!
		expect(criticUserTurns[0]?.[0]).toContain("# User clarification\nAlso export subtract(a, b).");
		expect(readFileSync(join(harness.cwd, "math.mjs"), "utf-8")).toContain("subtract");
	});

	it("supports optional Critic task formulation from initial user query without re-injecting task later", async () => {
		const cwd = makeTempDir("pi-ac-formulate-");
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "demo-pkg", type: "module" }));

		const harness = await createHarness({
			cwd,
			config: { criticFirst: true },
		});

		const actorUserTurns: string[][] = [];
		const criticUserTurns: string[][] = [];

		harness.criticFaux.setResponses([
			// Critic Dialog 1: inspects package.json and formulates concrete task for Actor
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall("read", { path: "package.json" })]);
			},
			() => fauxAssistantMessage("Create index.js in ESM format exporting pkgName = 'demo-pkg'."),

			// Critic Dialog 2: reviews Actor's squashed output (no repeated task!) and concludes
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall("read", { path: "index.js" })]);
			},
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]),
		]);

		harness.actorFaux.setResponses([
			(ctx) => {
				actorUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxToolCall("write", {
						path: "index.js",
						content: "export const pkgName = 'demo-pkg';\n",
					}),
				]);
			},
			() => fauxAssistantMessage("Created index.js exporting pkgName."),
		]);

		await harness.session.prompt("expose package name from index");

		// Actor's first user message was Critic's formulated task, NOT the raw query!
		expect(actorUserTurns[0]).toEqual([
			"Create index.js in ESM format exporting pkgName = 'demo-pkg'.",
		]);

		// Critic Dialog 1 got `# User query`, Critic Dialog 2 got ONLY `# Its output`!
		expect(criticUserTurns[0]?.[0]).toContain("# User query\nexpose package name from index");
		expect(criticUserTurns[1]?.[1]).toBe("# Its output\nCreated index.js exporting pkgName.");
		expect(readFileSync(join(cwd, "index.js"), "utf-8")).toContain("demo-pkg");
	});

	it("resets prior session overrides when the newly loaded session has invalid saved overrides", async () => {
		const harness = await createHarness({ config: { criticLanguage: "ru" } });
		const notices: string[] = [];
		const stderrSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			notices.push(args.map(String).join(" "));
		});
		try {
			await harness.session.prompt("/actor-critic criticLanguage de-DE");
			harness.session.sessionManager.appendCustomEntry(STATE_ENTRY, {
				firstDialogCompleted: false,
				criticDialogStarted: false,
				runtimeOverrides: { notASetting: true },
			});
			await harness.session.reload();
			await harness.session.prompt("/actor-critic status");
			const status = notices.find((line) => line.includes("criticLanguage:")) ?? "";
			expect(status).toContain("criticLanguage: ru");
			expect(status).not.toContain("criticLanguage: de-DE");
		} finally {
			stderrSpy.mockRestore();
		}
	});

	it("persists and resumes both Actor and Critic continuous sessions across session reopen", async () => {
		const harness1 = await createHarness({ persistentSession: true });

		harness1.actorFaux.setResponses([() => fauxAssistantMessage("Implemented part 1.")]);
		harness1.criticFaux.setResponses([() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})])]);

		await harness1.session.prompt("Do part 1");

		const actorSessionFile = harness1.session.sessionFile;
		expect(actorSessionFile).toBeDefined();
		expect(actorSessionFile ? existsSync(actorSessionFile) : false).toBe(true);

		const stateEntry = harness1.session.sessionManager
			.getEntries()
			.find((e) => e.type === "custom" && e.customType === STATE_ENTRY);
		expect(stateEntry?.type).toBe("custom");
		const savedCriticFile =
			stateEntry?.type === "custom"
				? (stateEntry.data as { criticSessionFile?: string }).criticSessionFile
				: undefined;
		expect(savedCriticFile).toBeDefined();
		expect(savedCriticFile ? existsSync(savedCriticFile) : false).toBe(true);

		const sharedCwd = harness1.cwd;
		const sharedAgentDir = harness1.agentDir;
		harness1.dispose();

		// Reopen persisted Actor session and verify Critic resumes its continuous history from part 1!
		const harness2 = await createHarness({
			cwd: sharedCwd,
			agentDir: sharedAgentDir,
			existingSessionFile: actorSessionFile,
		});

		const criticTurnsAfterResume: string[][] = [];
		harness2.actorFaux.setResponses([() => fauxAssistantMessage("Implemented part 2.")]);
		harness2.criticFaux.setResponses([
			(ctx) => {
				criticTurnsAfterResume.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]);
			},
		]);

		await harness2.session.prompt("Now do part 2");

		// Critic's resumed session contains BOTH part 1's user turn AND part 2's user turn!
		expect(criticTurnsAfterResume[0]?.length).toBe(2);
		expect(criticTurnsAfterResume[0]?.[0]).toContain("Do part 1");
		expect(criticTurnsAfterResume[0]?.[1]).toContain("# User clarification\nNow do part 2");
		expect(criticTurnsAfterResume[0]?.[1]).toContain("# Its output\nImplemented part 2.");
		expect(criticTurnsAfterResume[0]?.[1]).not.toContain("Do part 1");
	});

	it("respects maxRounds cap and supports runtime slash commands", async () => {
		const harness = await createHarness({
			config: { maxRounds: 1 },
			useSameModelForCritic: true,
		});

		let actorCalls = 0;
		// Both Actor and Critic share faux-actor/actor-v1 when criticModel is omitted
		harness.actorFaux.setResponses([
			// Actor Iteration 1
			() => {
				actorCalls += 1;
				return fauxAssistantMessage("Attempt 1.");
			},
			// Critic Review 1 -> follow-up
			() => fauxAssistantMessage("Still missing edge case."),
			// Actor Iteration 2
			() => {
				actorCalls += 1;
				return fauxAssistantMessage("Attempt 2.");
			},
			// Critic Review 2 -> asks for another follow-up, but maxRounds=1 stops the loop!
			() => fauxAssistantMessage("One more tweak."),
		]);

		await harness.session.prompt("/actor-critic followupAs critique");
		await harness.session.prompt("Solve task");

		expect(actorCalls).toBe(2);
		const critiques = harness.session.messages.filter(
			(m) => m.role === "custom" && m.customType === CRITIQUE_MESSAGE,
		);
		expect(critiques.length).toBe(1);
		// Reaching maxRounds must NOT emit a completion entry
		expect(getCompletionMessages(harness.session)).toEqual([]);

		// Disabling via /actor-critic off skips Critic completely on subsequent prompts
		await harness.session.prompt("/actor-critic off");
		harness.actorFaux.setResponses([
			() => {
				actorCalls += 1;
				return fauxAssistantMessage("Single pass without Critic.");
			},
		]);
		await harness.session.prompt("Run without critic");
		expect(actorCalls).toBe(3);
	});

	it("loads cleanly in the installed pi CLI binary via jiti with all extension flags registered", () => {
		const extensionPath = resolve(import.meta.dirname, "../src/index.ts");
		const piCliJs = resolve(
			import.meta.dirname,
			"../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
		);
		const nodeBinDir = dirname(process.execPath);

		const helpOutput = execFileSync(
			process.execPath,
			[piCliJs, "--no-extensions", "-e", extensionPath, "--help"],
			{
				encoding: "utf-8",
				env: {
					...process.env,
					PATH: `${nodeBinDir}:${process.env["PATH"] ?? ""}`,
					PI_OFFLINE: "1",
				},
			},
		);

		expect(helpOutput).toContain("--actor-critic");
		expect(helpOutput).toContain("--no-actor-critic");
		expect(helpOutput).toContain("--followup-as");
		expect(helpOutput).toContain("--mid-task-input");
		expect(helpOutput).toContain("--critic-first");
		expect(helpOutput).toContain("--max-rounds");
		expect(helpOutput).toContain("--actor-language");
		expect(helpOutput).toContain("--critic-language");
		expect(helpOutput).toContain("--critic-model");
		expect(helpOutput).toContain("--critic-thinking");
	});

	it("steers Critic directly when a mid-task user clarification arrives while Critic is actively reviewing", async () => {
		const harness = await createHarness();
		const criticUserTurns: string[][] = [];
		let clarificationSentDuringCritic = false;

		harness.actorFaux.setResponses([
			() => fauxAssistantMessage("Initial draft complete."),
			() => fauxAssistantMessage("Updated with uppercase support."),
		]);

		harness.criticFaux.setResponses([
			// Critic Turn 1, Step 1: calls ls; while Critic runs, user submits clarification to Actor session!
			() => {
				if (!clarificationSentDuringCritic) {
					clarificationSentDuringCritic = true;
					void harness.session.steer("Make output uppercase.", undefined, {
						source: "interactive",
					});
				}
				return fauxAssistantMessage([fauxToolCall("ls", { path: "." })]);
			},
			// Critic Turn 1, Step 2: receives steered clarification in the same Critic run!
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Ensure output is converted to uppercase.");
			},
			// Critic Turn 2: concludes task
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]),
		]);

		await harness.session.prompt("Build formatter.");

		expect(
			criticUserTurns[0]?.some((m) => m.includes("# User clarification\nMake output uppercase.")),
		).toBe(true);
	});

	it("executes a full multi-iteration Actor-Critic loop through the real pi CLI in print mode (-p)", () => {
		const extensionPath = resolve(import.meta.dirname, "../src/index.ts");
		const piCliJs = resolve(
			import.meta.dirname,
			"../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
		);
		const nodeBinDir = dirname(process.execPath);
		const workDir = makeTempDir("pi-ac-cli-e2e-");
		const agentDir = makeTempDir("pi-ac-cli-agent-");
		const mockProviderExt = join(agentDir, "mock-provider.ts");

		writeFileSync(
			mockProviderExt,
			`
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
	const faux = fauxProvider({
		provider: "cli-mock",
		models: [{ id: "m1", name: "CLI Mock" }],
	});
	faux.setResponses([
		// 1. Actor iteration 1: writes wrong content
		fauxAssistantMessage([
			fauxText("Writing draft hello.txt"),
			fauxToolCall("write", { path: "hello.txt", content: "wrong" }),
		]),
		fauxAssistantMessage("Wrote draft hello.txt."),
		// 2. Critic review 1: reads hello.txt and issues follow-up
		fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" })]),
		fauxAssistantMessage("hello.txt contains 'wrong'; change it to 'hello world'."),
		// 3. Actor iteration 2: fixes hello.txt
		fauxAssistantMessage([
			fauxToolCall("write", { path: "hello.txt", content: "hello world" }),
		]),
		fauxAssistantMessage("Updated hello.txt to hello world."),
		// 4. Critic review 2: reads hello.txt and calls finish_task
		fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" })]),
		fauxAssistantMessage([fauxToolCall("finish_task", {})]),
	]);
	pi.registerProvider(faux.provider);
}
`,
		);

		const stdout = execFileSync(
			process.execPath,
			[
				piCliJs,
				"-p",
				"--no-session",
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"--no-context-files",
				"--agent-dir",
				agentDir,
				"-e",
				mockProviderExt,
				"-e",
				extensionPath,
				"--model",
				"cli-mock/m1",
				"Create hello.txt with 'hello world'",
			],
			{
				cwd: workDir,
				encoding: "utf-8",
				env: {
					...process.env,
					PATH: `${nodeBinDir}:${process.env["PATH"] ?? ""}`,
					PI_OFFLINE: "1",
				},
			},
		);

		expect(stdout).toContain("Updated hello.txt to hello world.");
		expect(readFileSync(join(workDir, "hello.txt"), "utf-8")).toBe("hello world");
	});

	it("supports a mixed-language loop (Actor in English, Critic in Russian) without altering user/Actor content or re-injecting task/language on later iterations", async () => {
		const harness = await createHarness({
			config: {
				actorLanguage: "en-US",
				criticLanguage: "ru-RU",
				followupAs: "critique",
			},
		});

		const actorUserTurns: string[][] = [];
		const criticUserTurns: string[][] = [];

		const verbatimTask = "Implement `slugify(input)` in `src/slug.mjs` preserving ASCII hyphens.";
		const iter1CodeSummary =
			"Created `src/slug.mjs` with `export const slugify = (s) => s.toLowerCase();`";
		const iter2CodeSummary =
			"Updated `src/slug.mjs` to collapse whitespace into `-` and trim edges.";

		let sentClarification = false;
		harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && !sentClarification) {
				sentClarification = true;
				void harness.session.steer("Collapse consecutive spaces into a single `-`.", undefined, {
					source: "interactive",
				});
			}
		});

		harness.actorFaux.setResponses([
			// Actor Iteration 1, Turn 1
			(ctx) => {
				actorUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxToolCall("write", {
						path: "slug.mjs",
						content: "export const slugify = (s) => s.toLowerCase();\n",
					}),
				]);
			},
			// Actor Iteration 1, Turn 2
			() => fauxAssistantMessage(iter1CodeSummary),
			// Actor Iteration 2
			(ctx) => {
				actorUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxToolCall("write", {
						path: "slug.mjs",
						content:
							"export const slugify = (s) => s.trim().toLowerCase().replace(/\\s+/g, '-');\n",
					}),
				]);
			},
			() => fauxAssistantMessage(iter2CodeSummary),
		]);

		harness.criticFaux.setResponses([
			// Critic Iteration 1: receives Russian headings + Russian mixed-language instruction, writes English follow-up for Actor
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage(
					"Replace whitespace runs with a single `-` and trim leading/trailing spaces in `slug.mjs`.",
				);
			},
			// Critic Iteration 2: receives ONLY `# Его вывод` + verbatim iter 2 output, then finishes
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]);
			},
		]);

		await harness.session.prompt(verbatimTask);

		// 1. Actor's initial prompt had verbatim task + one-time English preference
		expect(actorUserTurns[0]).toEqual([`${verbatimTask}\n\nRespond in English.`]);

		// 2. Critic's first dialog was in Russian, preserved original task (WITHOUT Actor's "Respond in English." suffix!)
		//    and preserved squashed Actor output & user clarification verbatim
		const criticFirstMsg = criticUserTurns[0]?.[0] ?? "";
		expect(criticFirstMsg).toContain(`# Задача другого агента\n${verbatimTask}`);
		expect(criticFirstMsg).not.toContain("Respond in English.");
		expect(criticFirstMsg).toContain(
			"# Уточнение пользователя\nCollapse consecutive spaces into a single `-`.",
		);
		expect(criticFirstMsg).toContain(`# Его вывод\n${iter1CodeSummary}`);
		expect(criticFirstMsg).toContain("submit_followup");
		expect(criticFirstMsg).toContain("finish_task");
		expect(criticFirstMsg).toContain(
			"Используй русский язык как рабочий и для review, но prompt для другого агента пиши на языке: English.",
		);

		// 3. Actor Iteration 2 received Critic follow-up framed with Actor's English `# Agent critique` header (NOT Russian!)
		expect(actorUserTurns[1]?.[1]).toBe(
			"# Agent critique\nReplace whitespace runs with a single `-` and trim leading/trailing spaces in `slug.mjs`.",
		);

		// 4. Critic Iteration 2 received ONLY `# Его вывод` + verbatim iter 2 output — no repeated task or language reminder!
		const criticSecondMsg = criticUserTurns[1]?.[1] ?? "";
		expect(criticSecondMsg).toBe(`# Его вывод\n${iter2CodeSummary}`);
		expect(criticSecondMsg).not.toContain(verbatimTask);
		expect(criticSecondMsg).not.toContain("English");

		// 5. Runtime /actor-critic language commands update recipient headers dynamically without re-injecting task/language setup
		await harness.session.prompt("/actor-critic actorLanguage es-MX");
		await harness.session.prompt("/actor-critic criticLanguage de-DE");
		harness.actorFaux.setResponses([
			() => fauxAssistantMessage("Iter 1 after runtime lang switch."),
			(ctx) => {
				actorUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Iter 2 after runtime lang switch.");
			},
		]);
		harness.criticFaux.setResponses([
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Validate empty string input.");
			},
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]),
		]);
		await harness.session.prompt("Handle empty string.");

		// Critic (recipient: German) gets German clarification & output headers without repeating setup
		const germanCriticMsg = criticUserTurns[2]?.[2] ?? "";
		expect(germanCriticMsg).toContain("# Klarstellung des Benutzers\nHandle empty string.");
		expect(germanCriticMsg).toContain("# Seine Ausgabe\nIter 1 after runtime lang switch.");
		// Actor (recipient: Spanish) gets Spanish critique header (# Crítica del agente)
		expect(actorUserTurns[2]?.[3]).toBe("# Crítica del agente\nValidate empty string input.");
	});

	it("supports mixed-language Critic task formulation (criticFirst: true) across initial and follow-up tasks", async () => {
		const harness = await createHarness({
			config: {
				actorLanguage: "en",
				criticLanguage: "ru",
				criticFirst: true,
			},
		});

		const actorUserTurns: string[][] = [];
		const criticUserTurns: string[][] = [];

		harness.criticFaux.setResponses([
			// Task 1, Critic Formulate (first dialog)
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Create version.mjs exporting VERSION = '1.0.0'.");
			},
			// Task 1, Critic Review
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]);
			},
			// Task 2 (subsequent idle prompt in same continuous session), Critic Formulate
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Also export BUILD = 2 from version.mjs.");
			},
			// Task 2, Critic Review
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]);
			},
		]);

		harness.actorFaux.setResponses([
			(ctx) => {
				actorUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Exported VERSION = '1.0.0'.");
			},
			(ctx) => {
				actorUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Exported BUILD = 2.");
			},
		]);

		await harness.session.prompt("добавь модуль версии");
		await harness.session.prompt("теперь добавь номер сборки");

		// Critic Dialog 1 got Russian query header + Russian formulateTask + mixed-language instruction for English Actor
		expect(criticUserTurns[0]?.[0]).toContain("# Запрос пользователя\nдобавь модуль версии");
		expect(criticUserTurns[0]?.[0]).toContain("submit_followup");
		expect(criticUserTurns[0]?.[0]).toContain(
			"Используй русский язык как рабочий и для review, но prompt для другого агента пиши на языке: English.",
		);

		// Actor Dialog 1 got Critic's formulated task + one-time "Respond in English."
		expect(actorUserTurns[0]).toEqual([
			"Create version.mjs exporting VERSION = '1.0.0'.\n\nRespond in English.",
		]);

		// Critic Dialog 2 (review of Task 1) got ONLY `# Его вывод` + verbatim output
		expect(criticUserTurns[1]?.[1]).toBe("# Его вывод\nExported VERSION = '1.0.0'.");

		// Critic Dialog 3 (formulating Task 2) got concise Russian follow-up formulation prompt WITHOUT repeating initial setup or language reminder
		expect(criticUserTurns[2]?.[2]).toContain("# Запрос пользователя\nтеперь добавь номер сборки");
		expect(criticUserTurns[2]?.[2]).not.toContain("English");

		// Actor Dialog 2 got Critic's second formulated task WITHOUT repeating "Respond in English."
		expect(actorUserTurns[1]?.[1]).toBe("Also export BUILD = 2 from version.mjs.");
	});

	it("treats empty Critic output without finish_task as an explicit inconclusive error rather than task completion", async () => {
		const harness = await createHarness();
		let actorCalls = 0;

		harness.actorFaux.setResponses([
			() => {
				actorCalls += 1;
				return fauxAssistantMessage("Wrote partial implementation.");
			},
		]);

		// Critic inspects a file in step 1, then emits empty/whitespace-only output in step 2 without calling finish_task
		harness.criticFaux.setResponses([
			() =>
				fauxAssistantMessage([
					fauxText("Inspecting workspace..."),
					fauxToolCall("ls", { path: "." }),
				]),
			() => fauxAssistantMessage("   \n\t  "),
		]);

		await harness.session.prompt("Implement feature.");

		// Actor must NOT receive a second turn or a bogus "Inspecting workspace..." follow-up, nor a completion entry
		expect(actorCalls).toBe(1);
		expect(getCompletionMessages(harness.session)).toEqual([]);

		const stateEntries = harness.session.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
		const lastState = stateEntries[stateEntries.length - 1];
		expect(lastState?.type).toBe("custom");
		const stateData =
			lastState?.type === "custom"
				? (lastState.data as { lastOutcome?: string; lastError?: string })
				: undefined;
		expect(stateData?.lastOutcome).toBe("inconclusive");
		expect(stateData?.lastError).toMatch(/without calling submit_followup or finish_task/);

		// Also verify criticFirst: true when Critic emits empty output without finish_task
		const formulateHarness = await createHarness({
			config: { criticFirst: true },
		});
		let formulateActorCalls = 0;
		formulateHarness.actorFaux.setResponses([
			() => {
				formulateActorCalls += 1;
				return fauxAssistantMessage("Should not run.");
			},
		]);
		formulateHarness.criticFaux.setResponses([() => fauxAssistantMessage("")]);

		await formulateHarness.session.prompt("Formulate something.");

		expect(formulateActorCalls).toBe(0);
		// Must NOT emit a fake completion entry or critique message
		expect(getCompletionMessages(formulateHarness.session)).toEqual([]);
		expect(
			formulateHarness.session.messages.some(
				(m) => m.role === "custom" && m.customType === CRITIQUE_MESSAGE,
			),
		).toBe(false);
		const formulateStates = formulateHarness.session.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
		const lastFormulateState = formulateStates[formulateStates.length - 1];
		const formulateData =
			lastFormulateState?.type === "custom"
				? (lastFormulateState.data as { lastOutcome?: string; lastError?: string })
				: undefined;
		expect(formulateData?.lastOutcome).toBe("inconclusive");
		expect(formulateData?.lastError).toMatch(/without calling submit_followup or finish_task/);
	});

	it("preserves whitespace-sensitive tasks, clarifications, Actor outputs, and Critic follow-ups verbatim end-to-end", async () => {
		const harness = await createHarness({
			config: {
				actorLanguage: "en",
				criticLanguage: "en",
				followupAs: "critique",
			},
		});

		const actorPromptsSeen: string[][] = [];
		const criticPromptsSeen: string[][] = [];

		const wsTask = "  Write Makefile rule:\n\ttest:\n\t\tpytest -q  \n";
		const wsActorOut = "  Drafted rule:\n\ttest:\n\t\tpytest   \n";
		const wsCriticFollowUp = "    Add `-q` flag:\n\ttest:\n\t\tpytest -q  \n";

		harness.actorFaux.setResponses([
			(ctx) => {
				actorPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage(wsActorOut);
			},
			(ctx) => {
				actorPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage("  Updated Makefile.  \n");
			},
		]);

		harness.criticFaux.setResponses([
			(ctx) => {
				criticPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage(wsCriticFollowUp);
			},
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]),
		]);

		await harness.session.prompt(wsTask);

		// Actor's initial prompt kept leading spaces, tab-indented lines, and trailing spaces/newline before "\n\nRespond in English."
		expect(actorPromptsSeen[0]?.[0]).toBe(`${wsTask}\n\nRespond in English.`);
		// Critic received untrimmed wsTask and untrimmed wsActorOut, plus initial clarity guidance
		expect(criticPromptsSeen[0]?.[0]).toContain(`# Task other agent is doing\n${wsTask}`);
		expect(criticPromptsSeen[0]?.[0]).toContain(`# Its output\n${wsActorOut}`);
		expect(criticPromptsSeen[0]?.[0]).toContain("Keep it clear, but simplify as possible.");
		// Actor received untrimmed wsCriticFollowUp under `# Agent critique`
		expect(actorPromptsSeen[1]?.[1]).toBe(`# Agent critique\n${wsCriticFollowUp}`);
	});

	it("recovers cleanly from Critic initialization/execution exceptions in review mode without swallowing subsequent prompts or replaying failed tasks", async () => {
		const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const harness = await createHarness({
				config: {
					criticModel: "missing-provider/nonexistent-model",
				},
			});

			const actorTurns: string[][] = [];
			const criticTurns: string[][] = [];

			harness.actorFaux.setResponses([
				(ctx) => {
					actorTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage("Actor output for task ONE.");
				},
				(ctx) => {
					actorTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage("Actor output for task TWO.");
				},
				(ctx) => {
					actorTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage("Actor output for task THREE (iter 1).");
				},
				(ctx) => {
					actorTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage("Actor output for task THREE (iter 2).");
				},
			]);

			harness.criticFaux.setResponses([
				(ctx) => {
					criticTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage("Add edge-case check to task THREE.");
				},
				(ctx) => {
					criticTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]);
				},
			]);

			// 1. Task 1 fails Critic model resolution during agent_before_settle
			await harness.session.prompt("Implement task ONE");
			expect(actorTurns).toHaveLength(1);
			expect(criticTurns).toHaveLength(0);
			expect(getCompletionMessages(harness.session)).toEqual([]);

			const statesAfterTask1 = harness.session.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
			const state1 = statesAfterTask1[statesAfterTask1.length - 1];
			const state1Data =
				state1?.type === "custom"
					? (state1.data as { lastOutcome?: string; lastError?: string })
					: undefined;
			expect(state1Data?.lastOutcome).toBe("error");
			expect(state1Data?.lastError).toMatch(
				/Critic model "missing-provider\/nonexistent-model" could not be resolved/,
			);

			// 2. Subsequent prompt BEFORE fixing config must NOT be swallowed into pendingClarifications
			await harness.session.prompt("Implement task TWO");
			expect(actorTurns).toHaveLength(2);
			expect(actorTurns[1]?.[1]).toBe("Implement task TWO");
			expect(criticTurns).toHaveLength(0);

			// 3. Correct Critic configuration via /actor-critic criticModel and run Task 3
			await harness.session.prompt("/actor-critic criticModel faux-critic/critic-v1");
			await harness.session.prompt("Implement task THREE");

			// Actor ran Task 3 + Critic's follow-up
			expect(actorTurns).toHaveLength(4);
			expect(criticTurns).toHaveLength(2);

			// Critic received ONLY Task 3 — neither Task 1 nor Task 2 was replayed or re-injected
			expect(criticTurns[0]?.[0]).toContain("# Task other agent is doing\nImplement task THREE");
			expect(criticTurns[0]?.[0]).not.toContain("Implement task ONE");
			expect(criticTurns[0]?.[0]).not.toContain("Implement task TWO");

			const statesAfterTask3 = harness.session.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
			const state3 = statesAfterTask3[statesAfterTask3.length - 1];
			const state3Data =
				state3?.type === "custom"
					? (state3.data as { lastOutcome?: string; lastError?: string })
					: undefined;
			expect(state3Data?.lastOutcome).toBe("finished");
			expect(state3Data?.lastError).toBeUndefined();

			// Also verify runtime execution exceptions inside session.prompt (e.g. unauthenticated built-in provider)
			await harness.session.prompt("/actor-critic criticModel anthropic/claude-sonnet-4-6");
			harness.actorFaux.setResponses([() => fauxAssistantMessage("Actor output for task FOUR.")]);
			await harness.session.prompt("Implement task FOUR");

			const statesAfterTask4 = harness.session.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
			const state4 = statesAfterTask4[statesAfterTask4.length - 1];
			const state4Data =
				state4?.type === "custom"
					? (state4.data as { lastOutcome?: string; lastError?: string })
					: undefined;
			expect(state4Data?.lastOutcome).toBe("error");
			expect(state4Data?.lastError).toMatch(/No API key found|anthropic/i);
		} finally {
			stderrSpy.mockRestore();
		}
	});

	it("recovers cleanly from Critic exceptions in criticFirst mode without claiming completion or replaying failed queries", async () => {
		const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const harness = await createHarness({
				config: {
					criticFirst: true,
					criticModel: "missing-provider/nonexistent-model",
				},
			});

			const actorTurns: string[][] = [];
			const criticTurns: string[][] = [];

			harness.actorFaux.setResponses([
				(ctx) => {
					actorTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage("Implemented formulated task TWO.");
				},
			]);

			harness.criticFaux.setResponses([
				(ctx) => {
					criticTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage("Concrete task for query TWO.");
				},
				(ctx) => {
					criticTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]);
				},
			]);

			// 1. Query 1 fails Critic setup during input formulation
			await harness.session.prompt("Formulate query ONE");
			expect(actorTurns).toHaveLength(0);
			expect(criticTurns).toHaveLength(0);
			// Must NOT emit a fake completion entry or critique message
			expect(getCompletionMessages(harness.session)).toEqual([]);
			expect(
				harness.session.messages.some(
					(m) => m.role === "custom" && m.customType === CRITIQUE_MESSAGE,
				),
			).toBe(false);

			// 2. Subsequent prompt BEFORE fixing config must NOT be swallowed into pendingClarifications
			await harness.session.prompt("Formulate query TWO before fix");
			expect(actorTurns).toHaveLength(0);

			// 3. Fix Critic model via /actor-critic criticModel and submit Query 3
			await harness.session.prompt("/actor-critic criticModel faux-critic/critic-v1");
			await harness.session.prompt("Formulate query THREE");

			expect(actorTurns).toHaveLength(1);
			expect(actorTurns[0]).toEqual(["Concrete task for query TWO."]);
			expect(criticTurns).toHaveLength(2);
			// Critic received ONLY Query 3 with full initial instructions — prior failed queries were never replayed
			expect(criticTurns[0]?.[0]).toContain("# User query\nFormulate query THREE");
			expect(criticTurns[0]?.[0]).not.toContain("Formulate query ONE");
			expect(criticTurns[0]?.[0]).not.toContain("Formulate query TWO");
		} finally {
			stderrSpy.mockRestore();
		}
	});

	it("preserves and restores lastOutcome and lastError across session reopen and exposes them in /actor-critic status", async () => {
		const stderrLines: string[] = [];
		const stderrSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			stderrLines.push(args.map((a) => String(a)).join(" "));
		});

		try {
			const sharedWorkspace = makeTempDir("pi-ac-reopen-diag-ws-");
			const sharedAgentDir = makeTempDir("pi-ac-reopen-diag-agent-");

			// Session 1: fails Critic resolution and persists lastOutcome + lastError to .jsonl
			const session1 = await createHarness({
				cwd: sharedWorkspace,
				agentDir: sharedAgentDir,
				persistentSession: true,
				config: {
					criticModel: "missing-provider/nonexistent-model",
				},
			});
			session1.actorFaux.setResponses([() => fauxAssistantMessage("Drafted implementation.")]);

			await session1.session.prompt("Build initial draft");

			const actorSessionFile = session1.session.sessionFile;
			expect(actorSessionFile).toBeDefined();
			session1.session.dispose();

			// Session 2: reopen the persisted .jsonl session and inspect `/actor-critic status`
			stderrLines.length = 0;
			const session2 = await createHarness({
				cwd: sharedWorkspace,
				agentDir: sharedAgentDir,
				existingSessionFile: actorSessionFile,
				config: {
					criticModel: "missing-provider/nonexistent-model",
				},
			});

			const notifications: Array<{ message: string; level?: string | undefined }> = [];
			await session2.session.bindExtensions({
				uiContext: {
					notify: (message: string, type?: "info" | "warning" | "error") => {
						notifications.push({ message, level: type });
					},
					setStatus: () => {},
					setWorkingMessage: () => {},
					setWidget: () => {},
					onTerminalInput: () => () => {},
					theme: {
						fg: (_color: string, text: string) => text,
						bg: (_color: string, text: string) => text,
					},
				} as never,
			});

			await session2.session.prompt("/actor-critic status");

			const statusNotice = notifications.find((n) => n.message.includes("lastOutcome:"));
			expect(statusNotice).toBeDefined();
			expect(statusNotice?.message).toContain("lastOutcome: error");
			expect(statusNotice?.message).toContain(
				'lastError: Critic model "missing-provider/nonexistent-model" could not be resolved',
			);

			// Changing another setting via /actor-critic preserves restored lastOutcome and lastError
			await session2.session.prompt("/actor-critic maxRounds 4");
			notifications.length = 0;
			await session2.session.prompt("/actor-critic status");
			const updatedStatus = notifications.find((n) => n.message.includes("lastOutcome:"));
			expect(updatedStatus?.message).toContain("maxRounds: 4");
			expect(updatedStatus?.message).toContain("lastOutcome: error");
			expect(updatedStatus?.message).toContain(
				'lastError: Critic model "missing-provider/nonexistent-model" could not be resolved',
			);

			session2.session.dispose();
		} finally {
			stderrSpy.mockRestore();
		}
	});

	it("visibly reports Critic failures on stderr in real pi -p print mode without claiming completion", () => {
		const extensionPath = resolve(import.meta.dirname, "../src/index.ts");
		const piCliJs = resolve(
			import.meta.dirname,
			"../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
		);
		const nodeBinDir = dirname(process.execPath);
		const workDir = makeTempDir("pi-ac-print-mode-");
		const agentDir = makeTempDir("pi-ac-print-agent-");
		const mockProviderExt = join(agentDir, "mock-provider.ts");

		writeFileSync(
			mockProviderExt,
			`
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
	const faux = fauxProvider({
		provider: "faux-print",
		models: [{ id: "actor-v1", name: "Print Actor" }],
	});
	faux.setResponses([fauxAssistantMessage("Actor finished work.")]);
	pi.registerProvider(faux.provider);
}
`,
		);

		const baseArgs = [
			piCliJs,
			"-p",
			"--no-session",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"--no-context-files",
			"--agent-dir",
			agentDir,
			"-e",
			mockProviderExt,
			"-e",
			extensionPath,
			"--model",
			"faux-print/actor-v1",
			"--critic-model",
			"missing-provider/nonexistent-model",
		];

		const env = {
			...process.env,
			PATH: `${nodeBinDir}:${process.env["PATH"] ?? ""}`,
			PI_OFFLINE: "1",
		};

		// 1. Standard review mode in `pi -p`: Actor runs, Critic fails -> stderr reports error, never claims Critic completion
		const reviewRun = spawnSync(process.execPath, [...baseArgs, "Run print-mode task"], {
			cwd: workDir,
			encoding: "utf-8",
			env,
			timeout: 20_000,
		});

		expect(reviewRun.status).toBe(0);
		expect(reviewRun.stdout.trim()).toBe("Actor finished work.");
		expect(reviewRun.stderr).toContain(
			'[actor-critic] Critic model "missing-provider/nonexistent-model" could not be resolved',
		);
		expect(reviewRun.stdout).not.toContain("Critic concluded task");
		expect(reviewRun.stdout).not.toContain("Task finished");
		expect(reviewRun.stderr).not.toContain("[Critic]");
		expect(reviewRun.stderr).not.toContain("Task finished");

		// 2. criticFirst mode in `pi -p`: Critic fails before Actor -> stdout stays empty (never claims completion) and stderr visibly reports failure
		const formulateRun = spawnSync(
			process.execPath,
			[...baseArgs, "--critic-first", "--", "Run print-mode formulated task"],
			{
				cwd: workDir,
				encoding: "utf-8",
				env,
				timeout: 20_000,
			},
		);

		expect(formulateRun.status).toBe(0);
		expect(formulateRun.stdout.trim()).toBe("");
		expect(formulateRun.stderr).toContain(
			'[actor-critic] Critic model "missing-provider/nonexistent-model" could not be resolved',
		);
		expect(formulateRun.stdout).not.toContain("Task finished");
		expect(formulateRun.stderr).not.toContain("[Critic]");
		expect(formulateRun.stderr).not.toContain("Task finished");
	});

	it("runs end-to-end with inline and UTF-8 file templates, custom language/clarity instructions, first-dialog-only setup, and verbatim template-like user content", async () => {
		const agentDir = makeTempDir("pi-ac-tpl-agent-");
		mkdirSync(join(agentDir, "prompts"), { recursive: true });

		writeFileSync(
			join(agentDir, "prompts", "critic-initial.md"),
			[
				"<initial-task>",
				"{{task}}",
				"</initial-task>",
				"",
				"{{clarifications}}",
				"",
				"<actor-output>",
				"{{output}}",
				"</actor-output>",
				"",
				"Verify and call finish_task. {{clarityInstruction}}",
				"{{languageInstruction}}",
			].join("\n"),
			"utf-8",
		);

		writeFileSync(
			join(agentDir, "prompts", "critic-review.md"),
			"{{clarifications}}\n\n<subsequent-output>\n{{output}}\n</subsequent-output>",
			"utf-8",
		);

		writeFileSync(
			join(agentDir, CONFIG_FILE_NAME),
			JSON.stringify({
				followupAs: "critique",
				actorLanguage: "en",
				criticLanguage: "ru",
				prompts: {
					actorInitial: "[Actor Init]\n{{task}}\n\n{{languageInstruction}}",
					actorLanguageInstruction: "Reply in {{language}} only.",
					clarityInstruction: "Кратко и по делу.",
					criticMixedLanguage: "Думай на {{criticLanguage}}, отвечай агенту на {{language}}.",
					criticInitialReview: { file: "./prompts/critic-initial.md" },
					criticReview: { file: "./prompts/critic-review.md" },
					clarification: "<user-note>\n{{clarifications}}\n</user-note>",
					critique: "<critic-feedback>\n{{followup}}\n</critic-feedback>",
				},
			}),
			"utf-8",
		);

		const harness = await createHarness({ agentDir });
		const actorPrompts: string[][] = [];
		const criticPrompts: string[][] = [];

		const taskWithBraces = "  Implement Mustache helper rendering `{{task}}` & `{{unknown}}` $&  ";
		const out1WithBraces = "  Drafted `render('{{output}} {{clarifications}}')`  ";
		const out2WithBraces = "  Added `$&` and `{{followup}}` unit tests.  ";
		const critiqueWithBraces = "  Test literal `{{followup}}` and `$$` too.  ";

		let queuedMidTaskNote = false;
		harness.session.subscribe((event) => {
			if (!queuedMidTaskNote && event.type === "turn_start") {
				queuedMidTaskNote = true;
			}
		});

		harness.actorFaux.setResponses([
			(ctx) => {
				actorPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage(out1WithBraces);
			},
			(ctx) => {
				actorPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage(out2WithBraces);
			},
			(ctx) => {
				actorPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage("Second task complete.");
			},
		]);

		harness.criticFaux.setResponses([
			(ctx) => {
				criticPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage(critiqueWithBraces);
			},
			(ctx) => {
				criticPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]);
			},
			(ctx) => {
				criticPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]);
			},
		]);

		await harness.session.prompt(taskWithBraces);

		// Actor turn 1 got custom actorInitial + custom actorLanguageInstruction, preserving {{task}} & spaces verbatim
		expect(actorPrompts[0]?.[0]).toBe(`[Actor Init]\n${taskWithBraces}\n\nReply in English only.`);
		// Actor turn 2 got custom critique template with literal {{followup}} & $$ preserved
		expect(actorPrompts[1]?.[1]).toBe(
			`<critic-feedback>\n${critiqueWithBraces}\n</critic-feedback>`,
		);

		// Critic turn 1 got UTF-8 file template + custom clarity + custom mixed-language instruction, with empty {{clarifications}} collapsed cleanly
		expect(criticPrompts[0]?.[0]).toBe(
			[
				`<initial-task>\n${taskWithBraces}\n</initial-task>`,
				`<actor-output>\n${out1WithBraces}\n</actor-output>`,
				"Verify and call finish_task. Кратко и по делу.\nДумай на Русский (Russian), отвечай агенту на English.",
			].join("\n\n"),
		);

		// Critic turn 2 got subsequent-review UTF-8 file template ONLY (no task, no clarity, no language instruction)
		expect(criticPrompts[1]?.[1]).toBe(
			`<subsequent-output>\n${out2WithBraces}\n</subsequent-output>`,
		);

		// Subsequent user prompt in same session: Actor does NOT repeat [Actor Init], Critic gets <user-note> + <subsequent-output>
		await harness.session.prompt("Add export for `{{clarifications}}`");
		expect(actorPrompts[2]?.[2]).toBe("Add export for `{{clarifications}}`");
		expect(criticPrompts[2]?.[2]).toBe(
			"<user-note>\nAdd export for `{{clarifications}}`\n</user-note>\n\n<subsequent-output>\nSecond task complete.\n</subsequent-output>",
		);
	});

	it("delivers finish_task summary (or localized fallback) in interactive TUI mode for both review and initial formulation without substituting inspection commentary, duplicating notifications, or polluting Actor LLM context", async () => {
		const cwd = makeTempDir("pi-ac-tui-complete-");
		writeFileSync(join(cwd, "status.txt"), "ready\n", "utf-8");

		// 1. Standard review completion in interactive TUI mode (`mode: "tui"`)
		const reviewHarness = await createHarness({
			cwd,
			config: {
				actorLanguage: "de",
				criticLanguage: "ru",
			},
		});

		const tuiNotifications: Array<{ message: string; level?: string | undefined }> = [];
		const mockTheme = {
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
		};
		await reviewHarness.session.bindExtensions({
			mode: "tui",
			uiContext: {
				notify: (message: string, type?: "info" | "warning" | "error") => {
					tuiNotifications.push({ message, level: type });
				},
				setStatus: () => {},
				setWorkingMessage: () => {},
				setWidget: () => {},
				onTerminalInput: () => () => {},
				theme: mockTheme,
			} as never,
		});

		const appendedCompletionEntries: Array<{ id: string; customType: string; data?: unknown }> = [];
		reviewHarness.session.subscribe((event) => {
			if (
				event.type === "entry_appended" &&
				event.entry.type === "custom" &&
				event.entry.customType === COMPLETION_ENTRY
			) {
				appendedCompletionEntries.push(event.entry);
			}
		});

		const actorPromptsSeen: string[][] = [];
		reviewHarness.actorFaux.setResponses([
			(ctx) => {
				actorPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage("Erster Schritt erledigt.");
			},
			(ctx) => {
				actorPromptsSeen.push(getUserMessages(ctx));
				return fauxAssistantMessage("Zweiter Schritt erledigt.");
			},
		]);

		reviewHarness.criticFaux.setResponses([
			// Task 1: Critic inspects file WITH commentary, then calls finish_task WITH explicit summary (no assistant text after tool call)
			() =>
				fauxAssistantMessage([
					fauxText("Сначала проверю status.txt перед решением..."),
					fauxToolCall("read", { path: "status.txt" }),
				]),
			() =>
				fauxAssistantMessage([
					fauxToolCall(FINISH_TOOL, {
						summary: "Alle Prüfungen bestanden.",
					}),
				]),
			// Task 2 in same session: Critic inspects file WITH commentary, then calls finish_task WITHOUT summary -> localized fallback!
			() =>
				fauxAssistantMessage([
					fauxText("Inspecting status.txt again..."),
					fauxToolCall("read", { path: "status.txt" }),
				]),
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "   " })]),
		]);

		await reviewHarness.session.prompt("Prüfe Aufgabe 1");

		// Exactly one completion entry emitted; TUI mode renders via EntryRenderer without duplicate ui.notify
		expect(appendedCompletionEntries).toHaveLength(1);
		expect(getCompletionMessages(reviewHarness.session)).toEqual(["Alle Prüfungen bestanden."]);
		expect(tuiNotifications).toEqual([]);

		// Verify registered EntryRenderer renders `[Critic]` + summary and NEVER earlier inspection commentary
		const entryRenderer = reviewHarness.session.extensionRunner.getEntryRenderer(COMPLETION_ENTRY);
		expect(entryRenderer).toBeDefined();
		const renderedComponent = entryRenderer?.(
			appendedCompletionEntries[0] as never,
			{ expanded: false, keyText: (k) => k, keyHint: (k, d) => `${k}:${d}` },
			mockTheme as never,
		);
		expect(renderedComponent).toBeDefined();
		const renderedText = renderedComponent?.render(80).join("\n") ?? "";
		expect(renderedText).toContain("[Critic]");
		expect(renderedText).toContain("Alle Prüfungen bestanden.");
		expect(renderedText).not.toContain("Сначала проверю status.txt");

		// Task 2 in the SAME session: verify Actor LLM context was NOT polluted by Task 1's completion message,
		// and blank summary falls back to localized German taskFinishedNote ("Aufgabe abgeschlossen."), NOT inspection commentary!
		await reviewHarness.session.prompt("Prüfe Aufgabe 2");
		expect(actorPromptsSeen[1]).toEqual([
			"Prüfe Aufgabe 1\n\nAntworte auf Deutsch.",
			"Prüfe Aufgabe 2",
		]);
		expect(getCompletionMessages(reviewHarness.session)).toEqual([
			"Alle Prüfungen bestanden.",
			"Aufgabe abgeschlossen.",
		]);

		// 2. Immediate completion during initial task formulation (`criticFirst: true`) in interactive TUI mode
		const formulateHarness = await createHarness({
			cwd,
			config: {
				criticFirst: true,
				criticLanguage: "ru",
			},
		});
		const formulateTuiNotifications: string[] = [];
		await formulateHarness.session.bindExtensions({
			mode: "tui",
			uiContext: {
				notify: (message: string) => {
					formulateTuiNotifications.push(message);
				},
				setStatus: () => {},
				setWorkingMessage: () => {},
				setWidget: () => {},
				onTerminalInput: () => () => {},
				theme: mockTheme,
			} as never,
		});

		let formulateActorCalls = 0;
		const formulateCriticPrompts: string[][] = [];
		formulateHarness.actorFaux.setResponses([
			() => {
				formulateActorCalls += 1;
				return fauxAssistantMessage("Actor executed task 2.");
			},
		]);
		formulateHarness.criticFaux.setResponses([
			// Query 1: Critic inspects status.txt with commentary and immediately concludes with explicit summary
			(ctx) => {
				formulateCriticPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxText("Проверяю файлы перед постановкой задачи..."),
					fauxToolCall("read", { path: "status.txt" }),
				]);
			},
			() =>
				fauxAssistantMessage([
					fauxToolCall(FINISH_TOOL, {
						summary: "Ничего менять не требуется: status.txt уже готов.",
					}),
				]),
			// Query 2 in same session: Critic formulates task (subsequent turn -> no repeated initial instructions), then finishes without summary
			(ctx) => {
				formulateCriticPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage("Update status.txt.");
			},
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]),
		]);

		await formulateHarness.session.prompt("Нужно ли менять status.txt?");
		expect(formulateActorCalls).toBe(0);
		expect(formulateTuiNotifications).toEqual([]);
		expect(getCompletionMessages(formulateHarness.session)).toEqual([
			"Ничего менять не требуется: status.txt уже готов.",
		]);
		// Initial formulation included localized completion instruction
		expect(formulateCriticPrompts[0]?.[0]).toContain("summary");

		// Query 2 in same session: subsequent formulation does NOT repeat initial completion instruction, and missing summary uses Russian fallback
		await formulateHarness.session.prompt("Обнови status.txt");
		expect(formulateActorCalls).toBe(1);
		expect(formulateCriticPrompts[1]?.[1]).not.toContain("коротк");
		expect(getCompletionMessages(formulateHarness.session)).toEqual([
			"Ничего менять не требуется: status.txt уже готов.",
			"Задача завершена.",
		]);
	});

	it("delivers finish_task summary and localized fallback in real pi -p print mode across both standard review and initial task formulation", () => {
		const extensionPath = resolve(import.meta.dirname, "../src/index.ts");
		const piCliJs = resolve(
			import.meta.dirname,
			"../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
		);
		const nodeBinDir = dirname(process.execPath);
		const workDir = makeTempDir("pi-ac-print-complete-");
		const agentDir = makeTempDir("pi-ac-print-complete-agent-");
		writeFileSync(join(workDir, "info.txt"), "ok\n", "utf-8");

		const mockProviderExt = join(agentDir, "mock-provider.ts");
		writeFileSync(
			mockProviderExt,
			`
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
	const actor = fauxProvider({
		provider: "faux-print-complete",
		models: [{ id: "actor-v1", name: "Print Actor" }],
	});
	actor.setResponses([fauxAssistantMessage("Actor print output.")]);
	pi.registerProvider(actor.provider);

	const criticSummary = fauxProvider({
		provider: "faux-critic-summary",
		models: [{ id: "critic-v1", name: "Critic With Summary" }],
	});
	criticSummary.setResponses([
		fauxAssistantMessage([
			fauxText("Earlier inspection commentary that must not become summary."),
			fauxToolCall("read", { path: "info.txt" }),
		]),
		fauxAssistantMessage([
			fauxToolCall("finish_task", { summary: "Print completion summary delivered." }),
		]),
	]);
	pi.registerProvider(criticSummary.provider);

	const criticFallback = fauxProvider({
		provider: "faux-critic-fallback",
		models: [{ id: "critic-v1", name: "Critic Without Summary" }],
	});
	criticFallback.setResponses([
		fauxAssistantMessage([
			fauxText("Inspection note before empty finish_task."),
			fauxToolCall("read", { path: "info.txt" }),
		]),
		fauxAssistantMessage([fauxToolCall("finish_task", {})]),
	]);
	pi.registerProvider(criticFallback.provider);
}
`,
			"utf-8",
		);

		const baseArgs = [
			piCliJs,
			"-p",
			"--no-session",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"--no-context-files",
			"--agent-dir",
			agentDir,
			"-e",
			mockProviderExt,
			"-e",
			extensionPath,
			"--model",
			"faux-print-complete/actor-v1",
		];

		const env = {
			...process.env,
			PATH: `${nodeBinDir}:${process.env["PATH"] ?? ""}`,
			PI_OFFLINE: "1",
		};

		// 1. Standard review completion in `pi -p`: Actor stdout is preserved AND Critic summary is delivered once on stderr
		const reviewRun = spawnSync(
			process.execPath,
			[...baseArgs, "--critic-model", "faux-critic-summary/critic-v1", "Verify info.txt"],
			{
				cwd: workDir,
				encoding: "utf-8",
				env,
				timeout: 20_000,
			},
		);
		expect(reviewRun.status).toBe(0);
		expect(reviewRun.stdout.trim()).toBe("Actor print output.");
		expect(reviewRun.stderr.trim()).toBe("[Critic] Print completion summary delivered.");
		expect(reviewRun.stderr).not.toContain("Earlier inspection commentary");

		// 2. Immediate initial task-formulation completion in `pi -p` (`--critic-first`): Actor skipped, Critic summary delivered once on stderr
		const formulateRun = spawnSync(
			process.execPath,
			[
				...baseArgs,
				"--critic-model",
				"faux-critic-summary/critic-v1",
				"--critic-first",
				"--",
				"Check whether info.txt needs changes",
			],
			{
				cwd: workDir,
				encoding: "utf-8",
				env,
				timeout: 20_000,
			},
		);
		expect(formulateRun.status).toBe(0);
		expect(formulateRun.stdout.trim()).toBe("");
		expect(formulateRun.stderr.trim()).toBe("[Critic] Print completion summary delivered.");
		expect(formulateRun.stderr).not.toContain("Earlier inspection commentary");

		// 3. Missing-summary fallback in `pi -p` with `--critic-language ru`: localized taskFinishedNote delivered once without inspection commentary
		const fallbackRun = spawnSync(
			process.execPath,
			[
				...baseArgs,
				"--critic-model",
				"faux-critic-fallback/critic-v1",
				"--critic-language",
				"ru",
				"--critic-first",
				"--",
				"Check fallback note",
			],
			{
				cwd: workDir,
				encoding: "utf-8",
				env,
				timeout: 20_000,
			},
		);
		expect(fallbackRun.status).toBe(0);
		expect(fallbackRun.stdout.trim()).toBe("");
		expect(fallbackRun.stderr.trim()).toBe("[Critic] Задача завершена.");
		expect(fallbackRun.stderr).not.toContain("Inspection note before empty finish_task");
	});

	it("separates submit_followup prompt from review notes across user/critique framing, initial task formulation, TUI rendering, and Critic session history without polluting Actor LLM context", async () => {
		const cwd = makeTempDir("pi-ac-handoff-tui-");
		writeFileSync(join(cwd, "app.mjs"), "export const v = 1;\n", "utf-8");

		// 1. Standard review handoff in TUI mode: tests both `user` and `critique` framing, verbatim payload preservation,
		//    optional omitted/blank review notes, non-forwarding of accompanying commentary, and Critic session history storage.
		const reviewHarness = await createHarness({
			cwd,
			persistentSession: true,
			config: {
				actorLanguage: "en",
				criticLanguage: "ru",
				followupAs: "user",
			},
		});

		const tuiNotifications: string[] = [];
		const mockTheme = {
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
		};
		await reviewHarness.session.bindExtensions({
			mode: "tui",
			uiContext: {
				notify: (message: string) => {
					tuiNotifications.push(message);
				},
				setStatus: () => {},
				setWorkingMessage: () => {},
				setWidget: () => {},
				onTerminalInput: () => () => {},
				theme: mockTheme,
			} as never,
		});

		const appendedReviewEntries: Array<{ id: string; customType: string; data?: unknown }> = [];
		reviewHarness.session.subscribe((event) => {
			if (
				event.type === "entry_appended" &&
				event.entry.type === "custom" &&
				event.entry.customType === REVIEW_ENTRY
			) {
				appendedReviewEntries.push(event.entry);
			}
		});

		const verbatimPrompt1 = "  Update `app.mjs`:\n\texport const v = 2;  \n";
		const verbatimReview1 = "  Проверен `app.mjs`: значение `v` равно 1 вместо 2.  ";
		const verbatimPrompt2 = "Also export `ready = true` from `app.mjs`.";

		const actorSeenMessages: Message[][] = [];
		const criticSeenPrompts: string[][] = [];

		reviewHarness.actorFaux.setResponses([
			(ctx) => {
				actorSeenMessages.push([...ctx.messages]);
				return fauxAssistantMessage("Draft v1.");
			},
			(ctx) => {
				actorSeenMessages.push([...ctx.messages]);
				return fauxAssistantMessage("Updated v = 2.");
			},
			(ctx) => {
				actorSeenMessages.push([...ctx.messages]);
				return fauxAssistantMessage("Added ready = true.");
			},
		]);

		reviewHarness.criticFaux.setResponses([
			// Iteration 1: Critic emits accompanying commentary + submit_followup with both prompt and review.
			// Because submit_followup sets terminate: true, Critic's turn ends immediately without another LLM call!
			(ctx) => {
				criticSeenPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxText("Accompanying Critic text that MUST NOT reach Actor or duplicate review."),
					fauxToolCall(FOLLOWUP_TOOL, {
						prompt: verbatimPrompt1,
						review: verbatimReview1,
					}),
				]);
			},
			// Iteration 2: switch framing at runtime? No, test omitted/whitespace review note here!
			(ctx) => {
				criticSeenPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage([
					fauxText("More accompanying Critic chatter to ignore."),
					fauxToolCall(FOLLOWUP_TOOL, {
						prompt: verbatimPrompt2,
						review: "   \n\t  ",
					}),
				]);
			},
			// Iteration 3: conclude with finish_task
			() =>
				fauxAssistantMessage([
					fauxToolCall(FINISH_TOOL, {
						summary: "Проверка завершена.",
					}),
				]),
		]);

		await reviewHarness.session.prompt("Set v = 2 and ready = true in app.mjs");

		// Initial Critic prompt requested submit_followup + review in Russian and prompt in English
		expect(criticSeenPrompts[0]?.[0]).toContain(FOLLOWUP_TOOL);
		expect(criticSeenPrompts[0]?.[0]).toContain("review");
		expect(criticSeenPrompts[0]?.[0]).toContain(
			"Используй русский язык как рабочий и для review, но prompt для другого агента пиши на языке: English.",
		);
		// Subsequent Critic turn did NOT repeat handoff/completion/language instructions
		expect(criticSeenPrompts[1]?.[1]).toBe("# Его вывод\nUpdated v = 2.");

		// Actor Iteration 2 received ONLY verbatimPrompt1 (with exact whitespace) — NEVER review, NEVER accompanying commentary!
		const actorTurn2Texts = (actorSeenMessages[1] ?? []).map(getMessageText).join("\n---\n");
		expect(actorTurn2Texts).toContain(verbatimPrompt1);
		expect(actorTurn2Texts).not.toContain("Проверен `app.mjs`");
		expect(actorTurn2Texts).not.toContain("Accompanying Critic text");

		// Actor Iteration 3 received ONLY verbatimPrompt2 — still zero review notes or commentary in Actor LLM context!
		const actorTurn3Texts = (actorSeenMessages[2] ?? []).map(getMessageText).join("\n---\n");
		expect(actorTurn3Texts).toContain(verbatimPrompt2);
		expect(actorTurn3Texts).not.toContain("Проверен `app.mjs`");
		expect(actorTurn3Texts).not.toContain("More accompanying Critic chatter");

		// Exactly ONE review entry was emitted (Iteration 1's non-blank review; Iteration 2's whitespace review was omitted),
		// and TUI mode did NOT duplicate it via ui.notify!
		expect(appendedReviewEntries).toHaveLength(1);
		expect(getReviewEntries(reviewHarness.session)).toEqual([
			{ review: verbatimReview1, iteration: 1 },
		]);
		expect(tuiNotifications).toEqual([]);

		const reviewRenderer = reviewHarness.session.extensionRunner.getEntryRenderer(REVIEW_ENTRY);
		expect(reviewRenderer).toBeDefined();
		const renderedReview = reviewRenderer?.(
			appendedReviewEntries[0] as never,
			{ expanded: false, keyText: (k) => k, keyHint: (k, d) => `${k}:${d}` },
			mockTheme as never,
		);
		const renderedReviewText = renderedReview?.render(80).join("\n") ?? "";
		expect(renderedReviewText).toContain("[Critic review #1]");
		expect(renderedReviewText).toContain(verbatimReview1);
		expect(renderedReviewText).not.toContain("Accompanying Critic text");

		// Verify Critic's own persisted session file keeps the submit_followup tool call in ordinary history,
		// and zero sidecar markdown/report files were written to cwd!
		const stateEntry = reviewHarness.session.sessionManager
			.getEntries()
			.find((e) => e.type === "custom" && e.customType === STATE_ENTRY);
		const criticSessionPath =
			stateEntry?.type === "custom"
				? (stateEntry.data as { criticSessionFile?: string }).criticSessionFile
				: undefined;
		expect(criticSessionPath).toBeDefined();
		expect(existsSync(criticSessionPath ?? "")).toBe(true);
		const criticSessionRaw = readFileSync(criticSessionPath ?? "", "utf-8");
		expect(criticSessionRaw).toContain(FOLLOWUP_TOOL);
		expect(criticSessionRaw).toContain("Проверен `app.mjs`");

		// 2. Critique framing (`followupAs: "critique"`) + initial task formulation (`criticFirst: true`)
		const formulateCritiqueHarness = await createHarness({
			cwd,
			config: {
				criticFirst: true,
				followupAs: "critique",
				actorLanguage: "en",
				criticLanguage: "ru",
			},
		});
		await formulateCritiqueHarness.session.bindExtensions({
			mode: "tui",
			uiContext: {
				notify: () => {},
				setStatus: () => {},
				setWorkingMessage: () => {},
				setWidget: () => {},
				onTerminalInput: () => () => {},
				theme: mockTheme,
			} as never,
		});

		const fcActorMessages: Message[][] = [];
		formulateCritiqueHarness.actorFaux.setResponses([
			(ctx) => {
				fcActorMessages.push([...ctx.messages]);
				return fauxAssistantMessage("Initial implementation from formulated task.");
			},
			(ctx) => {
				fcActorMessages.push([...ctx.messages]);
				return fauxAssistantMessage("Refined implementation after critique.");
			},
		]);

		formulateCritiqueHarness.criticFaux.setResponses([
			// Formulate step: uses submit_followup with prompt + review + accompanying text
			() =>
				fauxAssistantMessage([
					fauxText("Formulation commentary that must not reach Actor."),
					fauxToolCall(FOLLOWUP_TOOL, {
						prompt: "Export ` greet(name) ` from `app.mjs`.",
						review: "Сформулирована начальная задача по экспорту `greet`.",
					}),
				]),
			// Review step: uses submit_followup without review -> framed with `# Agent critique`
			() =>
				fauxAssistantMessage([
					fauxToolCall(FOLLOWUP_TOOL, {
						prompt: "Trim empty `name` in `greet(name)`.",
					}),
				]),
			// Finish step
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Готово." })]),
		]);

		await formulateCritiqueHarness.session.prompt("добавь функцию приветствия");

		// Actor Turn 1 received ONLY formulated prompt + one-time English instruction (no review note, no commentary)
		const fcFirstUserMsg = (fcActorMessages[0] ?? []).find((m) => m.role === "user");
		expect(fcFirstUserMsg).toBeDefined();
		expect(getMessageText(fcFirstUserMsg as Message)).toBe(
			"Export ` greet(name) ` from `app.mjs`.\n\nRespond in English.",
		);
		// Actor Turn 2 received `# Agent critique\nTrim empty \`name\` in \`greet(name)\`.` and still zero review notes
		const fcTurn2All = (fcActorMessages[1] ?? []).map(getMessageText).join("\n---\n");
		expect(fcTurn2All).toContain("# Agent critique\nTrim empty `name` in `greet(name)`.");
		expect(fcTurn2All).not.toContain("Сформулирована начальная задача");
		expect(fcTurn2All).not.toContain("Formulation commentary");

		// Review entry recorded ONLY for step 1 (step 2 omitted `review`)
		expect(getReviewEntries(formulateCritiqueHarness.session)).toEqual([
			{ review: "Сформулирована начальная задача по экспорту `greet`.", iteration: 0 },
		]);
	});

	it("rejects blank prompts, invalid tool schemas, and conflicting multi-tool handoffs while preserving plain-text fallback only when no handoff tool was called", async () => {
		const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// 1. Whitespace-only prompt in submit_followup -> terminates Critic turn immediately as inconclusive, does NOT schedule Actor
			const blankHarness = await createHarness();
			let blankActorCalls = 0;
			blankHarness.actorFaux.setResponses([
				() => {
					blankActorCalls += 1;
					return fauxAssistantMessage("Actor step 1.");
				},
				() => {
					blankActorCalls += 1;
					return fauxAssistantMessage("MUST NOT RUN.");
				},
			]);
			blankHarness.criticFaux.setResponses([
				() =>
					fauxAssistantMessage([
						fauxText("Accompanying text that must NOT become fallback when tool fails!"),
						fauxToolCall(FOLLOWUP_TOOL, {
							prompt: "   \n\t  ",
							review: "Note on invalid handoff that must not be displayed.",
						}),
					]),
			]);

			await blankHarness.session.prompt("Run task with blank followup prompt");
			expect(blankActorCalls).toBe(1);
			expect(getReviewEntries(blankHarness.session)).toEqual([]);
			expect(getCompletionMessages(blankHarness.session)).toEqual([]);
			const blankStates = blankHarness.session.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
			const blankData = (
				blankStates[blankStates.length - 1] as {
					data?: { lastOutcome?: string; lastError?: string };
				}
			).data;
			expect(blankData?.lastOutcome).toBe("inconclusive");
			expect(blankData?.lastError).toContain("blank prompt");

			// 2. Schema-invalid submit_followup({}) followed by plain text -> must NOT fall back to plain text!
			const schemaHarness = await createHarness({ config: { criticFirst: true } });
			let schemaActorCalls = 0;
			schemaHarness.actorFaux.setResponses([
				() => {
					schemaActorCalls += 1;
					return fauxAssistantMessage("MUST NOT RUN.");
				},
			]);
			schemaHarness.criticFaux.setResponses([
				() => fauxAssistantMessage([fauxToolCall(FOLLOWUP_TOOL, {})]),
				() => fauxAssistantMessage("Plain text after failed submit_followup must NOT reach Actor."),
			]);

			await schemaHarness.session.prompt("Formulate with missing prompt field");
			expect(schemaActorCalls).toBe(0);
			expect(getReviewEntries(schemaHarness.session)).toEqual([]);
			expect(getCompletionMessages(schemaHarness.session)).toEqual([]);
			const schemaStates = schemaHarness.session.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
			const schemaData = (
				schemaStates[schemaStates.length - 1] as { data?: { lastOutcome?: string } }
			).data;
			expect(schemaData?.lastOutcome).toBe("inconclusive");

			// 3. Conflicting multi-handoff in the same turn (submit_followup + finish_task) -> inconclusive, neither schedules Actor nor finishes
			const conflictHarness = await createHarness();
			let conflictActorCalls = 0;
			conflictHarness.actorFaux.setResponses([
				() => {
					conflictActorCalls += 1;
					return fauxAssistantMessage("Actor initial output.");
				},
				() => {
					conflictActorCalls += 1;
					return fauxAssistantMessage("MUST NOT RUN.");
				},
			]);
			conflictHarness.criticFaux.setResponses([
				() =>
					fauxAssistantMessage([
						fauxToolCall(FOLLOWUP_TOOL, { prompt: "Do more work." }),
						fauxToolCall(FINISH_TOOL, { summary: "Already done." }),
					]),
			]);

			await conflictHarness.session.prompt("Run conflicting handoff test");
			expect(conflictActorCalls).toBe(1);
			expect(getReviewEntries(conflictHarness.session)).toEqual([]);
			expect(getCompletionMessages(conflictHarness.session)).toEqual([]);
			const conflictStates = conflictHarness.session.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
			const conflictData = (
				conflictStates[conflictStates.length - 1] as {
					data?: { lastOutcome?: string; lastError?: string };
				}
			).data;
			expect(conflictData?.lastOutcome).toBe("inconclusive");
			expect(conflictData?.lastError).toContain("multiple handoff tools");

			// 4. Plain-text fallback when NO handoff tool was called: never infers finish_task or submit_followup sections from Markdown headings/delimiters
			const fallbackHarness = await createHarness();
			const fallbackActorTurns: string[][] = [];
			const markdownLookingPlainText =
				"# finish_task\n---\n# review\nLooks close.\n---\n# prompt\nHandle negative numbers.";
			fallbackHarness.actorFaux.setResponses([
				(ctx) => {
					fallbackActorTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage("Step 1.");
				},
				(ctx) => {
					fallbackActorTurns.push(getUserMessages(ctx));
					return fauxAssistantMessage("Step 2.");
				},
			]);
			fallbackHarness.criticFaux.setResponses([
				() => fauxAssistantMessage(markdownLookingPlainText),
				() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, {})]),
			]);

			await fallbackHarness.session.prompt("Implement abs()");
			expect(fallbackActorTurns).toHaveLength(2);
			// Plain-text fallback passed the entire text verbatim without parsing headings or falsely finishing
			expect(fallbackActorTurns[1]?.[1]).toBe(markdownLookingPlainText);
			expect(getReviewEntries(fallbackHarness.session)).toEqual([]);
			expect(getCompletionMessages(fallbackHarness.session)).toEqual(["Task finished."]);
		} finally {
			stderrSpy.mockRestore();
		}
	});

	it("preserves abort and error non-scheduling and non-success guarantees when submit_followup is configured", async () => {
		const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const harness = await createHarness();
			let actorCalls = 0;

			harness.actorFaux.setResponses([
				() => {
					actorCalls += 1;
					return fauxAssistantMessage("Actor turn 1.");
				},
				() => {
					actorCalls += 1;
					return fauxAssistantMessage("MUST NOT RUN AFTER ABORT/ERROR.");
				},
			]);

			// Critic aborts via `/actor-critic off` mid-review right as Critic inspects workspace before handoff
			harness.criticFaux.setResponses([
				() =>
					fauxAssistantMessage(
						[
							fauxToolCall(FOLLOWUP_TOOL, {
								prompt: "Should not schedule on error",
								review: "Should not display on error",
							}),
						],
						{ stopReason: "error", errorMessage: "Simulated stream disconnect" },
					),
			]);

			await harness.session.prompt("Task with errored Critic turn");

			expect(actorCalls).toBe(1);
			expect(getReviewEntries(harness.session)).toEqual([]);
			expect(getCompletionMessages(harness.session)).toEqual([]);
			const states = harness.session.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY);
			const lastState = (
				states[states.length - 1] as { data?: { lastOutcome?: string; lastError?: string } }
			).data;
			expect(lastState?.lastOutcome).toBe("error");
			expect(lastState?.lastError).toContain("Simulated stream disconnect");
		} finally {
			stderrSpy.mockRestore();
		}
	});

	it("delivers submit_followup review notes on stderr and routes only prompt to Actor in real pi -p print mode across review and --critic-first", () => {
		const extensionPath = resolve(import.meta.dirname, "../src/index.ts");
		const piCliJs = resolve(
			import.meta.dirname,
			"../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
		);
		const nodeBinDir = dirname(process.execPath);
		const workDir = makeTempDir("pi-ac-print-handoff-");
		const agentDir = makeTempDir("pi-ac-print-handoff-agent-");
		const actorSeenLog = join(workDir, "actor-seen.json");
		const mockProviderExt = join(workDir, "mock-handoff-provider.ts");

		writeFileSync(
			mockProviderExt,
			`
import { writeFileSync } from "node:fs";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
	const seen: string[][] = [];
	const actor = fauxProvider({
		provider: "faux-print-handoff-actor",
		models: [{ id: "actor-v1", name: "Print Handoff Actor" }],
	});
	actor.setResponses([
		(ctx) => {
			seen.push(ctx.messages.map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
			writeFileSync(${JSON.stringify(actorSeenLog)}, JSON.stringify(seen), "utf-8");
			return fauxAssistantMessage("Actor step 1 stdout.");
		},
		(ctx) => {
			seen.push(ctx.messages.map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
			writeFileSync(${JSON.stringify(actorSeenLog)}, JSON.stringify(seen), "utf-8");
			return fauxAssistantMessage("Actor final stdout.");
		},
	]);
	pi.registerProvider(actor.provider);

	const criticReview = fauxProvider({
		provider: "faux-print-handoff-critic",
		models: [{ id: "critic-v1", name: "Print Handoff Critic" }],
	});
	criticReview.setResponses([
		fauxAssistantMessage([
			fauxText("Internal Critic commentary that must never appear on stdout/stderr or Actor context."),
			fauxToolCall("submit_followup", {
				prompt: "Handle empty input in parse().",
				review: "Checked step 1: empty input throws.",
			}),
		]),
		fauxAssistantMessage([
			fauxToolCall("finish_task", { summary: "Verified parse() handles empty input." }),
		]),
	]);
	pi.registerProvider(criticReview.provider);

	const criticFormulate = fauxProvider({
		provider: "faux-print-formulate-critic",
		models: [{ id: "critic-v1", name: "Print Formulate Critic" }],
	});
	criticFormulate.setResponses([
		fauxAssistantMessage([
			fauxText("Formulation chatter to ignore."),
			fauxToolCall("submit_followup", {
				prompt: "Implement parse() in parser.js.",
				review: "Formulated parser task from query.",
			}),
		]),
		fauxAssistantMessage([
			fauxToolCall("submit_followup", {
				prompt: "Add null guard to parse().",
			}),
		]),
		fauxAssistantMessage([
			fauxToolCall("finish_task", { summary: "Parser task complete." }),
		]),
	]);
	pi.registerProvider(criticFormulate.provider);
}
`,
			"utf-8",
		);

		const baseArgs = [
			piCliJs,
			"-p",
			"--no-session",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"--no-context-files",
			"--agent-dir",
			agentDir,
			"-e",
			mockProviderExt,
			"-e",
			extensionPath,
			"--model",
			"faux-print-handoff-actor/actor-v1",
		];

		const env = {
			...process.env,
			PATH: `${nodeBinDir}:${process.env["PATH"] ?? ""}`,
			PI_OFFLINE: "1",
		};

		// 1. Standard review in `pi -p`
		const reviewRun = spawnSync(
			process.execPath,
			[...baseArgs, "--critic-model", "faux-print-handoff-critic/critic-v1", "Build parse()"],
			{
				cwd: workDir,
				encoding: "utf-8",
				env,
				timeout: 20_000,
			},
		);
		expect(reviewRun.status).toBe(0);
		expect(reviewRun.stdout.trim()).toBe("Actor final stdout.");
		expect(reviewRun.stdout).not.toContain("Checked step 1");
		expect(reviewRun.stderr.trim().split("\n")).toEqual([
			"[Critic review] Checked step 1: empty input throws.",
			"[Critic] Verified parse() handles empty input.",
		]);
		expect(reviewRun.stderr).not.toContain("Internal Critic commentary");

		const reviewActorSeen = JSON.parse(readFileSync(actorSeenLog, "utf-8")) as string[][];
		const reviewActorFlat = JSON.stringify(reviewActorSeen);
		expect(reviewActorFlat).toContain("Handle empty input in parse().");
		expect(reviewActorFlat).not.toContain("Checked step 1: empty input throws.");
		expect(reviewActorFlat).not.toContain("Internal Critic commentary");

		// 2. Initial task formulation + follow-up without review note in `pi -p` (`--critic-first --followup-as critique`)
		const formulateRun = spawnSync(
			process.execPath,
			[
				...baseArgs,
				"--critic-model",
				"faux-print-formulate-critic/critic-v1",
				"--followup-as",
				"critique",
				"--critic-first",
				"--",
				"build parser",
			],
			{
				cwd: workDir,
				encoding: "utf-8",
				env,
				timeout: 20_000,
			},
		);
		expect(formulateRun.status).toBe(0);
		expect(formulateRun.stdout.trim()).toBe("Actor final stdout.");
		// Step 1 had review note; step 2 omitted review note -> stderr has exactly ONE `[Critic review]` line and ONE `[Critic]` completion line!
		expect(formulateRun.stderr.trim().split("\n")).toEqual([
			"[Critic review] Formulated parser task from query.",
			"[Critic] Parser task complete.",
		]);
		expect(formulateRun.stderr).not.toContain("Formulation chatter");

		const formulateActorSeen = JSON.parse(readFileSync(actorSeenLog, "utf-8")) as string[][];
		const formulateActorFlat = formulateActorSeen.flat().join("\n");
		expect(formulateActorFlat).toContain("Implement parse() in parser.js.");
		expect(formulateActorFlat).toContain("# Agent critique\\nAdd null guard to parse().");
		expect(formulateActorFlat).not.toContain("Formulated parser task from query.");
		expect(formulateActorFlat).not.toContain("Formulation chatter");
	});

	it("declares unambiguous Critic handoff tool schemas and system-prompt guidelines so verified tasks finish via finish_task instead of extra submit_followup turns", async () => {
		const harness = await createHarness();
		let capturedSystemPrompt = "";
		let capturedTools: ReturnType<typeof getCurrentTools> = [];

		harness.actorFaux.setResponses([fauxAssistantMessage("Implemented clamp.mjs.")]);
		harness.criticFaux.setResponses([
			(context) => {
				capturedSystemPrompt = getCurrentSystemPrompt(context.messages);
				capturedTools = getCurrentTools(context.messages);
				return fauxAssistantMessage([
					fauxToolCall(FINISH_TOOL, { summary: "Verified clamp.mjs." }),
				]);
			},
		]);

		await harness.session.prompt("Create clamp.mjs");

		const submitTool = capturedTools.find((t) => t.name === FOLLOWUP_TOOL);
		const finishTool = capturedTools.find((t) => t.name === FINISH_TOOL);
		expect(submitTool).toBeDefined();
		expect(finishTool).toBeDefined();

		// 1. Tool descriptions explicitly separate remaining-work handoff (`submit_followup`) from verified completion (`finish_task`)
		expect(submitTool?.description).toMatch(/work remains|changes/i);
		expect(submitTool?.description).toContain(FINISH_TOOL);
		expect(finishTool?.description).toMatch(/verified|no further changes/i);

		// 2. `submit_followup.parameters.properties.review.description` must NOT advertise `verification evidence`
		//    (which caused live models to call submit_followup("No further action needed...") after verification instead of finish_task)
		const submitProps = (
			submitTool?.parameters as
				| { properties?: Record<string, { description?: string }> }
				| undefined
		)?.properties;
		expect(submitProps?.["review"]?.description ?? "").not.toMatch(/verification evidence/i);
		expect(submitProps?.["prompt"]?.description ?? "").toMatch(/work remains|actionable/i);

		const finishProps = (
			finishTool?.parameters as
				| { properties?: Record<string, { description?: string }> }
				| undefined
		)?.properties;
		expect(finishProps?.["summary"]?.description ?? "").toMatch(/verification|completion/i);

		// 3. Critic's built system prompt includes explicit `promptGuidelines` forbidding post-completion `submit_followup`
		//    and requiring direct workspace verification before `finish_task`
		expect(capturedSystemPrompt).toMatch(/Never call submit_followup/i);
		expect(capturedSystemPrompt).toMatch(/call finish_task immediately/i);
		expect(capturedSystemPrompt).toMatch(/verify target files and checks directly/i);
	});

	it("disabling during Critic initialization cancels the turn and never schedules Actor (formulate path)", async () => {
		const harness = await createHarness({ config: { criticFirst: true } });
		const gate = createInitGate();

		let actorCalls = 0;
		harness.actorFaux.setResponses([
			() => {
				actorCalls += 1;
				return fauxAssistantMessage("MUST NOT RUN AFTER CANCEL.");
			},
		]);
		// Initialization is gated, so the scripted answer must never be requested.
		harness.criticFaux.setResponses([
			fauxAssistantMessage([fauxToolCall(FOLLOWUP_TOOL, { prompt: "Stale follow-up" })]),
		]);

		// Start the operation; it parks inside #ensureSession.
		const pending = harness.session.prompt("Task while Critic initializes.");
		await gate.waitUntilEntered();

		// Switch off *while initializing*, then let initialization finish.
		await harness.session.prompt("/actor-critic off");
		gate.release();
		await pending;

		expect(actorCalls).toBe(0);
		expect(getReviewEntries(harness.session)).toEqual([]);
		expect(getCompletionMessages(harness.session)).toEqual([]);
	});

	it("does not revive a cancelled operation when re-enabled before it settles", async () => {
		const harness = await createHarness({ config: { criticFirst: true } });
		const gate = createInitGate();

		let actorCalls = 0;
		harness.actorFaux.setResponses([
			() => {
				actorCalls += 1;
				return fauxAssistantMessage("MUST NOT RUN AFTER CANCEL.");
			},
		]);
		harness.criticFaux.setResponses([fauxAssistantMessage("Stale Critic answer.")]);

		const pending = harness.session.prompt("Task while Critic initializes.");
		await gate.waitUntilEntered();

		// off -> on before the parked operation resumes: the old attempt stays dead.
		await harness.session.prompt("/actor-critic off");
		await harness.session.prompt("/actor-critic on");
		gate.release();
		await pending;

		expect(actorCalls).toBe(0);
		expect(getReviewEntries(harness.session)).toEqual([]);
		expect(getCompletionMessages(harness.session)).toEqual([]);
	});

	it("delivers a clarification that arrives during Critic initialization before its decision is final", async () => {
		const harness = await createHarness();
		const actorPromptsSeen: string[][] = [];
		const criticPromptsSeen: string[][] = [];
		const gate = createInitGate();

		const task = "Create calc.mjs exporting add(a, b).";
		harness.actorFaux.setResponses([
			(context) => {
				actorPromptsSeen.push(getUserMessages(context));
				writeFileSync(
					join(harness.cwd, "calc.mjs"),
					"export function add(a, b) { return a + b; }\n",
				);
				return fauxAssistantMessage("Implemented add(a, b).");
			},
		]);

		// Review turn 1 parks inside initialization. The late clarification must
		// still be part of a later Critic turn before finish_task is honoured.
		harness.criticFaux.setResponses([
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Premature finish." })]),
			(context) => {
				criticPromptsSeen.push(getUserMessages(context));
				return fauxAssistantMessage([
					fauxToolCall(FINISH_TOOL, { summary: "Finished after clarification." }),
				]);
			},
		]);

		const pending = harness.session.prompt(task);
		await gate.waitUntilEntered();

		// Additional requirement arrives while the Critic is initializing.
		await harness.session.prompt("Additional requirement: also export subtract(a, b).");
		gate.release();
		await pending;

		// The additional requirement reached the Critic, not the Actor.
		const criticSawRequirement = criticPromptsSeen.some((messages) =>
			messages.some((text) => text.includes("also export subtract")),
		);
		expect(criticSawRequirement).toBe(true);

		// The Actor was never scheduled a second turn for the clarification.
		expect(actorPromptsSeen).toHaveLength(1);
		expect(getCompletionMessages(harness.session)).toEqual(["Finished after clarification."]);
	});

	// Per-turn capture: assertions must target the individual NEW user message of
	// each Critic turn, never the accumulated session history (which legitimately
	// contains earlier turns' content).
	function createCriticNewMessageCapture(): {
		readonly newMessages: string[][];
		readonly capture: (context: TranscriptContext) => void;
	} {
		const newMessages: string[][] = [];
		let seenUserMessages = 0;
		return {
			newMessages,
			capture: (context: TranscriptContext) => {
				const all = getUserMessages(context);
				newMessages.push(all.slice(seenUserMessages));
				seenUserMessages = all.length;
			},
		};
	}

	it("drains a clarification accepted during Critic initialization before honoring finish_task in the initial formulation path", async () => {
		const harness = await createHarness({ config: { criticFirst: true } });
		const gate = createInitGate();

		let actorCalls = 0;
		harness.actorFaux.setResponses([
			() => {
				actorCalls += 1;
				return fauxAssistantMessage("MUST NOT RUN after premature finish.");
			},
		]);

		const criticTurns = createCriticNewMessageCapture();
		const task = "Create stats.mjs exporting mean(values).";
		const clarification = "Also export median(values).";

		// Formulation turn answers with finish_task before ever seeing the
		// clarification; the drain turn must receive it before completion is honored.
		harness.criticFaux.setResponses([
			(context) => {
				criticTurns.capture(context);
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Premature finish." })]);
			},
			(context) => {
				criticTurns.capture(context);
				return fauxAssistantMessage([
					fauxToolCall(FINISH_TOOL, { summary: "Finished after clarification." }),
				]);
			},
		]);

		const pending = harness.session.prompt(task);
		await gate.waitUntilEntered();
		await harness.session.prompt(clarification);
		gate.release();
		await pending;

		// A second Critic turn must have run — the clarification reaches Critic
		// before finish_task is honored.
		expect(criticTurns.newMessages).toHaveLength(2);

		const formulationMessage = criticTurns.newMessages[0]?.join("\n") ?? "";
		const drainMessage = criticTurns.newMessages[1]?.join("\n") ?? "";
		// Turn 1 carried the original query (initial formulation).
		expect(formulationMessage).toContain("mean(values)");
		// The drain turn delivers ONLY the clarification: no replay of the
		// original query or the initial formulation setup.
		expect(drainMessage).toContain("median(values)");
		expect(drainMessage).not.toContain("mean(values)");

		// Completion reflects the post-clarification decision, not the premature one.
		expect(getCompletionMessages(harness.session)).toEqual(["Finished after clarification."]);
		expect(actorCalls).toBe(0);
	});

	it("delivers pending clarifications to Critic before honoring submit_followup in the initial formulation path", async () => {
		const harness = await createHarness({ config: { criticFirst: true } });
		const gate = createInitGate();

		const order: string[] = [];
		const criticTurns = createCriticNewMessageCapture();
		const actorNewMessages: string[][] = [];
		let actorUserMessagesSeen = 0;
		const task = "Build the parser.";
		const clarification = "Clarification: reject empty strings.";

		harness.actorFaux.setResponses([
			(context) => {
				order.push("actor");
				const all = getUserMessages(context);
				actorNewMessages.push(all.slice(actorUserMessagesSeen));
				actorUserMessagesSeen = all.length;
				return fauxAssistantMessage("Implemented the revised task.");
			},
			() => {
				order.push("actor");
				return fauxAssistantMessage("Unexpected second Actor turn.");
			},
		]);

		harness.criticFaux.setResponses([
			(context) => {
				order.push("critic");
				criticTurns.capture(context);
				return fauxAssistantMessage([
					fauxToolCall(FOLLOWUP_TOOL, { prompt: "Draft task from query." }),
				]);
			},
			(context) => {
				order.push("critic");
				criticTurns.capture(context);
				return fauxAssistantMessage([
					fauxToolCall(FOLLOWUP_TOOL, {
						prompt: "Revised task after clarification.",
					}),
				]);
			},
			(context) => {
				order.push("critic");
				criticTurns.capture(context);
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]);
			},
		]);

		const pending = harness.session.prompt(task);
		await gate.waitUntilEntered();
		await harness.session.prompt(clarification);
		gate.release();
		await pending;

		// The Critic saw the clarification (drain turn) BEFORE submit_followup was
		// honored and the Actor was scheduled.
		expect(order.slice(0, 2)).toEqual(["critic", "critic"]);

		const drainMessage = criticTurns.newMessages[1]?.join("\n") ?? "";
		expect(drainMessage).toContain("reject empty strings");
		// No replay of the original query on the drain turn.
		expect(drainMessage).not.toContain("Build the parser");

		// Exactly one Actor turn, running the post-clarification follow-up.
		expect(order.filter((entry) => entry === "actor")).toHaveLength(1);
		const actorMessage = actorNewMessages[0]?.join("\n") ?? "";
		expect(actorMessage).toContain("Revised task after clarification.");
		// Exclusive routing: the clarification text never reaches the Actor.
		expect(actorMessage).not.toContain("reject empty strings");

		expect(getCompletionMessages(harness.session)).toEqual(["Done."]);
	});

	it("keeps a /critic note that arrives while the Critic session is still loading", async () => {
		const harness = await createHarness();
		const gate = createInitGate();
		const criticTurns = createCriticNewMessageCapture();
		harness.actorFaux.setResponses([() => fauxAssistantMessage("Implemented clamp.")]);
		const finish = (context: TranscriptContext) => {
			criticTurns.capture(context);
			return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]);
		};
		harness.criticFaux.setResponses([finish, finish]);

		const pending = harness.session.prompt("Create clamp().");
		await gate.waitUntilEntered();
		await harness.session.prompt("/critic Check the types too.");
		gate.release();
		await pending;

		expect(criticTurns.newMessages[1]).toEqual(["# User clarification\nCheck the types too."]);
	});

	it("second deferred Critic pass delivers only the new clarification, never the original task or initial setup", async () => {
		const harness = await createHarness();
		const gate = createInitGate();

		const criticTurns = createCriticNewMessageCapture();
		const task = "Create calc.mjs exporting clamp(value, min, max).";
		const clarification = "Also reject NaN inputs.";

		harness.actorFaux.setResponses([() => fauxAssistantMessage("Implemented clamp.")]);

		// First Critic pass answers provisionally with finish_task while a
		// clarification is still queued; the deferred pass must not repeat the
		// original task/initial setup it already consumed.
		harness.criticFaux.setResponses([
			(context) => {
				criticTurns.capture(context);
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Premature finish." })]);
			},
			(context) => {
				criticTurns.capture(context);
				return fauxAssistantMessage([
					fauxToolCall(FINISH_TOOL, { summary: "Finished with clarification." }),
				]);
			},
		]);

		const pending = harness.session.prompt(task);
		await gate.waitUntilEntered();
		await harness.session.prompt(clarification);
		gate.release();
		await pending;

		expect(criticTurns.newMessages).toHaveLength(2);
		const firstMessage = criticTurns.newMessages[0]?.join("\n") ?? "";
		const secondMessage = criticTurns.newMessages[1]?.join("\n") ?? "";

		// Initial dialog (task + setup) delivered exactly once, on the first pass.
		expect(firstMessage).toContain("clamp(value, min, max)");
		// The deferred pass delivers ONLY the new clarification.
		expect(secondMessage).toContain("Also reject NaN inputs.");
		expect(secondMessage).not.toContain("clamp(value, min, max)");

		expect(getCompletionMessages(harness.session)).toEqual(["Finished with clarification."]);
	});

	it("does not open the pre-review checkpoint when the option is off (default)", async () => {
		const harness = await createHarness();
		const checkpoint = createCheckpointUi();
		await harness.session.bindExtensions({ mode: "tui", uiContext: checkpoint.ui });

		let criticCalls = 0;
		harness.actorFaux.setResponses([() => fauxAssistantMessage("Implemented feature.")]);
		harness.criticFaux.setResponses([
			() => {
				criticCalls += 1;
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]);
			},
		]);

		await harness.session.prompt("Create feature.");

		// Default is off: no dialog is ever shown and the loop is unaffected.
		expect(checkpoint.inputTitles).toEqual([]);
		expect(criticCalls).toBe(1);
		expect(getCompletionMessages(harness.session)).toEqual(["Done."]);
	});

	it("routes a non-blank checkpoint answer exclusively to Critic, verbatim, alongside queued clarifications", async () => {
		const harness = await createHarness({ config: { askBeforeReview: true } });
		const checkpoint = createCheckpointUi();
		await harness.session.bindExtensions({ mode: "tui", uiContext: checkpoint.ui });
		checkpoint.answerWith(async () => "  padded checkpoint answer  ");

		const actorPromptsSeen: string[][] = [];
		const criticNewMessages: string[][] = [];
		let criticUserMessagesSeen = 0;
		const finishResponse = (context: TranscriptContext) => {
			const all = getUserMessages(context);
			criticNewMessages.push(all.slice(criticUserMessagesSeen));
			criticUserMessagesSeen = all.length;
			return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]);
		};

		harness.actorFaux.setResponses([
			(context) => {
				actorPromptsSeen.push(getUserMessages(context));
				return fauxAssistantMessage("Implemented feature.");
			},
		]);
		harness.criticFaux.setResponses([finishResponse]);

		// A clarification queued before the loop starts must ride along with the answer.
		await harness.session.prompt("/critic also note the edge case");
		await harness.session.prompt("Create feature.");

		// The predefined, context-free question is shown exactly once.
		expect(checkpoint.inputTitles).toEqual(["Anything to add before the Critic reviews?"]);

		const criticMessage = criticNewMessages[0]?.join("\n") ?? "";
		// Both the queued clarification and the answer reach the Critic, with the
		// answer's original text preserved (trimming detects emptiness only).
		expect(criticMessage).toContain("also note the edge case");
		expect(criticMessage).toContain("  padded checkpoint answer  ");

		// Exclusive routing: neither the question, the answer, nor the queued
		// clarification ever appears in Actor's prompt.
		const actorMessage = actorPromptsSeen[0]?.join("\n") ?? "";
		expect(actorMessage).not.toContain("Anything to add before the Critic reviews?");
		expect(actorMessage).not.toContain("padded checkpoint answer");
		expect(actorMessage).not.toContain("also note the edge case");

		expect(getCompletionMessages(harness.session)).toEqual(["Done."]);
	});

	it("continues the review without adding a clarification when the checkpoint answer is blank", async () => {
		const harness = await createHarness({ config: { askBeforeReview: true } });
		const checkpoint = createCheckpointUi();
		await harness.session.bindExtensions({ mode: "tui", uiContext: checkpoint.ui });
		checkpoint.answerWith(async () => " \t ");

		const criticNewMessages: string[][] = [];
		let criticUserMessagesSeen = 0;
		harness.actorFaux.setResponses([() => fauxAssistantMessage("Implemented feature.")]);
		harness.criticFaux.setResponses([
			(context) => {
				const all = getUserMessages(context);
				criticNewMessages.push(all.slice(criticUserMessagesSeen));
				criticUserMessagesSeen = all.length;
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]);
			},
		]);

		await harness.session.prompt("Create feature.");

		// The dialog was shown, but a blank answer is never routed to the Critic.
		expect(checkpoint.inputTitles).toHaveLength(1);
		const criticMessage = criticNewMessages[0]?.join("\n") ?? "";
		expect(criticMessage).not.toContain(" \t ");
		expect(criticMessage).not.toContain("# User clarification");
		expect(getCompletionMessages(harness.session)).toEqual(["Done."]);
	});

	it("continues the review when the checkpoint dialog is cancelled", async () => {
		const harness = await createHarness({ config: { askBeforeReview: true } });
		const checkpoint = createCheckpointUi();
		await harness.session.bindExtensions({ mode: "tui", uiContext: checkpoint.ui });
		// Cancelled dialog: pi resolves input() with undefined.
		checkpoint.answerWith(async () => undefined);

		let criticCalls = 0;
		harness.actorFaux.setResponses([() => fauxAssistantMessage("Implemented feature.")]);
		harness.criticFaux.setResponses([
			() => {
				criticCalls += 1;
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]);
			},
		]);

		await harness.session.prompt("Create feature.");

		// A cancelled dialog continues the loop without adding any text — it is
		// not a task cancellation.
		expect(checkpoint.inputTitles).toHaveLength(1);
		expect(criticCalls).toBe(1);
		expect(getCompletionMessages(harness.session)).toEqual(["Done."]);
	});

	it("shows exactly one checkpoint per Actor review iteration with the same question, never on drain passes", async () => {
		const harness = await createHarness({ config: { askBeforeReview: true } });
		const checkpoint = createCheckpointUi();
		await harness.session.bindExtensions({ mode: "tui", uiContext: checkpoint.ui });
		const answers = ["first addition", "second addition"];
		checkpoint.answerWith(async () => answers.shift() ?? undefined);

		const gate = createInitGate();
		const criticNewMessages: string[][] = [];
		let criticUserMessagesSeen = 0;
		const captureCritic = (context: TranscriptContext): string[] => {
			const all = getUserMessages(context);
			const fresh = all.slice(criticUserMessagesSeen);
			criticUserMessagesSeen = all.length;
			criticNewMessages.push(fresh);
			return fresh;
		};

		const actorPromptsSeen: string[][] = [];
		harness.actorFaux.setResponses([
			(context) => {
				actorPromptsSeen.push(getUserMessages(context));
				return fauxAssistantMessage("Step one done.");
			},
			(context) => {
				actorPromptsSeen.push(getUserMessages(context));
				return fauxAssistantMessage("Step two done.");
			},
		]);
		harness.criticFaux.setResponses([
			// Settle 1, pass 1 (parks in Critic initialization at the gate):
			// provisional finish_task while a clarification is still queued.
			() => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Premature finish." })]),
			// Settle 1, pass 2 (internal drain — must NOT ask again):
			(context) => {
				const fresh = captureCritic(context);
				expect(fresh.join("\n")).toContain("queued during review");
				return fauxAssistantMessage([
					fauxToolCall(FOLLOWUP_TOOL, { prompt: "Continue with step two." }),
				]);
			},
			// Settle 2, pass 1:
			(context) => {
				const fresh = captureCritic(context);
				expect(fresh.join("\n")).toContain("second addition");
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "All done." })]);
			},
		]);

		const pending = harness.session.prompt("Create step one.");
		await gate.waitUntilEntered();
		await harness.session.prompt("queued during review");
		gate.release();
		await pending;

		// One dialog per Actor review iteration (two iterations), identical
		// predefined question each time; the drain pass inside settle 1 did not
		// open a third dialog.
		expect(checkpoint.inputTitles).toHaveLength(2);
		expect(checkpoint.inputTitles[0]).toBe("Anything to add before the Critic reviews?");
		expect(checkpoint.inputTitles[1]).toBe(checkpoint.inputTitles[0]);

		// The first review got the task plus its answer; the Actor never saw either.
		expect(criticNewMessages[0]?.join("\n")).toContain("first addition");
		const actorTwoMessage = actorPromptsSeen[1]?.join("\n") ?? "";
		expect(actorTwoMessage).not.toContain("first addition");
		expect(actorTwoMessage).not.toContain("second addition");
		expect(actorTwoMessage).not.toContain("Anything to add before the Critic reviews?");

		expect(getCompletionMessages(harness.session)).toEqual(["All done."]);
	});

	it("localizes the checkpoint question with the Critic locale", async () => {
		const harness = await createHarness({
			config: { askBeforeReview: true, criticLanguage: "ru" },
		});
		const checkpoint = createCheckpointUi();
		await harness.session.bindExtensions({ mode: "tui", uiContext: checkpoint.ui });
		checkpoint.answerWith(async () => undefined);

		harness.actorFaux.setResponses([() => fauxAssistantMessage("Implemented feature.")]);
		harness.criticFaux.setResponses([
			fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]),
		]);

		await harness.session.prompt("Create feature.");

		expect(checkpoint.inputTitles).toEqual([
			"Хочешь что-то добавить перед тем, как Критик проведёт ревью?",
		]);
		expect(getCompletionMessages(harness.session)).toEqual(["Done."]);
	});

	it("skips the checkpoint in modes without interactive text input", async () => {
		for (const mode of ["print", "rpc"] as const) {
			const harness = await createHarness({ config: { askBeforeReview: true } });
			const checkpoint = createCheckpointUi();
			await harness.session.bindExtensions({ mode, uiContext: checkpoint.ui });

			let criticCalls = 0;
			harness.actorFaux.setResponses([() => fauxAssistantMessage("Implemented feature.")]);
			harness.criticFaux.setResponses([
				() => {
					criticCalls += 1;
					return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]);
				},
			]);

			await harness.session.prompt("Create feature.");

			// No dialog is opened and stdin is never touched in print/RPC modes.
			expect(checkpoint.inputTitles).toEqual([]);
			expect(criticCalls).toBe(1);
			expect(getCompletionMessages(harness.session)).toEqual(["Done."]);
		}
	});

	it("cancels the review when the task is disabled while the checkpoint dialog is open", async () => {
		const harness = await createHarness({ config: { askBeforeReview: true } });
		const checkpoint = createCheckpointUi();
		await harness.session.bindExtensions({ mode: "tui", uiContext: checkpoint.ui });

		let dialogOpened: (() => void) | undefined;
		const opened = new Promise<void>((resolve) => {
			dialogOpened = resolve;
		});
		let submitAnswer: ((value: string | undefined) => void) | undefined;
		checkpoint.answerWith(
			() =>
				new Promise<string | undefined>((resolve) => {
					submitAnswer = resolve;
					dialogOpened?.();
				}),
		);

		let actorCalls = 0;
		let criticCalls = 0;
		harness.actorFaux.setResponses([
			() => {
				actorCalls += 1;
				return fauxAssistantMessage("Implemented feature.");
			},
		]);
		harness.criticFaux.setResponses([
			() => {
				criticCalls += 1;
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]);
			},
		]);

		const pending = harness.session.prompt("Create feature.");
		await opened;

		// Disable the whole task while the dialog is open, then answer it.
		await harness.session.prompt("/actor-critic off");
		submitAnswer?.("answer after cancel");
		await pending;

		// Task cancellation wins: no Critic review, no completion, no further work.
		expect(criticCalls).toBe(0);
		expect(actorCalls).toBe(1);
		expect(checkpoint.inputTitles).toHaveLength(1);
		expect(getCompletionMessages(harness.session)).toEqual([]);
		expect(getReviewEntries(harness.session)).toEqual([]);
	});

	it("releases the pending checkpoint dialog on task disable without any submitted answer", async () => {
		const harness = await createHarness({ config: { askBeforeReview: true } });
		const checkpoint = createCheckpointUi();
		await harness.session.bindExtensions({ mode: "tui", uiContext: checkpoint.ui });

		let dialogOpened: (() => void) | undefined;
		const opened = new Promise<void>((resolve) => {
			dialogOpened = resolve;
		});
		// Signal-aware stub: mirrors the native dialog, which removes itself
		// when the dialog's AbortSignal fires. The test never submits an
		// answer — only the signal can release this promise.
		checkpoint.answerWith(
			(_title, opts) =>
				new Promise<string | undefined>((resolve, reject) => {
					const signal = opts?.signal;
					if (signal === undefined) {
						reject(new Error("checkpoint dialog opened without an AbortSignal"));
						return;
					}
					dialogOpened?.();
					if (signal.aborted) {
						resolve(undefined);
						return;
					}
					signal.addEventListener("abort", () => resolve(undefined), { once: true });
				}),
		);

		let actorCalls = 0;
		let criticCalls = 0;
		harness.actorFaux.setResponses([
			() => {
				actorCalls += 1;
				return fauxAssistantMessage("Implemented feature.");
			},
		]);
		harness.criticFaux.setResponses([
			() => {
				criticCalls += 1;
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Done." })]);
			},
		]);

		const pending = harness.session.prompt("Create feature.");
		await opened;

		// Disable the whole task while the dialog is open. No answer is ever
		// submitted: the operation-scoped signal must release the dialog and
		// let the original operation settle.
		await harness.session.prompt("/actor-critic off");
		await pending;

		expect(criticCalls).toBe(0);
		expect(actorCalls).toBe(1);
		expect(checkpoint.inputTitles).toHaveLength(1);
		expect(checkpoint.inputSignals[0]).toBeInstanceOf(AbortSignal);
		expect(getCompletionMessages(harness.session)).toEqual([]);
		expect(getReviewEntries(harness.session)).toEqual([]);
	});
});
