import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { type ActorCriticPromptsConfig, DEFAULT_PROMPTS } from "./config.ts";
import {
	type SupportedLocale,
	buildActorLanguageInstruction,
	buildCriticLanguageInstruction,
	getExplicitPromptOverrides,
	getLocaleMessages,
	resolveLocalizedPrompts,
} from "./i18n.ts";
import { PROMPT_PLACEHOLDERS, renderPromptTemplate } from "./templates.ts";

export const EMPTY_OUTPUT_PLACEHOLDER: string = getLocaleMessages("en").emptyOutputPlaceholder;

export interface CriticClarification {
	readonly text: string;
	readonly images?: readonly ImageContent[] | undefined;
}

export interface CriticPromptPayload {
	readonly text: string;
	readonly images: ImageContent[];
}

export interface BuildCriticReviewPromptInput {
	readonly prompts: ActorCriticPromptsConfig;
	readonly squashedOutput: string;
	readonly initialTask?: string | undefined;
	readonly initialImages?: readonly ImageContent[] | undefined;
	readonly includeCriticTask: boolean;
	readonly clarifications: readonly CriticClarification[];
	readonly criticLanguage?: SupportedLocale | undefined;
	readonly actorLanguage?: SupportedLocale | undefined;
}

export interface BuildCriticFormulatePromptOptions {
	readonly criticLanguage?: SupportedLocale | undefined;
	readonly actorLanguage?: SupportedLocale | undefined;
}

const ACTOR_INITIAL_OPTIONALS: ReadonlySet<"task" | "languageInstruction"> = new Set([
	"languageInstruction",
]);

const CRITIC_INITIAL_OPTIONALS: ReadonlySet<
	| "task"
	| "clarifications"
	| "output"
	| "handoffInstruction"
	| "clarityInstruction"
	| "completionInstruction"
	| "languageInstruction"
> = new Set([
	"clarifications",
	"handoffInstruction",
	"clarityInstruction",
	"completionInstruction",
	"languageInstruction",
]);

const CRITIC_REVIEW_OPTIONALS: ReadonlySet<"clarifications" | "output"> = new Set([
	"clarifications",
]);

const FORMULATE_INITIAL_OPTIONALS: ReadonlySet<
	| "task"
	| "query"
	| "handoffInstruction"
	| "clarityInstruction"
	| "completionInstruction"
	| "languageInstruction"
> = new Set([
	"handoffInstruction",
	"clarityInstruction",
	"completionInstruction",
	"languageInstruction",
]);

const FORMULATE_INITIAL_EMPTY_QUERY_OPTIONALS: ReadonlySet<
	| "task"
	| "query"
	| "handoffInstruction"
	| "clarityInstruction"
	| "completionInstruction"
	| "languageInstruction"
> = new Set([
	"task",
	"query",
	"handoffInstruction",
	"clarityInstruction",
	"completionInstruction",
	"languageInstruction",
]);

const FORMULATE_FOLLOWUP_EMPTY_QUERY_OPTIONALS: ReadonlySet<"task" | "query"> = new Set([
	"task",
	"query",
]);

function hasNonWhitespace(value: string): boolean {
	return value.trim().length > 0;
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant" && Array.isArray(message.content);
}

/**
 * Extract assistant text blocks verbatim without trimming leading/trailing whitespace.
 * Uses trimming solely to skip empty/whitespace-only content blocks.
 */
export function extractAssistantText(message: AssistantMessage): string {
	const textParts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && hasNonWhitespace(block.text)) {
			textParts.push(block.text);
		}
	}
	return textParts.join("\n");
}

function isTriggerMessage(message: AgentMessage): boolean {
	return message.role === "user" || message.role === "custom" || message.role === "bashExecution";
}

function hasTriggerMessage(entry: ProjectedSessionEntry): boolean {
	return entry.messages.some(isTriggerMessage);
}

function selectIterationEntries(
	entries: readonly ProjectedSessionEntry[],
	iterationStartLeafId: string | null,
): readonly ProjectedSessionEntry[] {
	if (entries.length === 0) {
		return entries;
	}

	if (iterationStartLeafId !== null) {
		const anchorIndex = entries.findIndex((entry) => entry.sourceEntry.id === iterationStartLeafId);
		if (anchorIndex !== -1) {
			return entries.slice(anchorIndex + 1);
		}
	}

	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry !== undefined && hasTriggerMessage(entry)) {
			return entries.slice(i + 1);
		}
	}

	return entries;
}

/**
 * Squash an Actor iteration's projected messages into a single text block verbatim.
 * Preserves exact assistant text messages (including leading/trailing whitespace) in order,
 * and includes an in-session compaction summary if earlier messages of the same iteration were compacted.
 */
export function squashIterationEntries(
	entries: readonly ProjectedSessionEntry[],
	iterationStartLeafId: string | null,
	emptyPlaceholder: string = EMPTY_OUTPUT_PLACEHOLDER,
): string {
	const slice = selectIterationEntries(entries, iterationStartLeafId);
	const blocks: string[] = [];

	for (const entry of slice) {
		for (const message of entry.messages) {
			if (message.role === "compactionSummary") {
				if (hasNonWhitespace(message.summary)) {
					blocks.push(message.summary);
				}
			} else if (isAssistantMessage(message)) {
				const text = extractAssistantText(message);
				if (hasNonWhitespace(text)) {
					blocks.push(text);
				}
			}
		}
	}

	return blocks.length > 0 ? blocks.join("\n\n") : emptyPlaceholder;
}

export function squashAssistantMessages(
	messages: readonly AgentMessage[],
	emptyPlaceholder: string = EMPTY_OUTPUT_PLACEHOLDER,
): string {
	const blocks: string[] = [];
	for (const message of messages) {
		if (message.role === "compactionSummary") {
			if (hasNonWhitespace(message.summary)) {
				blocks.push(message.summary);
			}
		} else if (isAssistantMessage(message)) {
			const text = extractAssistantText(message);
			if (hasNonWhitespace(text)) {
				blocks.push(text);
			}
		}
	}
	return blocks.length > 0 ? blocks.join("\n\n") : emptyPlaceholder;
}

function resolveEffectivePromptsForCall(
	prompts: ActorCriticPromptsConfig,
	actorLanguage: SupportedLocale | undefined,
	criticLanguage: SupportedLocale | undefined,
): ActorCriticPromptsConfig {
	if (
		prompts === DEFAULT_PROMPTS &&
		(actorLanguage !== undefined || criticLanguage !== undefined)
	) {
		return resolveLocalizedPrompts(actorLanguage, criticLanguage);
	}
	return prompts;
}

function resolveCriticLanguageForCall(
	prompts: ActorCriticPromptsConfig,
	criticLanguage: SupportedLocale | undefined,
	actorLanguage: SupportedLocale | undefined,
): string {
	if (prompts.criticLanguageInstruction !== undefined) {
		return prompts.criticLanguageInstruction;
	}
	return (
		buildCriticLanguageInstruction(criticLanguage, actorLanguage, {
			respondInLanguage: prompts.criticRespondInLanguage,
			actorFacingLanguageTemplate: prompts.criticActorFacingLanguage,
			mixedLanguageTemplate: prompts.criticMixedLanguage,
		}) ?? ""
	);
}

/**
 * Render Actor's initial input prompt using `prompts.actorInitial` and `prompts.actorLanguageInstruction`,
 * preserving the original user/task text (including leading/trailing whitespace) verbatim.
 */
export function formatActorInitialPrompt(
	prompts: ActorCriticPromptsConfig,
	text: string,
	actorLanguage?: SupportedLocale | undefined,
): string {
	const effectivePrompts = resolveEffectivePromptsForCall(prompts, actorLanguage, undefined);
	const languageInstruction =
		effectivePrompts.actorLanguageInstruction ?? buildActorLanguageInstruction(actorLanguage) ?? "";

	if (!hasNonWhitespace(text)) {
		const explicit = getExplicitPromptOverrides(effectivePrompts);
		if (explicit.actorInitial === undefined) {
			return languageInstruction !== "" ? languageInstruction : text;
		}
	}

	return renderPromptTemplate(
		effectivePrompts.actorInitial,
		PROMPT_PLACEHOLDERS.actorInitial,
		{
			task: text,
			languageInstruction,
		},
		"prompts.actorInitial",
		ACTOR_INITIAL_OPTIONALS,
	);
}

export function applyActorInitialLanguage(
	text: string,
	actorLanguage: SupportedLocale | undefined,
	prompts: ActorCriticPromptsConfig = DEFAULT_PROMPTS,
): string {
	return formatActorInitialPrompt(prompts, text, actorLanguage);
}

export function formatClarificationMessage(
	prompts: ActorCriticPromptsConfig,
	clarificationsText: string,
): string {
	return renderPromptTemplate(
		prompts.clarification,
		PROMPT_PLACEHOLDERS.clarification,
		{ clarifications: clarificationsText },
		"prompts.clarification",
	);
}

export function buildCriticReviewPrompt(input: BuildCriticReviewPromptInput): CriticPromptPayload {
	const effectivePrompts = resolveEffectivePromptsForCall(
		input.prompts,
		input.actorLanguage,
		input.criticLanguage,
	);
	const images: ImageContent[] = [];

	if (input.initialImages !== undefined) {
		images.push(...input.initialImages);
	}

	const clarificationTexts: string[] = [];
	for (const item of input.clarifications) {
		if (hasNonWhitespace(item.text)) {
			clarificationTexts.push(item.text);
		}
		if (item.images !== undefined) {
			images.push(...item.images);
		}
	}

	const formattedClarifications =
		clarificationTexts.length > 0
			? formatClarificationMessage(effectivePrompts, clarificationTexts.join("\n\n"))
			: "";

	if (input.includeCriticTask) {
		const languageInstruction = resolveCriticLanguageForCall(
			effectivePrompts,
			input.criticLanguage,
			input.actorLanguage,
		);
		const hasTask = input.initialTask !== undefined && hasNonWhitespace(input.initialTask);
		const explicit = getExplicitPromptOverrides(effectivePrompts);

		const initialTemplate =
			!hasTask && explicit.criticInitialReview === undefined
				? `{{clarifications}}\n\n${effectivePrompts.outputHeader}\n{{output}}\n\n${effectivePrompts.criticTask}\n{{languageInstruction}}`
				: effectivePrompts.criticInitialReview;

		const text = renderPromptTemplate(
			initialTemplate,
			PROMPT_PLACEHOLDERS.criticInitialReview,
			{
				task: hasTask ? (input.initialTask ?? "") : "",
				clarifications: formattedClarifications,
				output: input.squashedOutput,
				handoffInstruction: effectivePrompts.handoffInstruction,
				clarityInstruction: effectivePrompts.clarityInstruction,
				completionInstruction: effectivePrompts.completionInstruction,
				languageInstruction,
			},
			"prompts.criticInitialReview",
			CRITIC_INITIAL_OPTIONALS,
		);

		return { text, images };
	}

	const text = renderPromptTemplate(
		effectivePrompts.criticReview,
		PROMPT_PLACEHOLDERS.criticReview,
		{
			clarifications: formattedClarifications,
			output: input.squashedOutput,
		},
		"prompts.criticReview",
		CRITIC_REVIEW_OPTIONALS,
	);

	return { text, images };
}

export function buildCriticFormulatePrompt(
	prompts: ActorCriticPromptsConfig,
	userQuery: string,
	images: readonly ImageContent[] | undefined,
	includeFormulateInstruction: boolean,
	options?: BuildCriticFormulatePromptOptions | undefined,
): CriticPromptPayload {
	const effectivePrompts = resolveEffectivePromptsForCall(
		prompts,
		options?.actorLanguage,
		options?.criticLanguage,
	);
	const hasQuery = hasNonWhitespace(userQuery);
	const queryValue = hasQuery ? userQuery : "";

	let text: string;
	if (includeFormulateInstruction) {
		const languageInstruction = resolveCriticLanguageForCall(
			effectivePrompts,
			options?.criticLanguage,
			options?.actorLanguage,
		);
		text = renderPromptTemplate(
			effectivePrompts.formulateInitial,
			PROMPT_PLACEHOLDERS.formulateInitial,
			{
				task: queryValue,
				query: queryValue,
				handoffInstruction: effectivePrompts.handoffInstruction,
				clarityInstruction: effectivePrompts.clarityInstruction,
				completionInstruction: effectivePrompts.completionInstruction,
				languageInstruction,
			},
			"prompts.formulateInitial",
			hasQuery ? FORMULATE_INITIAL_OPTIONALS : FORMULATE_INITIAL_EMPTY_QUERY_OPTIONALS,
		);
	} else {
		text = renderPromptTemplate(
			effectivePrompts.formulateFollowup,
			PROMPT_PLACEHOLDERS.formulateFollowup,
			{
				task: queryValue,
				query: queryValue,
			},
			"prompts.formulateFollowup",
			hasQuery ? undefined : FORMULATE_FOLLOWUP_EMPTY_QUERY_OPTIONALS,
		);
	}

	return {
		text,
		images: images !== undefined ? [...images] : [],
	};
}

export function formatCritiqueMessage(prompts: ActorCriticPromptsConfig, followUp: string): string {
	return renderPromptTemplate(
		prompts.critique,
		PROMPT_PLACEHOLDERS.critique,
		{ followup: followUp },
		"prompts.critique",
	);
}

/**
 * Resolve the user-facing completion message from `finish_task.summary`,
 * falling back to the localized `prompts.taskFinishedNote` when `summary` is absent or blank.
 */
export function resolveCompletionMessage(
	prompts: ActorCriticPromptsConfig,
	summary: string | undefined,
): string {
	if (summary !== undefined && hasNonWhitespace(summary)) {
		return summary;
	}
	return prompts.taskFinishedNote;
}
