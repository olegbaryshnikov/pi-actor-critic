import type { ImageContent } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ModelRuntime,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Box, Text } from "@earendil-works/pi-tui";
import {
	type ActorCriticConfig,
	DISPLAY_MODES,
	FOLLOWUP_FORMATS,
	type FollowupFormat,
	MID_TASK_RECIPIENTS,
	type PartialActorCriticConfig,
	isDisplayMode,
	isFollowupFormat,
	isMidTaskInputRecipient,
	loadEffectiveConfig,
	mergeConfigs,
	parsePartialConfig,
	readFlagConfigLayer,
	registerExtensionFlags,
} from "./config.ts";
import { CriticRunner } from "./critic.ts";
import { SUPPORTED_LOCALES, resolveLocale } from "./i18n.ts";
import {
	type CriticClarification,
	buildCriticFormulatePrompt,
	buildCriticReviewPrompt,
	formatActorInitialPrompt,
	formatClarificationMessage,
	formatCritiqueMessage,
	resolveCompletionMessage,
	squashIterationEntries,
} from "./prompts.ts";

export {
	type ActorCriticConfig,
	type ActorCriticPromptsConfig,
	CONFIG_FILE_NAME,
	DEFAULT_CONFIG,
	DEFAULT_CRITIC_TOOLS,
	DEFAULT_PROMPTS,
	DISPLAY_MODES,
	type DisplayMode,
	EXTENSION_FLAGS,
	FINISH_TASK_TOOL_NAME,
	FOLLOWUP_FORMATS,
	type FollowupFormat,
	isDisplayMode,
	isFollowupFormat,
	isMidTaskInputRecipient,
	isThinkingLevel,
	type LoadConfigOptions,
	type LoadConfigResult,
	loadEffectiveConfig,
	MID_TASK_RECIPIENTS,
	type MidTaskInputRecipient,
	mergeConfigs,
	type ParsePartialConfigOptions,
	type PartialActorCriticConfig,
	type PartialActorCriticPromptsConfig,
	parsePartialConfig,
	readConfigFileIfExists,
	SUBMIT_FOLLOWUP_TOOL_NAME,
	THINKING_LEVELS,
} from "./config.ts";
export {
	type CriticDecision,
	CriticRunner,
	type CriticRunnerOptions,
	resolveCriticModel,
} from "./critic.ts";
export {
	buildActorLanguageInstruction,
	buildCriticLanguageInstruction,
	type CriticLanguageTemplateSet,
	getExplicitPromptOverrides,
	getLocaleMessages,
	isSupportedLocale,
	LOCALE_DICTIONARIES,
	type LocaleMessages,
	type LocalePromptsSubset,
	type ResolvedPromptOverrides,
	resolveLocale,
	resolveLocalizedPrompts,
	SUPPORTED_LOCALES,
	type SupportedLocale,
} from "./i18n.ts";
export {
	applyActorInitialLanguage,
	type BuildCriticFormulatePromptOptions,
	type BuildCriticReviewPromptInput,
	buildCriticFormulatePrompt,
	buildCriticReviewPrompt,
	type CriticClarification,
	type CriticPromptPayload,
	EMPTY_OUTPUT_PLACEHOLDER,
	extractAssistantText,
	formatActorInitialPrompt,
	formatClarificationMessage,
	formatCritiqueMessage,
	resolveCompletionMessage,
	squashAssistantMessages,
	squashIterationEntries,
} from "./prompts.ts";
export {
	isPromptTemplateFileSource,
	PROMPT_PLACEHOLDERS,
	type PromptTemplateFileSource,
	type PromptTemplateKey,
	type PromptTemplateSource,
	type ResolveTemplateSourceOptions,
	renderPromptTemplate,
	resolvePromptTemplateSource,
	type TemplateToken,
	validateAndParseTemplate,
	validatePromptTemplate,
} from "./templates.ts";

export const STATE_ENTRY_TYPE = "actor-critic-state";
export const CRITIQUE_MESSAGE_TYPE = "actor-critic-critique";
export const REVIEW_ENTRY_TYPE = "actor-critic-review";
export const COMPLETION_ENTRY_TYPE = "actor-critic-completion";
const STATUS_KEY = "actor-critic";
const CRITIC_WIDGET_KEY = "actor-critic-critic";

/** Critic-produced output shown to the user (review of an Actor iteration, or final completion). */
interface CriticOutput {
	readonly kind: "review" | "completion";
	readonly text: string;
	readonly iteration?: number | undefined;
}

function formatCriticWidget(output: CriticOutput): string[] {
	const heading =
		output.kind === "review"
			? `[Critic review${output.iteration !== undefined ? ` #${String(output.iteration)}` : ""}]`
			: "[Critic]";
	return [heading, ...output.text.split("\n")];
}

export const LOOP_OUTCOMES = ["finished", "inconclusive", "error", "max_iterations"] as const;

// Guards the re-review loop used when clarifications arrive mid-turn. Each extra
// pass only happens when new input was actually accepted during the previous one.
const MAX_DEFERRED_REVIEW_PASSES = 4;
export type LoopOutcome = (typeof LOOP_OUTCOMES)[number];

export function isLoopOutcome(value: unknown): value is LoopOutcome {
	return typeof value === "string" && (LOOP_OUTCOMES as readonly string[]).includes(value);
}

export interface ActorCriticExtensionOptions {
	readonly config?: PartialActorCriticConfig | undefined;
	readonly agentDir?: string | undefined;
	readonly modelRuntime?: ModelRuntime | undefined;
}

export interface ReviewEntryData {
	readonly review: string;
	readonly iteration?: number | undefined;
}

export interface CompletionEntryData {
	readonly message: string;
}

interface PersistedState {
	readonly criticSessionFile?: string | undefined;
	readonly firstDialogCompleted: boolean;
	readonly criticDialogStarted?: boolean | undefined;
	readonly lastOutcome?: LoopOutcome | undefined;
	readonly lastError?: string | undefined;
	readonly runtimeOverrides?: PartialActorCriticConfig | undefined;
}

interface TransientTask {
	readonly text: string;
	readonly images?: readonly ImageContent[] | undefined;
}

interface PendingActorFollowUp {
	readonly text: string;
	readonly review?: string | undefined;
	readonly format: FollowupFormat;
	readonly iteration: number;
}

interface CritiqueMessageDetails {
	readonly iteration?: number | undefined;
}

interface RawPersistedState {
	readonly criticSessionFile?: unknown;
	readonly firstDialogCompleted?: unknown;
	readonly criticDialogStarted?: unknown;
	readonly lastOutcome?: unknown;
	readonly lastError?: unknown;
	readonly runtimeOverrides?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePersistedState(raw: unknown): PersistedState | undefined {
	if (!isPlainObject(raw)) {
		return undefined;
	}
	const record = raw as RawPersistedState;
	const criticSessionFile =
		typeof record.criticSessionFile === "string" && record.criticSessionFile.length > 0
			? record.criticSessionFile
			: undefined;
	const firstDialogCompleted = record.firstDialogCompleted === true;
	const criticDialogStarted =
		typeof record.criticDialogStarted === "boolean"
			? record.criticDialogStarted
			: firstDialogCompleted;
	const lastOutcome = isLoopOutcome(record.lastOutcome) ? record.lastOutcome : undefined;
	const lastError =
		typeof record.lastError === "string" && record.lastError.length > 0
			? record.lastError
			: undefined;

	let runtimeOverrides: PartialActorCriticConfig | undefined;
	if (record.runtimeOverrides !== undefined) {
		try {
			runtimeOverrides = parsePartialConfig(record.runtimeOverrides, {
				allowTemplateFiles: false,
			});
		} catch {
			runtimeOverrides = undefined;
		}
	}

	return {
		criticSessionFile,
		firstDialogCompleted,
		criticDialogStarted,
		lastOutcome,
		lastError,
		runtimeOverrides,
	};
}

function reportDiagnostic(
	ctx: ExtensionContext,
	message: string,
	level: "info" | "warning" | "error",
	printInHeadless = false,
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
		return;
	}
	if (level === "error" || level === "warning") {
		console.error(`[actor-critic] ${message}`);
	} else if (printInHeadless) {
		console.error(message);
	}
}

/**
 * Ask the predefined pre-review question through pi's native text-input
 * dialog. Returns the user's answer preserved verbatim, or undefined when:
 * - the mode has no supported interactive text input (print/RPC/JSON) —
 *   stdin is never touched, so those modes cannot hang;
 * - the answer is blank (trimming detects emptiness only);
 * - the dialog was cancelled; or
 * - `signal` aborted (disable/reset/shutdown released the dialog) or the
 *   UI failed to open it.
 */
async function promptReviewCheckpoint(
	ctx: ExtensionContext,
	question: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (ctx.mode !== "tui") {
		return undefined;
	}
	try {
		const answer = await ctx.ui.input(question, undefined, { signal });
		if (signal.aborted || answer === undefined) {
			return undefined;
		}
		return answer.trim().length > 0 ? answer : undefined;
	} catch {
		return undefined;
	}
}

const SUBCOMMANDS = [
	"status",
	"on",
	"off",
	"followup user",
	"followup critique",
	"display both",
	"display actor",
	"display critic",
	"language-rules on",
	"language-rules off",
	"mid-task critic",
	"mid-task actor",
	"formulate on",
	"formulate off",
	"actor-lang ",
	"critic-lang ",
	"model ",
	"max ",
] as const;

export function createActorCriticExtension(
	options?: ActorCriticExtensionOptions,
): ExtensionFactory {
	return function actorCriticExtensionInstance(pi: ExtensionAPI): void {
		registerExtensionFlags(pi);

		const critic = new CriticRunner({
			modelRuntime: options?.modelRuntime,
			agentDir: options?.agentDir,
		});

		let runtimeOverrides: PartialActorCriticConfig = {};
		let config: ActorCriticConfig = mergeConfigs(
			loadEffectiveConfig({
				cwd: process.cwd(),
				isProjectTrusted: false,
				agentDir: options?.agentDir,
				programmatic: options?.config,
			}).config,
		);

		let loopActive = false;
		let iterationCount = 0;
		let iterationStartLeafId: string | null = null;
		let firstDialogPending = true;
		let sessionHydrated = false;
		let lastOutcome: LoopOutcome | undefined;
		let lastError: string | undefined;
		let transientInitialTask: TransientTask | undefined;
		let pendingClarifications: CriticClarification[] = [];
		// Incremented whenever an in-flight operation is invalidated (disable,
		// session reset, shutdown). A Critic turn compares the value it captured
		// on entry so a stale result can never schedule Actor or emit messages.
		let operationGeneration = 0;
		// The pre-review checkpoint dialog currently awaiting an answer, if any.
		// The same disable/reset/shutdown paths that bump `operationGeneration`
		// abort this controller, so a cancelled task releases the pending wait
		// (and dismisses the native dialog) instead of leaving it open.
		let pendingCheckpointDialog: AbortController | undefined;
		let pendingFollowUpToActor: PendingActorFollowUp | undefined;
		let expectingExtensionFollowUpCount = 0;

		function resetLoopTransientState(): void {
			operationGeneration += 1;
			pendingCheckpointDialog?.abort();
			pendingCheckpointDialog = undefined;
			loopActive = false;
			iterationCount = 0;
			iterationStartLeafId = null;
			transientInitialTask = undefined;
			pendingClarifications = [];
			pendingFollowUpToActor = undefined;
		}

		function hydrateFromSession(ctx: ExtensionContext, notifyWarnings: boolean): void {
			sessionHydrated = true;
			resetLoopTransientState();
			expectingExtensionFollowUpCount = 0;
			runtimeOverrides = {};
			firstDialogPending = true;
			lastOutcome = undefined;
			lastError = undefined;

			let latestPersisted: PersistedState | undefined;
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE) {
					const parsed = parsePersistedState(entry.data);
					if (parsed !== undefined) {
						latestPersisted = parsed;
					}
				}
			}

			if (latestPersisted !== undefined) {
				firstDialogPending = !latestPersisted.firstDialogCompleted;
				lastOutcome = latestPersisted.lastOutcome;
				lastError = latestPersisted.lastError;
				if (latestPersisted.runtimeOverrides !== undefined) {
					runtimeOverrides = latestPersisted.runtimeOverrides;
				}
				critic.restoreState({
					criticSessionFile: latestPersisted.criticSessionFile,
					hasStartedDialog:
						latestPersisted.criticDialogStarted ?? latestPersisted.firstDialogCompleted,
				});
			} else {
				const hasPriorConversation = ctx.sessionManager
					.getBranch()
					.some((entry) => entry.type === "message" && entry.message.role === "user");
				firstDialogPending = !hasPriorConversation;
				critic.restoreState({
					criticSessionFile: undefined,
					hasStartedDialog: false,
				});
			}

			refreshConfig(ctx, notifyWarnings);
			updateStatusUi(ctx);
		}

		/**
		 * True when the operation captured at `generation` is still the live one:
		 * the plugin is enabled and nothing has reset the loop since (disable,
		 * re-enable, hydrate, shutdown). Stale results must be dropped silently.
		 */
		function isOperationCurrent(generation: number): boolean {
			return config.enabled && loopActive && generation === operationGeneration;
		}

		function persistState(): void {
			const data: PersistedState = {
				criticSessionFile: critic.sessionFile,
				firstDialogCompleted: !firstDialogPending,
				criticDialogStarted: critic.hasStartedDialog,
				...(lastOutcome !== undefined ? { lastOutcome } : {}),
				...(lastError !== undefined ? { lastError } : {}),
				...(Object.keys(runtimeOverrides).length > 0 ? { runtimeOverrides } : {}),
			};
			pi.appendEntry(STATE_ENTRY_TYPE, data);
		}

		function recordOutcome(outcome: LoopOutcome, error?: string): void {
			lastOutcome = outcome;
			lastError = error;
			persistState();
		}

		function refreshConfig(ctx: ExtensionContext, notifyWarnings: boolean): void {
			let flagLayer: PartialActorCriticConfig | undefined;
			try {
				flagLayer = readFlagConfigLayer(pi);
			} catch (error) {
				if (notifyWarnings) {
					const msg = error instanceof Error ? error.message : String(error);
					reportDiagnostic(ctx, `actor-critic flag error: ${msg}`, "warning");
				}
			}

			const loaded = loadEffectiveConfig({
				cwd: ctx.cwd,
				isProjectTrusted: ctx.isProjectTrusted(),
				agentDir: options?.agentDir,
				programmatic: options?.config,
				flags: flagLayer,
				runtime: runtimeOverrides,
			});

			config = loaded.config;

			if (notifyWarnings) {
				for (const warning of loaded.warnings) {
					reportDiagnostic(ctx, warning, "warning");
				}
			}
		}

		function updateStatusUi(ctx: ExtensionContext, phase?: string): void {
			if (!ctx.hasUI) {
				return;
			}
			if (!config.enabled) {
				ctx.ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			const queuedSuffix =
				pendingClarifications.length > 0 ? ` (+${pendingClarifications.length} note)` : "";
			if (phase !== undefined) {
				ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", `⇄ ${phase}${queuedSuffix}`));
				return;
			}
			if (loopActive) {
				ctx.ui.setStatus(
					STATUS_KEY,
					ctx.ui.theme.fg("accent", `⇄ AC #${iterationCount + 1}${queuedSuffix}`),
				);
			} else {
				ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("muted", `⇄ AC${queuedSuffix}`));
			}
		}

		function renderCriticBox(
			theme: Theme,
			body: string,
			iteration?: number | undefined,
			paddingX = 1,
			label = "Critic",
		): Box {
			const iterLabel = iteration !== undefined ? ` #${iteration}` : "";
			const badge = theme.fg("accent", `[${label}${iterLabel}]`);
			const box = new Box(paddingX, 1, (text) => theme.bg("customMessageBg", text));
			box.addChild(new Text(`${badge}\n${body}`, 0, 0));
			return box;
		}

		/**
		 * Shows Critic output according to `displayMode`:
		 * - `both`: inline Critic boxes in the transcript (default);
		 * - `critic`: TUI pins the latest Critic output in a widget above the editor;
		 * - `actor`: Critic output is hidden from the UI (still sent to the Actor/session).
		 */
		function presentCriticOutput(ctx: ExtensionContext, output: CriticOutput): void {
			if (config.displayMode === "actor") {
				return;
			}
			if (ctx.mode === "tui" && config.displayMode === "critic") {
				ctx.ui.setWidget(CRITIC_WIDGET_KEY, formatCriticWidget(output));
				return;
			}
			if (output.kind === "review") {
				pi.appendEntry<ReviewEntryData>(REVIEW_ENTRY_TYPE, {
					review: output.text,
					...(output.iteration !== undefined ? { iteration: output.iteration } : {}),
				});
			} else {
				pi.appendEntry<CompletionEntryData>(COMPLETION_ENTRY_TYPE, { message: output.text });
			}
			if (ctx.mode === "tui") {
				return;
			}
			if (ctx.hasUI) {
				ctx.ui.notify(output.text, "info");
				return;
			}
			if (ctx.mode === "print") {
				console.error(`[${output.kind === "review" ? "Critic review" : "Critic"}] ${output.text}`);
			}
		}

		function deliverReviewNote(
			ctx: ExtensionContext,
			review: string | undefined,
			iteration?: number | undefined,
		): void {
			if (review === undefined || review.trim().length === 0) {
				return;
			}
			presentCriticOutput(ctx, { kind: "review", text: review, iteration });
		}

		function deliverCompletionMessage(ctx: ExtensionContext, summary: string | undefined): void {
			const message = resolveCompletionMessage(config.prompts, summary);
			presentCriticOutput(ctx, { kind: "completion", text: message });
		}

		pi.registerMessageRenderer<CritiqueMessageDetails>(
			CRITIQUE_MESSAGE_TYPE,
			(message, { outputPad }, theme) => {
				const rawText =
					typeof message.content === "string"
						? message.content
						: message.content
								.filter((part) => part.type === "text")
								.map((part) => part.text)
								.join("\n");

				return renderCriticBox(theme, rawText, message.details?.iteration, outputPad);
			},
		);

		pi.registerEntryRenderer<ReviewEntryData>(REVIEW_ENTRY_TYPE, (entry, _options, theme) => {
			const rawData: unknown = entry.data;
			const review =
				isPlainObject(rawData) && typeof rawData["review"] === "string"
					? rawData["review"]
					: undefined;
			if (review === undefined || review.trim().length === 0) {
				return undefined;
			}
			const iteration =
				isPlainObject(rawData) && typeof rawData["iteration"] === "number"
					? rawData["iteration"]
					: undefined;
			return renderCriticBox(theme, review, iteration, 1, "Critic review");
		});

		pi.registerEntryRenderer<CompletionEntryData>(
			COMPLETION_ENTRY_TYPE,
			(entry, _options, theme) => {
				const rawData: unknown = entry.data;
				const message =
					isPlainObject(rawData) && typeof rawData["message"] === "string"
						? rawData["message"]
						: undefined;
				if (message === undefined || message.trim().length === 0) {
					return undefined;
				}
				return renderCriticBox(theme, message);
			},
		);

		pi.registerCommand("actor-critic", {
			description:
				"Inspect or configure Actor-Critic loop (status | on | off | followup <user|critique> | display <both|actor|critic> | language-rules <on|off> | mid-task <critic|actor> | formulate <on|off> | actor-lang <locale|default> | critic-lang <locale|default> | model <provider/model|default> | max <n>)",
			getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
				const matches = SUBCOMMANDS.filter((cmd) => cmd.startsWith(prefix)).map((cmd) => ({
					value: cmd,
					label: cmd,
				}));
				return matches.length > 0 ? matches : null;
			},
			handler: async (rawArgs, ctx) => {
				const trimmed = rawArgs.trim();
				if (trimmed.length === 0 || trimmed === "status") {
					const summary = [
						`enabled: ${String(config.enabled)}`,
						`followupFormat: ${config.followupFormat}`,
						`displayMode: ${config.displayMode}`,
						`languageRules: ${String(config.languageRules)}`,
						`midTaskInputRecipient: ${config.midTaskInputRecipient}`,
						`criticFormulatesTask: ${String(config.criticFormulatesTask)}`,
						`maxCriticRounds: ${String(config.maxCriticRounds)}`,
						`actorLanguage: ${config.actorLanguage ?? "(default)"}`,
						`criticLanguage: ${config.criticLanguage ?? "(default)"}`,
						`criticModel: ${config.criticModel ?? "(same as actor)"}`,
						`criticSession: ${critic.sessionFile ?? (critic.session !== undefined ? "in-memory" : "not started")}`,
						`loopActive: ${String(loopActive)} (iteration ${String(iterationCount)})`,
						`lastOutcome: ${lastOutcome ?? "none"}`,
						...(lastError !== undefined ? [`lastError: ${lastError}`] : []),
					].join("\n");
					reportDiagnostic(ctx, summary, "info", true);
					return;
				}

				const parts = trimmed.split(/\s+/);
				const sub = parts[0];
				const arg = parts[1];

				if (sub === "on" || sub === "off") {
					runtimeOverrides = { ...runtimeOverrides, enabled: sub === "on" };
					if (sub === "off") {
						resetLoopTransientState();
						await critic.abort();
					}
				} else if (sub === "followup") {
					if (!isFollowupFormat(arg)) {
						reportDiagnostic(
							ctx,
							`Usage: /actor-critic followup <${FOLLOWUP_FORMATS.join("|")}>`,
							"warning",
						);
						return;
					}
					runtimeOverrides = { ...runtimeOverrides, followupFormat: arg };
				} else if (sub === "mid-task") {
					if (!isMidTaskInputRecipient(arg)) {
						reportDiagnostic(
							ctx,
							`Usage: /actor-critic mid-task <${MID_TASK_RECIPIENTS.join("|")}>`,
							"warning",
						);
						return;
					}
					runtimeOverrides = { ...runtimeOverrides, midTaskInputRecipient: arg };
				} else if (sub === "formulate") {
					if (arg !== "on" && arg !== "off") {
						reportDiagnostic(ctx, "Usage: /actor-critic formulate <on|off>", "warning");
						return;
					}
					runtimeOverrides = {
						...runtimeOverrides,
						criticFormulatesTask: arg === "on",
					};
				} else if (sub === "actor-lang" || sub === "critic-lang") {
					const fieldName = sub === "actor-lang" ? "actorLanguage" : "criticLanguage";
					if (arg === undefined) {
						reportDiagnostic(
							ctx,
							`Usage: /actor-critic ${sub} <${SUPPORTED_LOCALES.join("|")}|default>`,
							"warning",
						);
						return;
					}
					if (arg === "default" || arg === "off") {
						runtimeOverrides = { ...runtimeOverrides, [fieldName]: null };
					} else {
						try {
							const resolved = resolveLocale(arg, fieldName);
							runtimeOverrides = { ...runtimeOverrides, [fieldName]: resolved };
						} catch (error) {
							const msg = error instanceof Error ? error.message : String(error);
							reportDiagnostic(ctx, msg, "warning");
							return;
						}
					}
				} else if (sub === "display") {
					if (!isDisplayMode(arg)) {
						reportDiagnostic(
							ctx,
							`Usage: /actor-critic display <${DISPLAY_MODES.join("|")}>`,
							"warning",
						);
						return;
					}
					runtimeOverrides = { ...runtimeOverrides, displayMode: arg };
				} else if (sub === "language-rules") {
					if (arg !== "on" && arg !== "off") {
						reportDiagnostic(ctx, "Usage: /actor-critic language-rules <on|off>", "warning");
						return;
					}
					runtimeOverrides = { ...runtimeOverrides, languageRules: arg === "on" };
				} else if (sub === "model") {
					if (arg === undefined) {
						reportDiagnostic(ctx, "Usage: /actor-critic model <provider/model|default>", "warning");
						return;
					}
					runtimeOverrides = {
						...runtimeOverrides,
						criticModel: arg === "default" || arg === "off" ? null : arg,
					};
				} else if (sub === "max") {
					const parsed = Number(arg);
					if (arg === undefined || !Number.isInteger(parsed) || parsed < 0) {
						reportDiagnostic(ctx, "Usage: /actor-critic max <non-negative integer>", "warning");
						return;
					}
					runtimeOverrides = { ...runtimeOverrides, maxCriticRounds: parsed };
				} else {
					reportDiagnostic(
						ctx,
						`Unknown subcommand "${sub}". Run /actor-critic status.`,
						"warning",
					);
					return;
				}

				refreshConfig(ctx, false);
				persistState();
				updateStatusUi(ctx);
				if (ctx.hasUI) {
					ctx.ui.notify("Actor-Critic configuration updated.", "info");
				}
			},
		});

		pi.registerCommand("critic", {
			description: "Queue a clarification exclusively for the Critic",
			handler: async (rawArgs, ctx) => {
				if (rawArgs.trim().length === 0) {
					reportDiagnostic(ctx, "Usage: /critic <clarification>", "warning");
					return;
				}
				if (critic.isRunning) {
					const formatted = formatClarificationMessage(config.prompts, rawArgs);
					await critic.steer(formatted);
				} else {
					pendingClarifications.push({ text: rawArgs });
				}
				updateStatusUi(ctx);
				if (ctx.hasUI) {
					ctx.ui.notify("Clarification queued for Critic.", "info");
				}
			},
		});

		pi.on("session_start", async (_event, ctx) => {
			hydrateFromSession(ctx, true);
		});

		pi.on("session_shutdown", async () => {
			sessionHydrated = false;
			lastOutcome = undefined;
			lastError = undefined;
			resetLoopTransientState();
			expectingExtensionFollowUpCount = 0;
			critic.dispose();
		});

		pi.on("input", async (event, ctx) => {
			if (!sessionHydrated) {
				hydrateFromSession(ctx, false);
			} else {
				refreshConfig(ctx, false);
			}
			if (!config.enabled) {
				return { action: "continue" };
			}

			if (event.source === "extension" && expectingExtensionFollowUpCount > 0) {
				expectingExtensionFollowUpCount -= 1;
				return { action: "continue" };
			}

			if (
				event.text.trim().length === 0 &&
				(event.images === undefined || event.images.length === 0)
			) {
				return { action: "continue" };
			}

			// Mid-task user clarifications: route exclusively to Critic when configured
			if (loopActive && event.source !== "extension") {
				if (config.midTaskInputRecipient === "critic") {
					// Only steer once the prompt is actually in flight. A clarification
					// that arrives while the Critic is still initializing (or has not
					// dispatched its prompt yet) must be queued so the review loop can
					// fold it into the request; steering then would merely queue it
					// alongside the prompt and it could be silently lost.
					if (critic.canSteer) {
						const formatted = formatClarificationMessage(config.prompts, event.text);
						await critic.steer(formatted, event.images);
					} else {
						pendingClarifications.push({
							text: event.text,
							images: event.images,
						});
					}
					updateStatusUi(ctx);
					if (ctx.hasUI) {
						ctx.ui.notify("Clarification routed to Critic.", "info");
					}
					return { action: "handled" };
				}
				return { action: "continue" };
			}

			// Starting a new Actor-Critic task cycle from idle
			loopActive = true;
			iterationCount = 0;
			const operationGenerationAtStart = operationGeneration;

			if (config.criticFormulatesTask) {
				const includeInstruction = !critic.hasStartedDialog;
				const formulatePayload = buildCriticFormulatePrompt(
					config.prompts,
					event.text,
					event.images,
					includeInstruction,
					{
						criticLanguage: config.criticLanguage,
						actorLanguage: config.actorLanguage,
					},
				);

				updateStatusUi(ctx, "Critic formulating");
				if (ctx.hasUI) {
					ctx.ui.setWorkingMessage("Critic formulating task...");
				}

				let decision: Awaited<ReturnType<CriticRunner["runTurn"]>>;
				try {
					decision = await critic.runTurn(
						ctx,
						config,
						formulatePayload.text,
						formulatePayload.images,
						(usage) => pi.appendUsage(usage),
					);
				} catch (error) {
					decision = {
						kind: "aborted_or_error",
						reason: error instanceof Error ? error.message : String(error),
					};
				} finally {
					if (ctx.hasUI) {
						ctx.ui.setWorkingMessage();
					}
				}

				// The plugin may have been disabled (or the session reset) while the
				// Critic was initializing or thinking. Such a result is stale: do
				// not report it, deliver messages, or schedule Actor.
				if (!isOperationCurrent(operationGenerationAtStart)) {
					resetLoopTransientState();
					updateStatusUi(ctx);
					return { action: "handled" };
				}

				// Clarifications accepted while the formulation turn was in flight were
				// not part of the prompt it answered. Drain them into additional Critic
				// turns BEFORE honoring finish_task/submit_followup, so accepted input
				// is never dropped behind a completion message or handed to the Actor
				// unseen. The initial query/setup was delivered by the formulation
				// prompt itself and is never replayed on these drain turns.
				for (
					let pass = 0;
					pass <= MAX_DEFERRED_REVIEW_PASSES &&
					pendingClarifications.length > 0 &&
					decision.kind !== "aborted_or_error" &&
					decision.kind !== "inconclusive";
					pass += 1
				) {
					const drainClarifications = pendingClarifications;
					pendingClarifications = [];
					const drainPayload = buildCriticReviewPrompt({
						prompts: config.prompts,
						squashedOutput: "",
						initialTask: undefined,
						initialImages: undefined,
						includeCriticTask: false,
						clarifications: drainClarifications,
						criticLanguage: config.criticLanguage,
						actorLanguage: config.actorLanguage,
					});

					updateStatusUi(ctx, "Critic reviewing");
					if (ctx.hasUI) {
						ctx.ui.setWorkingMessage("Critic reviewing...");
					}
					try {
						decision = await critic.runTurn(
							ctx,
							config,
							drainPayload.text,
							drainPayload.images,
							(usage) => pi.appendUsage(usage),
						);
					} catch (error) {
						decision = {
							kind: "aborted_or_error",
							reason: error instanceof Error ? error.message : String(error),
						};
					} finally {
						if (ctx.hasUI) {
							ctx.ui.setWorkingMessage();
						}
					}

					// Stale result (disabled or reset while the Critic ran): drop silently.
					if (!isOperationCurrent(operationGenerationAtStart)) {
						resetLoopTransientState();
						updateStatusUi(ctx);
						return { action: "handled" };
					}
				}

				if (decision.kind === "aborted_or_error" || decision.kind === "inconclusive") {
					recordOutcome(
						decision.kind === "inconclusive" ? "inconclusive" : "error",
						decision.reason,
					);
					resetLoopTransientState();
					updateStatusUi(ctx);
					reportDiagnostic(ctx, decision.reason, "error");
					return { action: "handled" };
				}

				// The deferred-pass bound was reached with input still undelivered:
				// stop explicitly as inconclusive — never claim completion, never
				// silently drop the accepted clarification.
				if (pendingClarifications.length > 0) {
					const reason = `Clarifications remain undelivered after ${String(MAX_DEFERRED_REVIEW_PASSES)} deferred Critic passes.`;
					recordOutcome("inconclusive", reason);
					resetLoopTransientState();
					updateStatusUi(ctx);
					reportDiagnostic(ctx, reason, "error");
					return { action: "handled" };
				}

				if (decision.kind === "finished") {
					recordOutcome("finished");
					resetLoopTransientState();
					updateStatusUi(ctx);
					deliverCompletionMessage(ctx, decision.summary);
					return { action: "handled" };
				}

				const isActorFirstDialog = firstDialogPending;
				firstDialogPending = false;
				persistState();
				deliverReviewNote(ctx, decision.review);

				const actorPromptText = isActorFirstDialog
					? formatActorInitialPrompt(config.prompts, decision.followUp, config.actorLanguage)
					: decision.followUp;

				updateStatusUi(ctx);
				return {
					action: "transform",
					text: actorPromptText,
					...(event.images !== undefined ? { images: [...event.images] } : {}),
				};
			}

			// Without Critic task formulation:
			// Pass task description ONLY in the first dialog; subsequent idle prompts go as a one-time user update.
			const isActorFirstDialog = firstDialogPending;
			firstDialogPending = false;

			if (!critic.hasStartedDialog) {
				transientInitialTask = {
					text: event.text,
					images: event.images,
				};
			} else {
				pendingClarifications.push({
					text: event.text,
					images: event.images,
				});
			}

			updateStatusUi(ctx);
			if (isActorFirstDialog) {
				const transformed = formatActorInitialPrompt(
					config.prompts,
					event.text,
					config.actorLanguage,
				);
				if (transformed !== event.text) {
					return {
						action: "transform",
						text: transformed,
						...(event.images !== undefined ? { images: [...event.images] } : {}),
					};
				}
			}

			return { action: "continue" };
		});

		pi.on("before_agent_start", async (_event, ctx) => {
			if (!config.enabled || !loopActive) {
				return undefined;
			}
			iterationStartLeafId = ctx.sessionManager.getLeafId();
			updateStatusUi(ctx);
			return undefined;
		});

		pi.on("agent_before_settle", async (event, ctx) => {
			if (!config.enabled || !loopActive) {
				return undefined;
			}

			if (event.outcome !== "completed") {
				resetLoopTransientState();
				updateStatusUi(ctx);
				return undefined;
			}

			// Optional pre-review checkpoint (opt-in): pause right before the
			// Critic reviews this Actor iteration and let the user add one
			// clarification. The question and the answer never reach the
			// Actor; a non-blank answer is routed exclusively to the Critic
			// with the queued clarifications consumed below. The dialog gets
			// an operation-scoped AbortSignal: a disable/reset/shutdown while
			// it is open releases the dialog and the captured generation then
			// cancels the review, while merely dismissing the dialog leaves
			// the generation current and the review continues.
			let checkpointAnswer: string | undefined;
			if (config.askBeforeCriticReview) {
				const checkpointGeneration = operationGeneration;
				const dialog = new AbortController();
				pendingCheckpointDialog = dialog;
				checkpointAnswer = await promptReviewCheckpoint(
					ctx,
					config.prompts.reviewCheckpointQuestion,
					dialog.signal,
				);
				if (pendingCheckpointDialog === dialog) {
					pendingCheckpointDialog = undefined;
				}
				if (!isOperationCurrent(checkpointGeneration)) {
					resetLoopTransientState();
					updateStatusUi(ctx);
					return undefined;
				}
			}

			const squashedOutput = squashIterationEntries(
				event.context.contextEntries,
				iterationStartLeafId,
				config.prompts.emptyOutputPlaceholder,
			);

			// Consume transient first-dialog task & mid-task clarifications immediately — never retain task text.
			const consumedTask = transientInitialTask;
			transientInitialTask = undefined;

			const consumedClarifications = pendingClarifications;
			pendingClarifications = [];
			if (checkpointAnswer !== undefined) {
				consumedClarifications.push({ text: checkpointAnswer });
			}

			const reviewOperationGeneration = operationGeneration;

			// Clarifications accepted while a Critic turn is in flight were not part
			// of the prompt it answered. Loop until one review turn runs with an empty
			// deferral set, so every accepted clarification reaches the Critic before
			// its decision is treated as final. The bound only guards against a
			// pathological input flood; it is not a normal code path.
			//
			// Initial task/setup is consumed exactly once — by the first actual
			// Critic turn of this settle — and every later pass receives only input
			// that has not been delivered yet: never the original query/setup
			// again, and never a clarification an earlier pass already carried.
			let undeliveredTask = consumedTask;
			let undeliveredClarifications: CriticClarification[] = [...consumedClarifications];
			let decision: Awaited<ReturnType<CriticRunner["runTurn"]>> | undefined;
			for (let attempt = 0; attempt <= MAX_DEFERRED_REVIEW_PASSES; attempt += 1) {
				// Recomputed per actual turn: only while the Critic dialog has not
				// started may this turn carry the initial task and setup.
				const includeInitialTask = !critic.hasStartedDialog;
				const initialTask = includeInitialTask ? undeliveredTask : undefined;
				const mergedClarifications: CriticClarification[] = [];
				if (undeliveredTask !== undefined && !includeInitialTask) {
					mergedClarifications.push({
						text: undeliveredTask.text,
						images: undeliveredTask.images,
					});
				}
				undeliveredTask = undefined;
				mergedClarifications.push(...undeliveredClarifications);

				const reviewPayload = buildCriticReviewPrompt({
					prompts: config.prompts,
					squashedOutput,
					initialTask: initialTask?.text,
					initialImages: initialTask?.images,
					includeCriticTask: includeInitialTask,
					clarifications: mergedClarifications,
					criticLanguage: config.criticLanguage,
					actorLanguage: config.actorLanguage,
				});

				updateStatusUi(ctx, "Critic reviewing");
				if (ctx.hasUI) {
					ctx.ui.setWorkingMessage("Critic reviewing...");
				}

				try {
					decision = await critic.runTurn(
						ctx,
						config,
						reviewPayload.text,
						reviewPayload.images,
						(usage) => pi.appendUsage(usage),
					);
				} catch (error) {
					decision = {
						kind: "aborted_or_error",
						reason: error instanceof Error ? error.message : String(error),
					};
				} finally {
					if (ctx.hasUI) {
						ctx.ui.setWorkingMessage();
					}
				}

				// Stale result (disabled or reset while the Critic ran): drop silently.
				if (!isOperationCurrent(reviewOperationGeneration)) {
					resetLoopTransientState();
					updateStatusUi(ctx);
					return undefined;
				}

				undeliveredClarifications = pendingClarifications;
				pendingClarifications = [];
				const canContinue =
					decision.kind === "finished" ||
					(decision.kind === "followup" && undeliveredClarifications.length > 0);
				if (undeliveredClarifications.length === 0 || !canContinue) {
					break;
				}
			}

			if (decision === undefined) {
				resetLoopTransientState();
				updateStatusUi(ctx);
				return undefined;
			}

			if (decision.kind === "aborted_or_error" || decision.kind === "inconclusive") {
				recordOutcome(decision.kind === "inconclusive" ? "inconclusive" : "error", decision.reason);
				resetLoopTransientState();
				updateStatusUi(ctx);
				reportDiagnostic(ctx, decision.reason, "error");
				return undefined;
			}

			// The deferred-pass bound was reached with input still undelivered:
			// stop explicitly as inconclusive — never claim completion, never
			// silently drop the accepted input.
			if (undeliveredClarifications.length > 0 || undeliveredTask !== undefined) {
				const reason = `Clarifications remain undelivered after ${String(MAX_DEFERRED_REVIEW_PASSES)} deferred Critic passes.`;
				recordOutcome("inconclusive", reason);
				resetLoopTransientState();
				updateStatusUi(ctx);
				reportDiagnostic(ctx, reason, "error");
				return undefined;
			}

			if (decision.kind === "finished") {
				recordOutcome("finished");
				resetLoopTransientState();
				updateStatusUi(ctx);
				deliverCompletionMessage(ctx, decision.summary);
				return undefined;
			}

			if (config.maxCriticRounds > 0 && iterationCount >= config.maxCriticRounds) {
				recordOutcome("max_iterations");
				resetLoopTransientState();
				updateStatusUi(ctx);
				reportDiagnostic(
					ctx,
					`Actor-Critic reached maxCriticRounds (${String(config.maxCriticRounds)}).`,
					"warning",
				);
				return undefined;
			}

			persistState();

			iterationCount += 1;
			pendingFollowUpToActor = {
				text: decision.followUp,
				...(decision.review !== undefined ? { review: decision.review } : {}),
				format: config.followupFormat,
				iteration: iterationCount,
			};
			updateStatusUi(ctx);
			return undefined;
		});

		pi.on("agent_settled", async (event, ctx) => {
			const next = pendingFollowUpToActor;
			pendingFollowUpToActor = undefined;

			if (event.aborted || next === undefined || !config.enabled) {
				if (event.aborted) {
					resetLoopTransientState();
					updateStatusUi(ctx);
				}
				return;
			}

			deliverReviewNote(ctx, next.review, next.iteration);

			if (next.format === "user") {
				expectingExtensionFollowUpCount += 1;
				pi.sendUserMessage(next.text);
			} else {
				pi.sendMessage<CritiqueMessageDetails>(
					{
						customType: CRITIQUE_MESSAGE_TYPE,
						content: formatCritiqueMessage(config.prompts, next.text),
						display: config.displayMode === "both",
						details: { iteration: next.iteration },
					},
					{ triggerTurn: true },
				);
			}
		});
	};
}

const actorCriticExtension: ExtensionFactory = createActorCriticExtension();

export default actorCriticExtension;
