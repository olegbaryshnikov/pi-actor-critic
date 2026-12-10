import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import type { ActorCriticPromptsConfig } from "./config.ts";
import {
	type SupportedLocale,
	buildActorLanguageInstruction,
	buildCriticLanguageInstruction,
	getLocaleMessages,
} from "./i18n.ts";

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

/**
 * Attach Actor's initial language preference once alongside its first task prompt,
 * preserving the original user/task text (including leading/trailing whitespace) verbatim.
 */
export function applyActorInitialLanguage(
	text: string,
	actorLanguage: SupportedLocale | undefined,
): string {
	const instruction = buildActorLanguageInstruction(actorLanguage);
	if (instruction === undefined) {
		return text;
	}
	return hasNonWhitespace(text) ? `${text}\n\n${instruction}` : instruction;
}

export function buildCriticReviewPrompt(input: BuildCriticReviewPromptInput): CriticPromptPayload {
	const sections: string[] = [];
	const images: ImageContent[] = [];

	if (input.initialTask !== undefined && hasNonWhitespace(input.initialTask)) {
		sections.push(`${input.prompts.taskHeader}\n${input.initialTask}`);
	}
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

	if (clarificationTexts.length > 0) {
		sections.push(`${input.prompts.clarificationHeader}\n${clarificationTexts.join("\n\n")}`);
	}

	sections.push(`${input.prompts.outputHeader}\n${input.squashedOutput}`);

	if (input.includeCriticTask) {
		const langInstruction = buildCriticLanguageInstruction(
			input.criticLanguage,
			input.actorLanguage,
		);
		const instructionBlock =
			langInstruction !== undefined
				? `${input.prompts.criticTask}\n${langInstruction}`
				: input.prompts.criticTask;
		sections.push(instructionBlock);
	}

	return {
		text: sections.join("\n\n"),
		images,
	};
}

export function buildCriticFormulatePrompt(
	prompts: ActorCriticPromptsConfig,
	userQuery: string,
	images: readonly ImageContent[] | undefined,
	includeFormulateInstruction: boolean,
	options?: BuildCriticFormulatePromptOptions | undefined,
): CriticPromptPayload {
	let instruction: string;
	if (includeFormulateInstruction) {
		const langInstruction = buildCriticLanguageInstruction(
			options?.criticLanguage,
			options?.actorLanguage,
		);
		instruction =
			langInstruction !== undefined
				? `${prompts.formulateTask}\n${langInstruction}`
				: prompts.formulateTask;
	} else {
		instruction = getLocaleMessages(options?.criticLanguage).formulateFollowup;
	}

	const querySection = hasNonWhitespace(userQuery)
		? `${prompts.userQueryHeader}\n${userQuery}`
		: prompts.userQueryHeader;

	return {
		text: `${querySection}\n\n${instruction}`,
		images: images !== undefined ? [...images] : [],
	};
}

export function formatCritiqueMessage(prompts: ActorCriticPromptsConfig, followUp: string): string {
	return `${prompts.critiqueHeader}\n${followUp}`;
}
