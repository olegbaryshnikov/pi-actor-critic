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
import { type ActorCriticConfig, FINISH_TASK_TOOL_NAME } from "./config.ts";
import { extractAssistantText } from "./prompts.ts";

export type CriticDecision =
	| {
			readonly kind: "finished";
			readonly summary?: string | undefined;
			readonly assistantText: string;
	  }
	| {
			readonly kind: "followup";
			readonly followUp: string;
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

interface FinishTaskDetails {
	readonly finished: true;
	readonly summary?: string | undefined;
}

const finishTaskSchema = Type.Object({
	summary: Type.Optional(
		Type.String({ description: "Optional brief note confirming task completion" }),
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

function extractFinalTurnText(messages: readonly AssistantMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg === undefined) {
			continue;
		}
		const text = extractAssistantText(msg);
		if (text.length > 0) {
			return text;
		}
	}
	return "";
}

export class CriticRunner {
	readonly #explicitModelRuntime: ModelRuntime | undefined;
	readonly #explicitAgentDir: string | undefined;
	#session: AgentSession | undefined;
	#restoredSessionFile: string | undefined;
	#hasStartedDialog = false;
	#isRunningTurn = false;
	#taskFinishedInTurn = false;
	#finishSummary: string | undefined;

	public constructor(options?: CriticRunnerOptions) {
		this.#explicitModelRuntime = options?.modelRuntime;
		this.#explicitAgentDir = options?.agentDir;
	}

	public get hasStartedDialog(): boolean {
		return this.#hasStartedDialog;
	}

	public get isRunning(): boolean {
		return this.#isRunningTurn;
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
		if (this.#session === undefined || !this.#isRunningTurn) {
			return false;
		}
		await this.#session.steer(text, images !== undefined ? [...images] : undefined, {
			source: "extension",
		});
		return true;
	}

	public async abort(): Promise<void> {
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
		this.#taskFinishedInTurn = false;
		this.#finishSummary = undefined;
	}

	#createFinishTaskTool(): ToolDefinition<typeof finishTaskSchema, FinishTaskDetails> {
		return defineTool({
			name: FINISH_TASK_TOOL_NAME,
			label: "Finish Task",
			description:
				"Conclude the Actor-Critic loop when the implementation completely and accurately satisfies the task.",
			promptSnippet: "Conclude the task when implementation is verified complete",
			parameters: finishTaskSchema,
			execute: async (_toolCallId, params) => {
				this.#taskFinishedInTurn = true;
				this.#finishSummary = params.summary;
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

	async #ensureSession(ctx: ExtensionContext, config: ActorCriticConfig): Promise<AgentSession> {
		const targetModel = resolveCriticModel(ctx, config.criticModel);
		const targetThinking: ThinkingLevel | undefined =
			config.criticThinkingLevel ?? ctx.thinkingLevel;
		const desiredTools = [...new Set([...config.criticTools, FINISH_TASK_TOOL_NAME])];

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

		const finishTool = this.#createFinishTaskTool();
		const { session } = await createAgentSession({
			cwd: ctx.cwd,
			agentDir,
			...(modelRuntime !== undefined ? { modelRuntime } : {}),
			...(targetModel !== undefined ? { model: targetModel } : {}),
			...(targetThinking !== undefined ? { thinkingLevel: targetThinking } : {}),
			tools: desiredTools,
			customTools: [finishTool as unknown as ToolDefinition],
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
		let session: AgentSession;
		try {
			session = await this.#ensureSession(ctx, config);
		} catch (error) {
			return {
				kind: "aborted_or_error",
				reason: error instanceof Error ? error.message : String(error),
			};
		}

		const startIndex = session.messages.length;
		this.#taskFinishedInTurn = false;
		this.#finishSummary = undefined;
		this.#isRunningTurn = true;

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
			this.#isRunningTurn = false;
		}

		if (session.messages.length > 0) {
			this.#hasStartedDialog = true;
		}
		this.#restoredSessionFile = session.sessionFile;

		const turnAssistants: AssistantMessage[] = [];
		for (const msg of session.messages.slice(startIndex)) {
			if (msg.role === "assistant") {
				turnAssistants.push(msg);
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

		if (this.#taskFinishedInTurn) {
			const assistantText = extractFinalTurnText(turnAssistants);
			return {
				kind: "finished",
				summary: this.#finishSummary,
				assistantText,
			};
		}

		if (lastAssistant === undefined) {
			return {
				kind: "inconclusive",
				reason: `Critic produced no assistant response without calling ${FINISH_TASK_TOOL_NAME}.`,
			};
		}

		const finalText = extractAssistantText(lastAssistant);
		if (finalText.trim().length === 0) {
			return {
				kind: "inconclusive",
				reason: `Critic produced empty output without calling ${FINISH_TASK_TOOL_NAME}.`,
			};
		}

		return {
			kind: "followup",
			followUp: finalText,
		};
	}
}
