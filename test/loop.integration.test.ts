import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	type FauxProviderHandle,
	type Message,
	type TranscriptContext,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	COMPLETION_ENTRY_TYPE,
	CONFIG_FILE_NAME,
	CRITIQUE_MESSAGE_TYPE,
	type CompletionEntryData,
	FINISH_TASK_TOOL_NAME,
	type PartialActorCriticConfig,
	STATE_ENTRY_TYPE,
	createActorCriticExtension,
} from "../src/index.ts";

function getCompletionMessages(session: AgentSession): string[] {
	return session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE)
		.map((entry) => (entry.type === "custom" ? (entry.data as CompletionEntryData).message : ""));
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
	readonly config?: PartialActorCriticConfig | undefined;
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

		const effectiveProgrammaticConfig: PartialActorCriticConfig = {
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
					fauxToolCall(FINISH_TASK_TOOL_NAME, { summary: "Verified calc.mjs returns a + b" }),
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

		const stateEntries = entries.filter(
			(e) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE,
		);
		expect(stateEntries.length).toBeGreaterThan(0);
		for (const stateEntry of stateEntries) {
			expect(JSON.stringify(stateEntry)).not.toContain(task);
		}
	});

	it("frames Critic follow-ups explicitly as agent critique when followupFraming is 'critique'", async () => {
		const harness = await createHarness({
			config: { followupFraming: "critique" },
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
			() => fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]),
		]);

		await harness.session.prompt("Implement validatePort(port).");

		expect(actorPromptsSeen[0]?.[1]).toBe(
			"# Agent critique\nValidate that input is a finite number.",
		);

		const customCritiques = harness.session.messages.filter(
			(m) => m.role === "custom" && m.customType === CRITIQUE_MESSAGE_TYPE,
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
				return fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]);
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
			config: { formulateTaskWithCritic: true },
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
			() => fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]),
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

	it("persists and resumes both Actor and Critic continuous sessions across session reopen", async () => {
		const harness1 = await createHarness({ persistentSession: true });

		harness1.actorFaux.setResponses([() => fauxAssistantMessage("Implemented part 1.")]);
		harness1.criticFaux.setResponses([
			() => fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]),
		]);

		await harness1.session.prompt("Do part 1");

		const actorSessionFile = harness1.session.sessionFile;
		expect(actorSessionFile).toBeDefined();
		expect(actorSessionFile ? existsSync(actorSessionFile) : false).toBe(true);

		const stateEntry = harness1.session.sessionManager
			.getEntries()
			.find((e) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE);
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
				return fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]);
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

	it("respects maxIterations cap and supports runtime slash commands", async () => {
		const harness = await createHarness({
			config: { maxIterations: 1 },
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
			// Critic Review 2 -> asks for another follow-up, but maxIterations=1 stops the loop!
			() => fauxAssistantMessage("One more tweak."),
		]);

		await harness.session.prompt("/actor-critic framing critique");
		await harness.session.prompt("Solve task");

		expect(actorCalls).toBe(2);
		const critiques = harness.session.messages.filter(
			(m) => m.role === "custom" && m.customType === CRITIQUE_MESSAGE_TYPE,
		);
		expect(critiques.length).toBe(1);
		// Reaching maxIterations must NOT emit a completion entry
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
		expect(helpOutput).toContain("--followup-framing");
		expect(helpOutput).toContain("--mid-task-target");
		expect(helpOutput).toContain("--formulate-task");
		expect(helpOutput).toContain("--max-iterations");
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
			() => fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]),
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
				followupFraming: "critique",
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
				return fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]);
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
		expect(criticFirstMsg).toContain("finish_task");
		expect(criticFirstMsg).toContain(
			"Используй русский язык как рабочий, но задачи и следующие сообщения для другого агента пиши на языке: English.",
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
		await harness.session.prompt("/actor-critic actor-lang es-MX");
		await harness.session.prompt("/actor-critic critic-lang de-DE");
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
			() => fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]),
		]);
		await harness.session.prompt("Handle empty string.");

		// Critic (recipient: German) gets German clarification & output headers without repeating setup
		const germanCriticMsg = criticUserTurns[2]?.[2] ?? "";
		expect(germanCriticMsg).toContain("# Klarstellung des Benutzers\nHandle empty string.");
		expect(germanCriticMsg).toContain("# Seine Ausgabe\nIter 1 after runtime lang switch.");
		// Actor (recipient: Spanish) gets Spanish critique header (# Crítica del agente)
		expect(actorUserTurns[2]?.[3]).toBe("# Crítica del agente\nValidate empty string input.");
	});

	it("supports mixed-language Critic task formulation (formulateTaskWithCritic: true) across initial and follow-up tasks", async () => {
		const harness = await createHarness({
			config: {
				actorLanguage: "en",
				criticLanguage: "ru",
				formulateTaskWithCritic: true,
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
				return fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]);
			},
			// Task 2 (subsequent idle prompt in same continuous session), Critic Formulate
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage("Also export BUILD = 2 from version.mjs.");
			},
			// Task 2, Critic Review
			(ctx) => {
				criticUserTurns.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]);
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
		expect(criticUserTurns[0]?.[0]).toContain(
			"Используй русский язык как рабочий, но задачи и следующие сообщения для другого агента пиши на языке: English.",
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
			.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE);
		const lastState = stateEntries[stateEntries.length - 1];
		expect(lastState?.type).toBe("custom");
		const stateData =
			lastState?.type === "custom"
				? (lastState.data as { lastOutcome?: string; lastError?: string })
				: undefined;
		expect(stateData?.lastOutcome).toBe("inconclusive");
		expect(stateData?.lastError).toMatch(/without calling finish_task/);

		// Also verify formulateTaskWithCritic: true when Critic emits empty output without finish_task
		const formulateHarness = await createHarness({
			config: { formulateTaskWithCritic: true },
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
				(m) => m.role === "custom" && m.customType === CRITIQUE_MESSAGE_TYPE,
			),
		).toBe(false);
		const formulateStates = formulateHarness.session.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE);
		const lastFormulateState = formulateStates[formulateStates.length - 1];
		const formulateData =
			lastFormulateState?.type === "custom"
				? (lastFormulateState.data as { lastOutcome?: string; lastError?: string })
				: undefined;
		expect(formulateData?.lastOutcome).toBe("inconclusive");
		expect(formulateData?.lastError).toMatch(/without calling finish_task/);
	});

	it("preserves whitespace-sensitive tasks, clarifications, Actor outputs, and Critic follow-ups verbatim end-to-end", async () => {
		const harness = await createHarness({
			config: {
				actorLanguage: "en",
				criticLanguage: "en",
				followupFraming: "critique",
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
			() => fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]),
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
					return fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]);
				},
			]);

			// 1. Task 1 fails Critic model resolution during agent_before_settle
			await harness.session.prompt("Implement task ONE");
			expect(actorTurns).toHaveLength(1);
			expect(criticTurns).toHaveLength(0);
			expect(getCompletionMessages(harness.session)).toEqual([]);

			const statesAfterTask1 = harness.session.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE);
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

			// 3. Correct Critic configuration via /actor-critic model and run Task 3
			await harness.session.prompt("/actor-critic model faux-critic/critic-v1");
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
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE);
			const state3 = statesAfterTask3[statesAfterTask3.length - 1];
			const state3Data =
				state3?.type === "custom"
					? (state3.data as { lastOutcome?: string; lastError?: string })
					: undefined;
			expect(state3Data?.lastOutcome).toBe("finished");
			expect(state3Data?.lastError).toBeUndefined();

			// Also verify runtime execution exceptions inside session.prompt (e.g. unauthenticated built-in provider)
			await harness.session.prompt("/actor-critic model anthropic/claude-sonnet-4-6");
			harness.actorFaux.setResponses([() => fauxAssistantMessage("Actor output for task FOUR.")]);
			await harness.session.prompt("Implement task FOUR");

			const statesAfterTask4 = harness.session.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE);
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

	it("recovers cleanly from Critic exceptions in formulateTaskWithCritic mode without claiming completion or replaying failed queries", async () => {
		const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const harness = await createHarness({
				config: {
					formulateTaskWithCritic: true,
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
					return fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]);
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
					(m) => m.role === "custom" && m.customType === CRITIQUE_MESSAGE_TYPE,
				),
			).toBe(false);

			// 2. Subsequent prompt BEFORE fixing config must NOT be swallowed into pendingClarifications
			await harness.session.prompt("Formulate query TWO before fix");
			expect(actorTurns).toHaveLength(0);

			// 3. Fix Critic model via /actor-critic model and submit Query 3
			await harness.session.prompt("/actor-critic model faux-critic/critic-v1");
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
			await session2.session.prompt("/actor-critic max 4");
			notifications.length = 0;
			await session2.session.prompt("/actor-critic status");
			const updatedStatus = notifications.find((n) => n.message.includes("lastOutcome:"));
			expect(updatedStatus?.message).toContain("maxIterations: 4");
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

		// 2. formulateTaskWithCritic mode in `pi -p`: Critic fails before Actor -> stdout stays empty (never claims completion) and stderr visibly reports failure
		const formulateRun = spawnSync(
			process.execPath,
			[...baseArgs, "--formulate-task", "--", "Run print-mode formulated task"],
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
				followupFraming: "critique",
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
				return fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]);
			},
			(ctx) => {
				criticPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]);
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
				theme: mockTheme,
			} as never,
		});

		const appendedCompletionEntries: Array<{ id: string; customType: string; data?: unknown }> = [];
		reviewHarness.session.subscribe((event) => {
			if (
				event.type === "entry_appended" &&
				event.entry.type === "custom" &&
				event.entry.customType === COMPLETION_ENTRY_TYPE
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
					fauxToolCall(FINISH_TASK_TOOL_NAME, {
						summary: "Alle Prüfungen bestanden.",
					}),
				]),
			// Task 2 in same session: Critic inspects file WITH commentary, then calls finish_task WITHOUT summary -> localized fallback!
			() =>
				fauxAssistantMessage([
					fauxText("Inspecting status.txt again..."),
					fauxToolCall("read", { path: "status.txt" }),
				]),
			() => fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, { summary: "   " })]),
		]);

		await reviewHarness.session.prompt("Prüfe Aufgabe 1");

		// Exactly one completion entry emitted; TUI mode renders via EntryRenderer without duplicate ui.notify
		expect(appendedCompletionEntries).toHaveLength(1);
		expect(getCompletionMessages(reviewHarness.session)).toEqual(["Alle Prüfungen bestanden."]);
		expect(tuiNotifications).toEqual([]);

		// Verify registered EntryRenderer renders `[Critic]` + summary and NEVER earlier inspection commentary
		const entryRenderer =
			reviewHarness.session.extensionRunner.getEntryRenderer(COMPLETION_ENTRY_TYPE);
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

		// 2. Immediate completion during initial task formulation (`formulateTaskWithCritic: true`) in interactive TUI mode
		const formulateHarness = await createHarness({
			cwd,
			config: {
				formulateTaskWithCritic: true,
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
					fauxToolCall(FINISH_TASK_TOOL_NAME, {
						summary: "Ничего менять не требуется: status.txt уже готов.",
					}),
				]),
			// Query 2 in same session: Critic formulates task (subsequent turn -> no repeated initial instructions), then finishes without summary
			(ctx) => {
				formulateCriticPrompts.push(getUserMessages(ctx));
				return fauxAssistantMessage("Update status.txt.");
			},
			() => fauxAssistantMessage([fauxToolCall(FINISH_TASK_TOOL_NAME, {})]),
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

		// 2. Immediate initial task-formulation completion in `pi -p` (`--formulate-task`): Actor skipped, Critic summary delivered once on stderr
		const formulateRun = spawnSync(
			process.execPath,
			[
				...baseArgs,
				"--critic-model",
				"faux-critic-summary/critic-v1",
				"--formulate-task",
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
				"--formulate-task",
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
});
