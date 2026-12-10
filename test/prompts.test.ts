import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_PROMPTS,
	EMPTY_OUTPUT_PLACEHOLDER,
	LOCALE_DICTIONARIES,
	applyActorInitialLanguage,
	buildCriticFormulatePrompt,
	buildCriticReviewPrompt,
	formatCritiqueMessage,
	resolveLocalizedPrompts,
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

	it("returns explicit placeholder (default or localized) when assistant produced only tool calls with no text", () => {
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
		expect(
			squashIterationEntries(entries, null, LOCALE_DICTIONARIES.ru.emptyOutputPlaceholder),
		).toBe(LOCALE_DICTIONARIES.ru.emptyOutputPlaceholder);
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

	it("localizes prompts by recipient for mixed Actor/Critic languages while preserving user text, code, paths, and finish_task verbatim", () => {
		const localizedPrompts = resolveLocalizedPrompts("en", "ru");
		const verbatimTask =
			"Fix `parseUrl` in `src/net/url.ts` so `finish_task` in comments is untouched.";
		const verbatimSquashedOutput =
			"Updated `src/net/url.ts`:\n```ts\nexport function parseUrl(raw: string) { return new URL(raw); }\n```";

		// Actor initial prompt gets English instruction without altering original task
		const actorFirst = applyActorInitialLanguage(verbatimTask, "en");
		expect(actorFirst).toBe(`${verbatimTask}\n\nRespond in English.`);
		expect(applyActorInitialLanguage(verbatimTask, undefined)).toBe(verbatimTask);

		// Critic first review prompt is in Russian, keeps task & squashed code verbatim, and requests English follow-ups for Actor
		const criticFirst = buildCriticReviewPrompt({
			prompts: localizedPrompts,
			initialTask: verbatimTask,
			squashedOutput: verbatimSquashedOutput,
			includeCriticTask: true,
			clarifications: [{ text: "Keep `URLSearchParams` untouched in `src/net/query.ts`." }],
			criticLanguage: "ru",
			actorLanguage: "en",
		});

		expect(criticFirst.text).toContain(`# Задача другого агента\n${verbatimTask}`);
		expect(criticFirst.text).toContain(
			"# Уточнение пользователя\nKeep `URLSearchParams` untouched in `src/net/query.ts`.",
		);
		expect(criticFirst.text).toContain(`# Его вывод\n${verbatimSquashedOutput}`);
		expect(criticFirst.text).toContain("finish_task");
		expect(criticFirst.text).toContain(
			"Используй русский язык как рабочий, но задачи и следующие сообщения для другого агента пиши на языке: English.",
		);

		// Critic second review prompt has ONLY Russian output heading + verbatim output (no task, no language reminder)
		const criticSecond = buildCriticReviewPrompt({
			prompts: localizedPrompts,
			squashedOutput: "Added unit tests in `test/url.test.ts`.",
			includeCriticTask: false,
			clarifications: [],
			criticLanguage: "ru",
			actorLanguage: "en",
		});
		expect(criticSecond.text).toBe("# Его вывод\nAdded unit tests in `test/url.test.ts`.");
		expect(criticSecond.text).not.toContain("English");
		expect(criticSecond.text).not.toContain("русский");

		// Critique message addressed to Actor uses Actor's English heading (# Agent critique), NOT Russian
		const actorCritique = formatCritiqueMessage(
			localizedPrompts,
			"Handle invalid URLs without throwing unhandled TypeError.",
		);
		expect(actorCritique).toBe(
			"# Agent critique\nHandle invalid URLs without throwing unhandled TypeError.",
		);

		// Critic task formulation prompt (first vs subsequent)
		const formulateFirst = buildCriticFormulatePrompt(
			localizedPrompts,
			"expose parseUrl from src/index.ts",
			undefined,
			true,
			{ criticLanguage: "ru", actorLanguage: "en" },
		);
		expect(formulateFirst.text).toContain(
			"# Запрос пользователя\nexpose parseUrl from src/index.ts",
		);
		expect(formulateFirst.text).toContain("finish_task");
		expect(formulateFirst.text).toContain("English");

		const formulateSubsequent = buildCriticFormulatePrompt(
			localizedPrompts,
			"also export formatUrl",
			undefined,
			false,
			{ criticLanguage: "ru", actorLanguage: "en" },
		);
		expect(formulateSubsequent.text).toBe(
			`# Запрос пользователя\nalso export formatUrl\n\n${LOCALE_DICTIONARIES.ru.formulateFollowup}`,
		);
		expect(formulateSubsequent.text).not.toContain("English");
	});
});
