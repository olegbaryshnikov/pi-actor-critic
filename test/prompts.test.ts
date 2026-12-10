import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_PROMPTS,
	EMPTY_OUTPUT_PLACEHOLDER,
	buildCriticFormulatePrompt,
	buildCriticReviewPrompt,
	formatCritiqueMessage,
	squashIterationEntries,
} from "../src/index.ts";

function makeEntry(id: string, messages: ProjectedSessionEntry["messages"]): ProjectedSessionEntry {
	const sourceEntry: SessionEntry = {
		type: "custom",
		customType: "test",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
	};
	return {
		sourceEntry,
		messages: [...messages],
	};
}

describe("prompts and message squashing", () => {
	it("squashes multiple assistant messages of an iteration into one block while omitting thinking and tool calls", () => {
		const entries: ProjectedSessionEntry[] = [
			makeEntry("prev-assistant", [fauxAssistantMessage("Previous iteration output")]),
			makeEntry("iter-user", [
				{
					role: "user",
					content: [{ type: "text", text: "Implement feature X" }],
					timestamp: Date.now(),
				},
			]),
			makeEntry("iter-a1", [
				fauxAssistantMessage([
					fauxThinking("Internal reasoning that should not be squashed"),
					fauxText("Inspected repository layout."),
					fauxToolCall("read", { path: "package.json" }),
				]),
			]),
			makeEntry("iter-tool-res", [
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: '{"name":"demo"}' }],
					isError: false,
					timestamp: Date.now(),
				},
			]),
			makeEntry("iter-a2", [
				fauxAssistantMessage([fauxText("Implemented feature X and verified tests pass.")]),
			]),
		];

		const squashed = squashIterationEntries(entries, "prev-assistant");
		expect(squashed).toBe(
			"Inspected repository layout.\n\nImplemented feature X and verified tests pass.",
		);
		expect(squashed).not.toContain("Internal reasoning");
		expect(squashed).not.toContain("Previous iteration output");
	});

	it("preserves in-session compaction summary when an Actor iteration was compacted mid-run", () => {
		const entries: ProjectedSessionEntry[] = [
			makeEntry("compaction-1", [
				{
					role: "compactionSummary",
					summary: "Summary of earlier steps in this iteration: created schema and migrations.",
					tokensBefore: 50_000,
					timestamp: Date.now(),
				},
			]),
			makeEntry("kept-assistant", [
				fauxAssistantMessage("Finished wiring API routes and running integration suite."),
			]),
		];

		// Original iterationStartLeafId was omitted before compaction's firstKeptEntryId
		const squashed = squashIterationEntries(entries, "omitted-leaf-id");
		expect(squashed).toBe(
			"Summary of earlier steps in this iteration: created schema and migrations.\n\nFinished wiring API routes and running integration suite.",
		);
	});

	it("returns explicit placeholder when assistant produced only tool calls with no text", () => {
		const entries: ProjectedSessionEntry[] = [
			makeEntry("u1", [
				{
					role: "user",
					content: "Run ls",
					timestamp: Date.now(),
				},
			]),
			makeEntry("a1", [fauxAssistantMessage([fauxToolCall("ls", { path: "." })])]),
		];

		expect(squashIterationEntries(entries, null)).toBe(EMPTY_OUTPUT_PLACEHOLDER);
	});

	it("includes task and Critic role ONLY when requested for first dialog, and omits them on subsequent dialogs", () => {
		const firstPrompt = buildCriticReviewPrompt({
			prompts: DEFAULT_PROMPTS,
			initialTask: "Implement binary search in src/search.ts",
			squashedOutput: "Added binarySearch() in src/search.ts.",
			includeCriticTask: true,
			clarifications: [],
		});

		expect(firstPrompt.text).toBe(
			[
				"# Task other agent is doing\nImplement binary search in src/search.ts",
				"# Its output\nAdded binarySearch() in src/search.ts.",
				DEFAULT_PROMPTS.criticTask,
			].join("\n\n"),
		);

		const secondPrompt = buildCriticReviewPrompt({
			prompts: DEFAULT_PROMPTS,
			squashedOutput: "Fixed midpoint overflow and added edge-case tests.",
			includeCriticTask: false,
			clarifications: [],
		});

		expect(secondPrompt.text).toBe(
			"# Its output\nFixed midpoint overflow and added edge-case tests.",
		);
		expect(secondPrompt.text).not.toContain("Implement binary search");
		expect(secondPrompt.text).not.toContain(DEFAULT_PROMPTS.taskHeader);
		expect(secondPrompt.text).not.toContain(DEFAULT_PROMPTS.criticTask);
	});

	it("includes mid-task user clarifications alongside squashed output", () => {
		const prompt = buildCriticReviewPrompt({
			prompts: DEFAULT_PROMPTS,
			squashedOutput: "Implemented default comparator.",
			includeCriticTask: false,
			clarifications: [
				{ text: "Support custom comparator callback too." },
				{ text: "Return -1 when element is absent." },
			],
		});

		expect(prompt.text).toBe(
			[
				"# User clarification\nSupport custom comparator callback too.\n\nReturn -1 when element is absent.",
				"# Its output\nImplemented default comparator.",
			].join("\n\n"),
		);
	});

	it("formats Critic task formulation prompt and critique message minimally", () => {
		const formulate = buildCriticFormulatePrompt(
			DEFAULT_PROMPTS,
			"add retry logic to fetch client",
			undefined,
			true,
		);
		expect(formulate.text).toBe(
			`# User query\nadd retry logic to fetch client\n\n${DEFAULT_PROMPTS.formulateTask}`,
		);

		const critique = formatCritiqueMessage(DEFAULT_PROMPTS, "Handle HTTP 429 Retry-After header.");
		expect(critique).toBe("# Agent critique\nHandle HTTP 429 Retry-After header.");
	});
});
