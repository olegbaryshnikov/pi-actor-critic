import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, ImageContent, Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	DefaultResourceLoader,
	type ExtensionContext,
	type ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
	type UsageRecord,
	createAgentSession,
	defineTool,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type ActorCriticConfig,
	FINISH_TASK_TOOL_NAME,
	SUBMIT_FOLLOWUP_TOOL_NAME,
} from "./config.ts";
import { extractAssistantText } from "./prompts.ts";

export type CriticDecision =
	| {
			readonly kind: "finished";
			readonly summary?: string | undefined;
	  }
	| {
			readonly kind: "followup";
			readonly followUp: string;
			readonly review?: string | undefined;
			readonly source?: "tool" | "plain_text" | undefined;
	  }
	| {
			readonly kind: "inconclusive";
			readonly reason: string;
	  }
	| {
			readonly kind: "aborted_or_error";
			readonly reason: string;
	  };

export interface CriticRunnerOptions {
	readonly modelRuntime?: ModelRuntime | undefined;
	readonly agentDir?: string | undefined;
}

interface SubmitFollowupDetails {
	readonly accepted: boolean;
	readonly prompt?: string | undefined;
	readonly review?: string | undefined;
}

interface FinishTaskDetails {
	readonly finished: true;
	readonly summary?: string | undefined;
}

type RecordedHandoff =
	| {
			readonly kind: "followup";
			readonly prompt: string;
			readonly review?: string | undefined;
	  }
	| {
			readonly kind: "finished";
			readonly summary?: string | undefined;
	  }
	| {
			readonly kind: "invalid";
			readonly reason: string;
	  };

const submitFollowupSchema = Type.Object({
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

const finishTaskSchema = Type.Object({
	summary: Type.Optional(
		Type.String({
			description:
				"Short completion summary (including brief verification confirmation) for the user",
		}),
	),
});

function isModelRuntime(value: unknown): value is ModelRuntime {
	if (value instanceof ModelRuntime) {
		return true;
	}
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const candidate = value as {
		readonly getModel?: unknown;
		readonly streamSimple?: unknown;
		readonly hasConfiguredAuth?: unknown;
		readonly getAuth?: unknown;
	};
	return (
		typeof candidate.getModel === "function" &&
		typeof candidate.streamSimple === "function" &&
		typeof candidate.hasConfiguredAuth === "function" &&
		typeof candidate.getAuth === "function"
	);
}

function extractModelRuntime(registry: ModelRegistry): ModelRuntime | undefined {
	const candidate: unknown = Reflect.get(registry, "runtime");
	return isModelRuntime(candidate) ? candidate : undefined;
}

export function resolveCriticModel(
	ctx: ExtensionContext,
	configuredModel: string | undefined,
): Model<Api> | undefined {
	if (configuredModel === undefined) {
		return ctx.model;
	}

	const trimmed = configuredModel.trim();
	const slashIndex = trimmed.indexOf("/");
	if (slashIndex !== -1) {
		const provider = trimmed.slice(0, slashIndex);
		const modelId = trimmed.slice(slashIndex + 1);
		const exact = ctx.modelRegistry.find(provider, modelId);
		if (exact !== undefined) {
			return exact;
		}
	}

	const available = ctx.modelRegistry.getAvailable();
	const exactAvailable = available.find((model) => model.id === trimmed);
	if (exactAvailable !== undefined) {
		return exactAvailable;
	}

	const allModels = ctx.modelRegistry.getAll();
	const exactCatalog = allModels.find((model) => model.id === trimmed);
	if (exactCatalog !== undefined) {
		return exactCatalog;
	}

	const lower = trimmed.toLowerCase();
	const fuzzyAvailable = available.find(
		(model) =>
			model.id.toLowerCase().includes(lower) ||
			`${model.provider}/${model.id}`.toLowerCase() === lower,
	);
	if (fuzzyAvailable !== undefined) {
		return fuzzyAvailable;
	}

	throw new Error(`Critic model "${configuredModel}" could not be resolved`);
}

export class CriticRunner {
	readonly #explicitModelRuntime: ModelRuntime | undefined;
	readonly #explicitAgentDir: string | undefined;
	#session: AgentSession | undefined;
	#restoredSessionFile: string | undefined;
	#hasStartedDialog = false;
	#isRunningTurn = false;
	#promptDispatched = false;
	#abortRequestedInTurn = false;
	#handoffCallsInTurn: RecordedHandoff[] = [];

	public constructor(options?: CriticRunnerOptions) {
		this.#explicitModelRuntime = options?.modelRuntime;
		this.#explicitAgentDir = options?.agentDir;
	}

	public get hasStartedDialog(): boolean {
		return this.#hasStartedDialog;
	}

	/**
	 * True while a Critic turn is accepted but not yet settled: this includes
	 * session initialization (`#ensureSession`), which can take a noticeable
	 * amount of time. Callers must treat an initializing turn as running so
	 * that aborts and steering are not silently dropped.
	 */
	public get isRunning(): boolean {
		return this.#isRunningTurn;
	}

	/**
	 * True only once the prompt has actually been handed to the session.
	 * Steering before that point would queue alongside the prompt instead of
	 * becoming part of the request, so callers must queue it themselves.
	 */
	public get canSteer(): boolean {
		return this.#isRunningTurn && this.#promptDispatched;
	}

	public get sessionFile(): string | undefined {
		return this.#session?.sessionFile ?? this.#restoredSessionFile;
	}

	public get session(): AgentSession | undefined {
		return this.#session;
	}

	public restoreState(params: {
		readonly criticSessionFile?: string | undefined;
		readonly hasStartedDialog: boolean;
	}): void {
		this.#restoredSessionFile = params.criticSessionFile;
		this.#hasStartedDialog = params.hasStartedDialog;
	}

	public async steer(text: string, images?: readonly ImageContent[] | undefined): Promise<boolean> {
		if (this.#session === undefined || !this.canSteer) {
			return false;
		}
		await this.#session.steer(text, images !== undefined ? [...images] : undefined, {
			source: "extension",
		});
		return true;
	}

	/**
	 * Cancel the current turn, including a turn that is still initializing its
	 * session. The flag is checked again after initialization completes, so an
	 * abort during `#ensureSession` prevents the prompt from ever being sent.
	 */
	public async abort(): Promise<void> {
		if (this.#isRunningTurn) {
			this.#abortRequestedInTurn = true;
		}
		if (this.#session !== undefined && this.#isRunningTurn) {
			await this.#session.abort();
		}
	}

	public dispose(): void {
		if (this.#session !== undefined) {
			this.#session.dispose();
			this.#session = undefined;
		}
		this.#restoredSessionFile = undefined;
		this.#hasStartedDialog = false;
		this.#isRunningTurn = false;
		this.#promptDispatched = false;
		this.#abortRequestedInTurn = false;
		this.#handoffCallsInTurn = [];
	}

	#createSubmitFollowupTool(): ToolDefinition<typeof submitFollowupSchema, SubmitFollowupDetails> {
		return defineTool<typeof submitFollowupSchema, SubmitFollowupDetails>({
			name: SUBMIT_FOLLOWUP_TOOL_NAME,
			label: "Submit Follow-Up",
			description:
				"Send actionable work or required changes to the other coding agent when work remains. Do NOT call this tool when the task is already satisfied — call finish_task instead.",
			promptSnippet:
				"Send required work or fixes to the other agent via prompt (only when work remains; optional review notes in review)",
			promptGuidelines: [
				"Call submit_followup ONLY when the other coding agent still needs to create, modify, or fix something; every submit_followup call triggers another coding-agent turn.",
				"Never call submit_followup to confirm that an implementation is correct or that no further action is needed — call finish_task instead.",
			],
			parameters: submitFollowupSchema,
			execute: async (_toolCallId, params, signal) => {
				if (signal?.aborted === true || this.#abortRequestedInTurn) {
					return {
						content: [{ type: "text", text: "Aborted." }],
						details: { accepted: false },
						terminate: true,
					};
				}

				if (params.prompt.trim().length === 0) {
					this.#handoffCallsInTurn.push({
						kind: "invalid",
						reason: `Critic called ${SUBMIT_FOLLOWUP_TOOL_NAME} with a blank prompt.`,
					});
					return {
						content: [
							{
								type: "text",
								text: `Invalid ${SUBMIT_FOLLOWUP_TOOL_NAME} call: prompt must be non-blank.`,
							},
						],
						details: { accepted: false },
						terminate: true,
					};
				}

				const review =
					params.review !== undefined && params.review.trim().length > 0
						? params.review
						: undefined;
				this.#handoffCallsInTurn.push({
					kind: "followup",
					prompt: params.prompt,
					...(review !== undefined ? { review } : {}),
				});
				return {
					content: [{ type: "text", text: "Follow-up submitted for the other agent." }],
					details: {
						accepted: true,
						prompt: params.prompt,
						...(review !== undefined ? { review } : {}),
					},
					terminate: true,
				};
			},
		});
	}

	#createFinishTaskTool(): ToolDefinition<typeof finishTaskSchema, FinishTaskDetails> {
		return defineTool<typeof finishTaskSchema, FinishTaskDetails>({
			name: FINISH_TASK_TOOL_NAME,
			label: "Finish Task",
			description:
				"Conclude the Actor-Critic loop immediately once workspace verification confirms the task is completely satisfied and no further changes are needed.",
			promptSnippet:
				"Conclude the task immediately once verified complete (instead of calling submit_followup)",
			promptGuidelines: [
				"Once workspace checks confirm the task is satisfied, call finish_task immediately (putting any brief verification summary in summary) instead of calling submit_followup.",
				"Before calling finish_task, verify target files and checks directly in the workspace rather than assuming they already exist or pass.",
			],
			parameters: finishTaskSchema,
			execute: async (_toolCallId, params, signal) => {
				if (signal?.aborted === true || this.#abortRequestedInTurn) {
					return {
						content: [{ type: "text", text: "Aborted." }],
						details: { finished: true },
						terminate: true,
					};
				}
				const summary =
					params.summary !== undefined && params.summary.trim().length > 0
						? params.summary
						: undefined;
				this.#handoffCallsInTurn.push({
					kind: "finished",
					...(summary !== undefined ? { summary } : {}),
				});
				return {
					content: [{ type: "text", text: "Task marked as finished." }],
					details: {
						finished: true,
						summary: params.summary,
					},
					terminate: true,
				};
			},
		});
	}

	#readHandoffDecision(): CriticDecision | undefined {
		if (this.#handoffCallsInTurn.length === 0) {
			return undefined;
		}
		if (this.#handoffCallsInTurn.length > 1) {
			return {
				kind: "inconclusive",
				reason: `Critic invoked multiple handoff tools (${SUBMIT_FOLLOWUP_TOOL_NAME}/${FINISH_TASK_TOOL_NAME}) in the same turn.`,
			};
		}
		const call = this.#handoffCallsInTurn[0];
		if (call === undefined) {
			return undefined;
		}
		if (call.kind === "invalid") {
			return {
				kind: "inconclusive",
				reason: call.reason,
			};
		}
		if (call.kind === "finished") {
			return {
				kind: "finished",
				...(call.summary !== undefined ? { summary: call.summary } : {}),
			};
		}
		return {
			kind: "followup",
			followUp: call.prompt,
			...(call.review !== undefined ? { review: call.review } : {}),
			source: "tool",
		};
	}

	async #ensureSession(ctx: ExtensionContext, config: ActorCriticConfig): Promise<AgentSession> {
		const targetModel = resolveCriticModel(ctx, config.criticModel);
		const targetThinking: ThinkingLevel | undefined =
			config.criticThinkingLevel ?? ctx.thinkingLevel;
		const desiredTools = [
			...new Set([...config.criticTools, SUBMIT_FOLLOWUP_TOOL_NAME, FINISH_TASK_TOOL_NAME]),
		];

		if (this.#session !== undefined) {
			if (
				targetModel !== undefined &&
				(this.#session.model?.provider !== targetModel.provider ||
					this.#session.model?.id !== targetModel.id)
			) {
				await this.#session.setModel(targetModel);
			}
			if (targetThinking !== undefined && this.#session.thinkingLevel !== targetThinking) {
				this.#session.setThinkingLevel(targetThinking);
			}
			this.#session.setActiveToolsByName(desiredTools);
			return this.#session;
		}

		const agentDir = this.#explicitAgentDir ?? getAgentDir();
		const modelRuntime = this.#explicitModelRuntime ?? extractModelRuntime(ctx.modelRegistry);
		const settingsManager = SettingsManager.create(ctx.cwd, agentDir);

		const resourceLoader = new DefaultResourceLoader({
			cwd: ctx.cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			packageCommandOutput: "capture",
		});
		await resourceLoader.reload();

		const actorSessionFile = ctx.sessionManager.getSessionFile();
		let sessionManager: SessionManager;
		if (actorSessionFile !== undefined) {
			if (this.#restoredSessionFile !== undefined && existsSync(this.#restoredSessionFile)) {
				sessionManager = SessionManager.open(this.#restoredSessionFile);
			} else {
				const criticSessionDir = join(ctx.sessionManager.getSessionDir(), "critic");
				sessionManager = SessionManager.create(ctx.cwd, criticSessionDir);
			}
		} else {
			sessionManager = SessionManager.inMemory(ctx.cwd);
		}

		const submitFollowupTool = this.#createSubmitFollowupTool();
		const finishTool = this.#createFinishTaskTool();
		const { session } = await createAgentSession({
			cwd: ctx.cwd,
			agentDir,
			...(modelRuntime !== undefined ? { modelRuntime } : {}),
			...(targetModel !== undefined ? { model: targetModel } : {}),
			...(targetThinking !== undefined ? { thinkingLevel: targetThinking } : {}),
			tools: desiredTools,
			customTools: [
				submitFollowupTool as unknown as ToolDefinition,
				finishTool as unknown as ToolDefinition,
			],
			resourceLoader,
			sessionManager,
			settingsManager,
		});

		if (session.messages.length > 0) {
			this.#hasStartedDialog = true;
		}
		this.#restoredSessionFile = session.sessionFile;
		this.#session = session;
		return session;
	}

	public async runTurn(
		ctx: ExtensionContext,
		config: ActorCriticConfig,
		promptText: string,
		images: readonly ImageContent[],
		onUsage?: ((record: UsageRecord) => void) | undefined,
	): Promise<CriticDecision> {
		// Claim the turn BEFORE initialization: the Critic must count as running
		// while its session/resources load, otherwise `/actor-critic off` and
		// mid-task clarifications arriving in that window are misrouted.
		this.#abortRequestedInTurn = false;
		this.#handoffCallsInTurn = [];
		this.#promptDispatched = false;
		this.#isRunningTurn = true;

		let session: AgentSession;
		try {
			session = await this.#ensureSession(ctx, config);
		} catch (error) {
			this.#isRunningTurn = false;
			return {
				kind: "aborted_or_error",
				reason: error instanceof Error ? error.message : String(error),
			};
		}

		// An abort that arrived while initializing must win: never send the prompt.
		if (this.#abortRequestedInTurn) {
			this.#isRunningTurn = false;
			return { kind: "aborted_or_error", reason: "Critic turn was aborted." };
		}

		const startIndex = session.messages.length;

		const unsubscribe = session.subscribe((event) => {
			if (
				onUsage !== undefined &&
				event.type === "message_end" &&
				event.message.role === "assistant"
			) {
				onUsage({
					kind: "critic",
					provider: event.message.provider,
					model: event.message.model,
					usage: event.message.usage,
					note: "actor-critic",
				});
			}
		});

		this.#promptDispatched = true;
		try {
			await session.prompt(promptText, {
				expandPromptTemplates: false,
				...(images.length > 0 ? { images: [...images] } : {}),
			});
		} catch (error) {
			if (session.messages.length > 0) {
				this.#hasStartedDialog = true;
			}
			this.#restoredSessionFile = session.sessionFile;
			return {
				kind: "aborted_or_error",
				reason: error instanceof Error ? error.message : String(error),
			};
		} finally {
			unsubscribe();
			this.#promptDispatched = false;
			this.#isRunningTurn = false;
		}

		if (session.messages.length > 0) {
			this.#hasStartedDialog = true;
		}
		this.#restoredSessionFile = session.sessionFile;

		if (this.#abortRequestedInTurn) {
			return {
				kind: "aborted_or_error",
				reason: "Critic turn was aborted.",
			};
		}

		const turnMessages = session.messages.slice(startIndex);
		const turnAssistants: AssistantMessage[] = [];
		let failedHandoffToolError: string | undefined;
		for (const msg of turnMessages) {
			if (msg.role === "assistant") {
				turnAssistants.push(msg);
			} else if (
				msg.role === "toolResult" &&
				msg.isError === true &&
				(msg.toolName === SUBMIT_FOLLOWUP_TOOL_NAME || msg.toolName === FINISH_TASK_TOOL_NAME)
			) {
				const errText = msg.content
					.filter((block): block is { type: "text"; text: string } => block.type === "text")
					.map((block) => block.text)
					.join("\n")
					.trim();
				failedHandoffToolError =
					errText.length > 0 ? errText : `Critic called ${msg.toolName} with invalid arguments.`;
			}
		}

		const lastAssistant = turnAssistants[turnAssistants.length - 1];
		if (
			lastAssistant !== undefined &&
			(lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted")
		) {
			return {
				kind: "aborted_or_error",
				reason: lastAssistant.errorMessage ?? `Critic stopped with ${lastAssistant.stopReason}`,
			};
		}

		const handoff = this.#readHandoffDecision();
		if (handoff !== undefined) {
			return handoff;
		}

		if (failedHandoffToolError !== undefined) {
			return {
				kind: "inconclusive",
				reason: failedHandoffToolError,
			};
		}

		if (lastAssistant === undefined) {
			return {
				kind: "inconclusive",
				reason: `Critic produced no assistant response without calling ${SUBMIT_FOLLOWUP_TOOL_NAME} or ${FINISH_TASK_TOOL_NAME}.`,
			};
		}

		const finalText = extractAssistantText(lastAssistant);
		if (finalText.trim().length === 0) {
			return {
				kind: "inconclusive",
				reason: `Critic produced empty output without calling ${SUBMIT_FOLLOWUP_TOOL_NAME} or ${FINISH_TASK_TOOL_NAME}.`,
			};
		}

		return {
			kind: "followup",
			followUp: finalText,
			source: "plain_text",
		};
	}
}
