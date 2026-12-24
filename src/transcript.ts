import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { isBlank } from "./core/decision.ts";

type SessionMessage = ProjectedSessionEntry["messages"][number];

export function assistantText(message: AssistantMessage): string {
	return message.content
		.flatMap((block) => (block.type === "text" && !isBlank(block.text) ? [block.text] : []))
		.join("\n");
}

function outputText(message: SessionMessage): string {
	if (message.role === "assistant") {
		return assistantText(message);
	}
	return message.role === "compactionSummary" ? message.summary : "";
}

function startsTurn({ messages }: ProjectedSessionEntry): boolean {
	return messages.some(({ role }) => ["user", "custom", "bashExecution"].includes(role));
}

/** Everything the Actor wrote since `startLeaf`, verbatim and in order. */
export function actorOutput(
	entries: readonly ProjectedSessionEntry[],
	startLeaf: string | null,
	emptyText: string,
): string {
	const anchor = entries.findIndex((entry) => entry.sourceEntry.id === startLeaf);
	const start = anchor === -1 ? entries.findLastIndex(startsTurn) : anchor;
	const texts = entries
		.slice(start + 1)
		.flatMap((entry) => entry.messages.map(outputText))
		.filter((item) => !isBlank(item));
	return texts.length === 0 ? emptyText : texts.join("\n\n");
}
