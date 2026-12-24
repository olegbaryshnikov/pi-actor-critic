import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Api, AssistantMessage, ImageContent, Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	DefaultResourceLoader,
	type ExtensionContext,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
	type UsageRecord,
	createAgentSession,
	defineTool,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Settings } from "./config.ts";
import {
	type Decision,
	FINISH_TOOL,
	FOLLOWUP_TOOL,
	failed,
	isBlank,
	messageOf,
	readDecision,
} from "./core/decision.ts";
import { type Feed, formatDuration } from "./core/feed.ts";
import { assistantText } from "./transcript.ts";

const HANDOFF_TOOLS: readonly string[] = [FOLLOWUP_TOOL, FINISH_TOOL];

/** How long a stopped session may take to become idle before it is replaced. */
const STOP_GRACE_MS = 1000;

const followupSchema = Type.Object({
	prompt: Type.String({
		description:
			"Exact actionable task or required changes for the other coding agent (only when work remains; never use to confirm completion)",
	}),
	review: Type.Optional(
		Type.String({
			description:
				"Optional concise review notes or defect findings for the user explaining what still needs work",
		}),
	),
});

const finishSchema = Type.Object({
	summary: Type.Optional(
		Type.String({
			description:
				"Short completion summary (including brief verification confirmation) for the user",
		}),
	),
});

export interface CriticOptions {
	readonly modelRuntime?: ModelRuntime | undefined;
	readonly agentDir?: string | undefined;
	readonly onUsage: (record: UsageRecord) => void;
}

export interface CriticInput {
	readonly text: string;
	readonly images: readonly ImageContent[];
}

/** State of the Critic turn that is running now. */
interface Turn {
	readonly abort: AbortController;
	/** The prompt has reached the session, so new user input can steer it. */
	isDispatched: boolean;
	/** Handoff calls since the last user message. A valid turn has exactly one. */
	decisions: Decision[];
	handoffError: string;
	lastMessage: AssistantMessage | undefined;
}

/** pi keeps its model runtime private on the registry; reusing it shares logins with the Actor. */
function sharedModelRuntime(ctx: ExtensionContext): ModelRuntime | undefined {
	const runtime: unknown = Reflect.get(ctx.modelRegistry, "runtime");
	const isRuntime = typeof runtime === "object" && runtime !== null && "getAuth" in runtime;
	return isRuntime ? (runtime as ModelRuntime) : undefined;
}

export function resolveModel(
	ctx: ExtensionContext,
	name: string | undefined,
): Model<Api> | undefined {
	if (name === undefined) {
		return ctx.model;
	}
	const [provider = "", ...rest] = name.split("/");
	const available = ctx.modelRegistry.getAvailable();
	const wanted = name.toLowerCase();
	const model =
		ctx.modelRegistry.find(provider, rest.join("/")) ??
		available.find(({ id }) => id === name) ??
		ctx.modelRegistry.getAll().find(({ id }) => id === name) ??
		available.find((item) => `${item.provider}/${item.id}`.toLowerCase() === wanted) ??
		available.find(({ id }) => id.toLowerCase().includes(wanted));
	if (model === undefined) {
		throw new Error(`Critic model "${name}" could not be resolved`);
	}
	return model;
}

/** What the Critic is writing right now, including a follow-up that is still being composed. */
function draftOf(message: AssistantMessage): string {
	const written = message.content.flatMap((block) => {
		if (block.type === "text") {
			return [block.text];
		}
		return block.type === "toolCall" && HANDOFF_TOOLS.includes(block.name)
			? Object.values(block.arguments).filter((value) => typeof value === "string")
			: [];
	});
	const thinking = message.content.flatMap((block) =>
		block.type === "thinking" ? [block.thinking] : [],
	);
	return (written.length > 0 ? written : thinking).join("\n");
}

/** The Critic: a second, persistent pi session that reviews the Actor's work. */
export class Critic {
	readonly #options: CriticOptions;
	#session: AgentSession | undefined;
	#sessionFile: string | undefined;
	#hasStarted = false;
	#turn: Turn | undefined;
	/** Settles when a stopped session is idle again or has been dropped. */
	#stopping: Promise<void> = Promise.resolve();

	constructor(options: CriticOptions) {
		this.#options = options;
	}

	/** The Critic has seen a first message, so it already knows its role. */
	get hasStarted(): boolean {
		return this.#hasStarted;
	}

	/** New user input can join the running turn. False while the session is still loading. */
	get canSteer(): boolean {
		return this.#turn?.isDispatched === true;
	}

	get sessionFile(): string | undefined {
		return this.#sessionFile;
	}

	restore(sessionFile: string | undefined, hasStarted: boolean): void {
		this.#sessionFile = sessionFile;
		this.#hasStarted = hasStarted;
	}

	async steer({ text, images }: CriticInput): Promise<void> {
		await this.#session?.steer(text, [...images], { source: "extension" });
	}

	/**
	 * Stops the running turn. `run` returns at once, even while the session is still loading or if
	 * the model provider does not react.
	 */
	abort(): void {
		if (this.#turn !== undefined) {
			this.#turn.abort.abort();
			this.#stopping = this.#stopSession(this.#session);
		}
	}

	async #stopSession(session: AgentSession | undefined): Promise<void> {
		if (session === undefined) {
			return;
		}
		const isIdle = await Promise.race([
			session.abort().then(() => true),
			delay(STOP_GRACE_MS, false),
		]);
		if (!isIdle && this.#session === session) {
			// The next turn reopens the session file. Without one, the Critic starts from scratch.
			session.dispose();
			this.#session = undefined;
			this.#hasStarted = this.#sessionFile !== undefined;
		}
	}

	dispose(): void {
		this.#session?.dispose();
		this.#session = undefined;
		this.#sessionFile = undefined;
		this.#hasStarted = false;
		this.#turn = undefined;
	}

	async run(
		ctx: ExtensionContext,
		settings: Settings,
		input: CriticInput,
		feed: Feed,
	): Promise<Decision> {
		const turn: Turn = {
			abort: new AbortController(),
			isDispatched: false,
			decisions: [],
			handoffError: "",
			lastMessage: undefined,
		};
		// Set before the session loads: "off" and notes that arrive meanwhile must see a running turn.
		this.#turn = turn;
		const stopped = new Promise<void>((resolve) => {
			turn.abort.signal.addEventListener("abort", () => resolve(), { once: true });
		});
		try {
			await Promise.race([this.#work(ctx, settings, turn, input, feed), stopped]);
			return turn.abort.signal.aborted ? failed("Critic was stopped.") : decide(turn);
		} catch (error) {
			return failed(messageOf(error));
		} finally {
			if (this.#turn === turn) {
				this.#turn = undefined;
			}
		}
	}

	async #work(
		ctx: ExtensionContext,
		settings: Settings,
		turn: Turn,
		input: CriticInput,
		feed: Feed,
	): Promise<void> {
		await this.#stopping;
		const session = await this.#open(ctx, settings);
		if (!turn.abort.signal.aborted) {
			await this.#prompt(session, turn, input, feed);
		}
	}

	async #prompt(session: AgentSession, turn: Turn, input: CriticInput, feed: Feed): Promise<void> {
		const unsubscribe = session.subscribe((event) => this.#observe(event, turn, feed));
		turn.isDispatched = true;
		try {
			await session.prompt(input.text, {
				expandPromptTemplates: false,
				...(input.images.length > 0 ? { images: [...input.images] } : {}),
			});
		} finally {
			unsubscribe();
			this.#hasStarted ||= session.messages.length > 0;
			this.#sessionFile = session.sessionFile;
		}
	}

	#observe(event: AgentSessionEvent, turn: Turn, feed: Feed): void {
		switch (event.type) {
			case "message_start":
				if (event.message.role === "user") {
					// A note arrived: whatever was decided before it no longer counts.
					turn.decisions = [];
				}
				break;
			case "message_update":
				if (event.message.role === "assistant") {
					feed.stream(draftOf(event.message));
				}
				break;
			case "message_end":
				if (event.message.role === "assistant") {
					turn.lastMessage = event.message;
					feed.text(assistantText(event.message));
					const { provider, model, usage } = event.message;
					this.#options.onUsage({ kind: "critic", provider, model, usage, note: "actor-critic" });
				}
				break;
			case "tool_execution_start":
				if (!HANDOFF_TOOLS.includes(event.toolName)) {
					feed.toolStarted(event.toolCallId, event.toolName, event.args);
				}
				break;
			case "tool_execution_end":
				feed.toolEnded(event.toolCallId, event.isError);
				if (event.isError && HANDOFF_TOOLS.includes(event.toolName)) {
					turn.handoffError = `Critic called ${event.toolName} with invalid arguments.`;
				}
				break;
			case "auto_retry_start":
				feed.notice(
					`${event.errorMessage} (retry ${event.attempt}/${event.maxAttempts} in ${formatDuration(event.delayMs)})`,
				);
				break;
			case "compaction_start":
				feed.notice("Compacting the Critic's context");
				break;
		}
	}

	#handoff(tool: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal | undefined) {
		const turn = this.#turn;
		if (signal?.aborted === true || turn === undefined || turn.abort.signal.aborted) {
			return {
				content: [{ type: "text" as const, text: "Aborted." }],
				details: {},
				terminate: true,
			};
		}
		const decision = readDecision(tool, args);
		turn.decisions.push(decision);
		const reply = {
			followup: "Follow-up submitted for the other agent.",
			finished: "Task marked as finished.",
			failed: `Invalid ${tool} call: prompt must be non-blank.`,
		}[decision.kind];
		return {
			content: [{ type: "text" as const, text: reply }],
			details: decision,
			terminate: true,
		};
	}

	#handoffTools(): ToolDefinition[] {
		const followup = defineTool({
			name: FOLLOWUP_TOOL,
			label: "Submit Follow-Up",
			description:
				"Send actionable work or required changes to the other coding agent when work remains. Do NOT call this tool when the task is already satisfied — call finish_task instead.",
			promptSnippet:
				"Send required work or fixes to the other agent via prompt (only when work remains; optional review notes in review)",
			promptGuidelines: [
				"Call submit_followup ONLY when the other coding agent still needs to create, modify, or fix something; every submit_followup call triggers another coding-agent turn.",
				"Never call submit_followup to confirm that an implementation is correct or that no further action is needed — call finish_task instead.",
			],
			parameters: followupSchema,
			execute: async (_id, args, signal) => this.#handoff(FOLLOWUP_TOOL, args, signal),
		});
		const finish = defineTool({
			name: FINISH_TOOL,
			label: "Finish Task",
			description:
				"Conclude the Actor-Critic loop immediately once workspace verification confirms the task is completely satisfied and no further changes are needed.",
			promptSnippet:
				"Conclude the task immediately once verified complete (instead of calling submit_followup)",
			promptGuidelines: [
				"Once workspace checks confirm the task is satisfied, call finish_task immediately (putting any brief verification summary in summary) instead of calling submit_followup.",
				"Before calling finish_task, verify target files and checks directly in the workspace rather than assuming they already exist or pass.",
			],
			parameters: finishSchema,
			execute: async (_id, args, signal) => this.#handoff(FINISH_TOOL, args, signal),
		});
		return [followup as unknown as ToolDefinition, finish as unknown as ToolDefinition];
	}

	/** Reuses the Critic session, or creates it next to the Actor's session. */
	async #open(ctx: ExtensionContext, settings: Settings): Promise<AgentSession> {
		const model = resolveModel(ctx, settings.criticModel);
		const thinkingLevel = settings.criticThinking ?? ctx.thinkingLevel;
		const tools = [...new Set([...settings.criticTools, ...HANDOFF_TOOLS])];

		if (this.#session !== undefined) {
			const current = this.#session.model;
			if (
				model !== undefined &&
				(current?.provider !== model.provider || current.id !== model.id)
			) {
				await this.#session.setModel(model);
			}
			if (thinkingLevel !== undefined) {
				this.#session.setThinkingLevel(thinkingLevel);
			}
			this.#session.setActiveToolsByName(tools);
			return this.#session;
		}

		const agentDir = this.#options.agentDir ?? getAgentDir();
		const modelRuntime = this.#options.modelRuntime ?? sharedModelRuntime(ctx);
		const settingsManager = SettingsManager.create(ctx.cwd, agentDir);
		const resourceLoader = new DefaultResourceLoader({
			cwd: ctx.cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			packageCommandOutput: "capture",
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: ctx.cwd,
			agentDir,
			...(modelRuntime !== undefined ? { modelRuntime } : {}),
			...(model !== undefined ? { model } : {}),
			...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
			tools,
			customTools: this.#handoffTools(),
			resourceLoader,
			sessionManager: this.#sessionManager(ctx),
			settingsManager,
		});
		this.#hasStarted ||= session.messages.length > 0;
		this.#sessionFile = session.sessionFile;
		this.#session = session;
		return session;
	}

	#sessionManager(ctx: ExtensionContext): SessionManager {
		if (ctx.sessionManager.getSessionFile() === undefined) {
			return SessionManager.inMemory(ctx.cwd);
		}
		return this.#sessionFile !== undefined && existsSync(this.#sessionFile)
			? SessionManager.open(this.#sessionFile)
			: SessionManager.create(ctx.cwd, join(ctx.sessionManager.getSessionDir(), "critic"));
	}
}

function decide({ decisions, handoffError, lastMessage }: Turn): Decision {
	if (lastMessage?.stopReason === "error" || lastMessage?.stopReason === "aborted") {
		return failed(lastMessage.errorMessage ?? `Critic stopped with ${lastMessage.stopReason}`);
	}
	const [decision, ...extra] = decisions;
	if (extra.length > 0) {
		return failed("Critic invoked multiple handoff tools in the same turn.", true);
	}
	if (decision !== undefined) {
		return decision;
	}
	if (handoffError !== "") {
		return failed(handoffError, true);
	}
	const text = lastMessage === undefined ? "" : assistantText(lastMessage);
	return isBlank(text)
		? failed(`Critic answered without calling ${FOLLOWUP_TOOL} or ${FINISH_TOOL}.`, true)
		: { kind: "followup", prompt: text, review: "" };
}
