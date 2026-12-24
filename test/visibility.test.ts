import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxProviderHandle,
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
import type { Component } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfigFile } from "../src/config.ts";
import { FINISH_TOOL, FOLLOWUP_TOOL } from "../src/core/decision.ts";
import { createActorCriticExtension } from "../src/index.ts";
import { COMPLETION_ENTRY, LOG_ENTRY, type LogEntry, REVIEW_ENTRY } from "../src/view.ts";

interface Terminal {
	readonly session: AgentSession;
	readonly actor: FauxProviderHandle;
	readonly critic: FauxProviderHandle;
	readonly notices: string[];
	readonly statuses: string[];
	/** Text of the live panel, "" when it is closed. */
	readonly panel: () => string;
	readonly press: (key: string) => void;
}

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
};

describe("what the user sees in the terminal", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) {
			cleanup();
		}
	});

	async function open(config: ConfigFile = {}): Promise<Terminal> {
		const cwd = mkdtempSync(join(tmpdir(), "pi-ac-view-"));
		const modelRuntime = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"),
			modelsPath: join(cwd, "models.json"),
			refreshOnCreate: false,
		});
		const actor = fauxProvider({ provider: "actor", models: [{ id: "a", name: "a" }] });
		const critic = fauxProvider({ provider: "critic", models: [{ id: "c", name: "c" }] });
		modelRuntime.registerNativeProvider(actor.provider);
		modelRuntime.registerNativeProvider(critic.provider);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: false },
			cacheWarming: "off",
		});
		const factory = createActorCriticExtension({
			config: { criticModel: "critic/c", ...config },
			agentDir: cwd,
			modelRuntime,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			packageCommandOutput: "capture",
			extensionFactories: [{ name: "actor-critic", factory }],
		});
		await resourceLoader.reload();
		const model = actor.getModel("a");
		if (model === undefined) {
			throw new Error("missing model");
		}
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			thinkingLevel: "off",
			modelRuntime,
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
		});
		const widgets = new Map<string, Component & { dispose?(): void }>();
		const keyHandlers = new Set<(data: string) => unknown>();
		const notices: string[] = [];
		const statuses: string[] = [];
		const tui = { requestRender: () => {}, invalidate: () => {} };
		await session.bindExtensions({
			mode: "tui",
			uiContext: {
				theme,
				notify: (message: string) => notices.push(message),
				setStatus: (_key: string, text: string | undefined) => statuses.push(text ?? "(hidden)"),
				setWidget: (key: string, create: ((...args: unknown[]) => Component) | undefined) => {
					widgets.get(key)?.dispose?.();
					widgets.delete(key);
					if (create !== undefined) {
						widgets.set(key, create(tui, theme));
					}
				},
				onTerminalInput: (handler: (data: string) => unknown) => {
					keyHandlers.add(handler);
					return () => keyHandlers.delete(handler);
				},
			} as never,
		});
		cleanups.push(() => {
			session.dispose();
			rmSync(cwd, { recursive: true, force: true });
		});
		return {
			session,
			actor,
			critic,
			notices,
			statuses,
			panel: () => widgets.get("actor-critic-panel")?.render(100).join("\n") ?? "",
			press: (key) => {
				for (const handler of keyHandlers) {
					handler(key);
				}
			},
		};
	}

	function entries<T>({ session }: Terminal, type: string): T[] {
		return session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === type ? [entry.data as T] : [],
			);
	}

	function draw({ session }: Terminal, type: string, expanded = false): string {
		const renderer = session.extensionRunner.getEntryRenderer(type);
		const entry = session.sessionManager
			.getEntries()
			.find((item) => item.type === "custom" && item.customType === type);
		if (renderer === undefined || entry?.type !== "custom") {
			throw new Error(`nothing to draw for ${type}`);
		}
		const options = { expanded, keyText: () => "", keyHint: () => "ctrl+o to expand" };
		return (
			renderer(entry, options, theme as never)
				?.render(100)
				.join("\n") ?? ""
		);
	}

	const lookAround = () =>
		fauxAssistantMessage([
			fauxText("I will run the checks."),
			fauxToolCall("bash", { command: "echo checked" }),
		]);
	const askForFix = () =>
		fauxAssistantMessage([
			fauxToolCall(FOLLOWUP_TOOL, { prompt: "Handle NaN.", review: "NaN is not handled." }),
		]);
	const accept = () => fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Verified." })]);

	it("shows what the Critic writes and runs while it works, and keeps it in the transcript", async () => {
		const terminal = await open();
		let live = "";
		terminal.actor.setResponses([() => fauxAssistantMessage("Done.")]);
		terminal.critic.setResponses([
			lookAround,
			() => {
				live = terminal.panel();
				return accept();
			},
		]);
		await terminal.session.prompt("Add clamp().");

		expect(live).toMatch(
			/^\[Critic #1 · 0s\] esc to stop\n I will run the checks\.\n ✓ bash echo checked$/,
		);
		expect(terminal.panel()).toBe("");
		expect(terminal.statuses).toContain("⇄ Critic #1");
		expect(terminal.statuses.at(-1)).toBe("⇄ Actor-Critic");
		expect(entries<LogEntry>(terminal, LOG_ENTRY)).toMatchObject([
			{
				title: "Critic #1",
				followup: "",
				items: [{ kind: "text" }, { kind: "tool", status: "done" }],
			},
		]);
		expect(draw(terminal, LOG_ENTRY)).toContain("1 tool call (ctrl+o to expand)");
		expect(draw(terminal, LOG_ENTRY, true)).toContain("✓ bash echo checked");
	});

	it("stops a Critic that hangs as soon as Escape is pressed, and accepts the next task", async () => {
		const terminal = await open();
		let hangs: () => void = () => {};
		const isHanging = new Promise<void>((resolve) => {
			hangs = resolve;
		});
		terminal.actor.setResponses([
			() => fauxAssistantMessage("One."),
			() => fauxAssistantMessage("Two."),
		]);
		terminal.critic.setResponses([
			() => {
				hangs();
				return new Promise(() => {});
			},
			accept,
		]);
		const first = terminal.session.prompt("First task");
		await isHanging;
		terminal.press("\x1b");
		await first;
		expect(terminal.notices).toContain("Critic stopped.");
		expect(terminal.panel()).toBe("");
		expect(entries(terminal, COMPLETION_ENTRY)).toEqual([]);

		await terminal.session.prompt("Second task");
		expect(entries(terminal, COMPLETION_ENTRY)).toEqual([{ message: "Verified." }]);
	});

	it.each([
		["both", { review: true, actorText: true, followup: "Handle NaN." }],
		["critic", { review: true, actorText: false, followup: "Handle NaN." }],
		["actor", { review: false, actorText: true, followup: "↻ Critic follow-up" }],
	] as const)("show: %s", async (show, expected) => {
		const terminal = await open({ show });
		let live = "";
		terminal.actor.setResponses([
			() => fauxAssistantMessage("One."),
			() => fauxAssistantMessage("Two."),
		]);
		terminal.critic.setResponses([
			lookAround,
			() => {
				live = terminal.panel();
				return askForFix();
			},
			accept,
		]);
		await terminal.session.prompt("Add clamp().");
		await terminal.session.waitForIdle();

		const { extensionRunner } = terminal.session;
		const transform = (
			messageType: "user" | "assistant" | "assistant-thinking",
			markdown: string,
		) =>
			extensionRunner
				.getMarkdownTransformers()
				.reduce(
					(text, transformer) =>
						transformer(text, { messageType, isStreaming: false, availableWidth: 80 }),
					markdown,
				);
		expect(live !== "").toBe(expected.review);
		expect(draw(terminal, REVIEW_ENTRY).includes("NaN is not handled.")).toBe(expected.review);
		expect(draw(terminal, COMPLETION_ENTRY) !== "").toBe(expected.review);
		expect(draw(terminal, LOG_ENTRY) !== "").toBe(expected.review);
		expect(transform("assistant", "Actor text") !== "").toBe(expected.actorText);
		expect(transform("assistant-thinking", "Actor thought") !== "").toBe(expected.actorText);
		expect(transform("user", "Handle NaN.")).toBe(expected.followup);
		expect(transform("user", "Add clamp().")).toBe("Add clamp().");
		// Hiding is only about drawing: the session always keeps the whole record.
		expect(entries(terminal, REVIEW_ENTRY)).toEqual([
			{ review: "NaN is not handled.", iteration: 1 },
		]);
	});

	it("shows the Actor again when the Critic is turned off", async () => {
		const terminal = await open({ show: "critic" });
		const [transformer] = terminal.session.extensionRunner.getMarkdownTransformers();
		const context = { messageType: "assistant", isStreaming: false, availableWidth: 80 } as const;
		expect(transformer?.("Actor text", context)).toBe("");
		await terminal.session.prompt("/actor-critic off");
		expect(transformer?.("Actor text", context)).toBe("Actor text");
	});

	it("shows the follow-up that the Actor never gets when maxRounds is reached", async () => {
		const terminal = await open({ maxRounds: 1 });
		terminal.actor.setResponses([
			() => fauxAssistantMessage("One."),
			() => fauxAssistantMessage("Two."),
		]);
		terminal.critic.setResponses([askForFix, askForFix]);
		await terminal.session.prompt("Add clamp().");
		await terminal.session.waitForIdle();
		expect(terminal.notices).toContain("Actor-Critic reached maxRounds (1).");
		expect(entries(terminal, REVIEW_ENTRY).at(-1)).toEqual({
			review: "NaN is not handled.\n\nHandle NaN.",
			iteration: 2,
		});
	});

	it("lets a note that arrives during the decision replace that decision", async () => {
		const terminal = await open();
		terminal.actor.setResponses([() => fauxAssistantMessage("Done.")]);
		terminal.critic.setResponses([
			async () => {
				await terminal.session.prompt("Also reject NaN.");
				return fauxAssistantMessage([fauxToolCall(FINISH_TOOL, { summary: "Too early." })]);
			},
			accept,
		]);
		await terminal.session.prompt("Add clamp().");
		expect(terminal.notices).not.toContain(
			"Critic invoked multiple handoff tools in the same turn.",
		);
		expect(entries(terminal, COMPLETION_ENTRY)).toEqual([{ message: "Verified." }]);
	});

	it("changes, describes and resets settings with /actor-critic", async () => {
		const terminal = await open();
		await terminal.session.prompt("/actor-critic maxRounds 3");
		await terminal.session.prompt("/actor-critic status");
		expect(terminal.notices.at(-1)).toContain("maxRounds: 3");
		await terminal.session.prompt("/actor-critic maxIterations 3");
		expect(terminal.notices.at(-1)).toContain('Unknown setting "maxIterations"');
		await terminal.session.prompt("/actor-critic reset");
		await terminal.session.prompt("/actor-critic");
		expect(terminal.notices.at(-1)).toContain("maxRounds: 10");
	});
});
