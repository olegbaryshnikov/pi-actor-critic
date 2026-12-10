import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { type ActorCriticPromptsConfig, FINISH_TASK_TOOL_NAME } from "./config.ts";

export const EMPTY_OUTPUT_PLACEHOLDER = "(no assistant text output)";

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
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant" && Array.isArray(message.content);
}

export function extractAssistantText(message: AssistantMessage): string {
	const textParts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") {
			const trimmed = block.text.trim();
			if (trimmed.length > 0) {
				textParts.push(trimmed);
			}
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
 * Squash an Actor iteration's projected messages into a single text block.
 * Preserves exact assistant text messages in order, and includes an in-session
 * compaction summary if earlier messages of the same iteration were compacted.
 */
export function squashIterationEntries(
	entries: readonly ProjectedSessionEntry[],
	iterationStartLeafId: string | null,
): string {
	const slice = selectIterationEntries(entries, iterationStartLeafId);
	const blocks: string[] = [];

	for (const entry of slice) {
		for (const message of entry.messages) {
			if (message.role === "compactionSummary") {
				const summary = message.summary.trim();
				if (summary.length > 0) {
					blocks.push(summary);
				}
			} else if (isAssistantMessage(message)) {
				const text = extractAssistantText(message);
				if (text.length > 0) {
					blocks.push(text);
				}
			}
		}
	}

	return blocks.length > 0 ? blocks.join("\n\n") : EMPTY_OUTPUT_PLACEHOLDER;
}

export function squashAssistantMessages(messages: readonly AgentMessage[]): string {
	const blocks: string[] = [];
	for (const message of messages) {
		if (message.role === "compactionSummary") {
			const summary = message.summary.trim();
			if (summary.length > 0) {
				blocks.push(summary);
			}
		} else if (isAssistantMessage(message)) {
			const text = extractAssistantText(message);
			if (text.length > 0) {
				blocks.push(text);
			}
		}
	}
	return blocks.length > 0 ? blocks.join("\n\n") : EMPTY_OUTPUT_PLACEHOLDER;
}

export function buildCriticReviewPrompt(input: BuildCriticReviewPromptInput): CriticPromptPayload {
	const sections: string[] = [];
	const images: ImageContent[] = [];

	if (input.initialTask !== undefined && input.initialTask.trim().length > 0) {
		sections.push(`${input.prompts.taskHeader}\n${input.initialTask.trim()}`);
	}
	if (input.initialImages !== undefined) {
		images.push(...input.initialImages);
	}

	const clarificationTexts: string[] = [];
	for (const item of input.clarifications) {
		const trimmed = item.text.trim();
		if (trimmed.length > 0) {
			clarificationTexts.push(trimmed);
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
		sections.push(input.prompts.criticTask);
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
): CriticPromptPayload {
	const instruction = includeFormulateInstruction
		? prompts.formulateTask
		: `Formulate the task for the other coding agent from this query, or call ${FINISH_TASK_TOOL_NAME} if nothing needs to be done.`;

	return {
		text: `${prompts.userQueryHeader}\n${userQuery.trim()}\n\n${instruction}`,
		images: images !== undefined ? [...images] : [],
	};
}

export function formatCritiqueMessage(prompts: ActorCriticPromptsConfig, followUp: string): string {
	return `${prompts.critiqueHeader}\n${followUp.trim()}`;
}
