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
	formatActorInitialPrompt,
	formatClarificationMessage,
	formatCritiqueMessage,
	resolveCompletionMessage,
	resolveLocalizedPrompts,
	squashIterationEntries,
	validatePromptTemplate,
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
		expect(firstPrompt.text).toContain(
			"When the task is finished, call finish_task with a short completion message in summary.",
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
		expect(secondPrompt.text).not.toContain(DEFAULT_PROMPTS.completionInstruction);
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
		expect(formulate.text).toContain(
			"Use submit_followup for the other agent's next instruction; put optional review notes in review.",
		);
		expect(formulate.text).toContain(
			"When the task is finished, call finish_task with a short completion message in summary.",
		);

		const formulateSubsequent = buildCriticFormulatePrompt(
			DEFAULT_PROMPTS,
			"also handle HTTP 503",
			undefined,
			false,
		);
		expect(formulateSubsequent.text).not.toContain(DEFAULT_PROMPTS.handoffInstruction);
		expect(formulateSubsequent.text).not.toContain(DEFAULT_PROMPTS.completionInstruction);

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
		expect(criticFirst.text).toContain("submit_followup");
		expect(criticFirst.text).toContain("finish_task");
		expect(criticFirst.text).toContain(
			"Используй русский язык как рабочий и для review, но prompt для другого агента пиши на языке: English.",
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
		expect(formulateSubsequent.text).not.toContain(LOCALE_DICTIONARIES.ru.handoffInstruction);
		expect(formulateSubsequent.text).not.toContain(LOCALE_DICTIONARIES.ru.clarityInstruction);
		expect(formulateSubsequent.text).not.toContain(LOCALE_DICTIONARIES.ru.completionInstruction);
		expect(formulateFirst.text).toContain(LOCALE_DICTIONARIES.ru.handoffInstruction);
		expect(formulateFirst.text).toContain(LOCALE_DICTIONARIES.ru.clarityInstruction);
		expect(formulateFirst.text).toContain(LOCALE_DICTIONARIES.ru.completionInstruction);
		expect(criticFirst.text).toContain(LOCALE_DICTIONARIES.ru.handoffInstruction);
		expect(criticFirst.text).toContain(LOCALE_DICTIONARIES.ru.clarityInstruction);
		expect(criticFirst.text).toContain(LOCALE_DICTIONARIES.ru.completionInstruction);
		expect(criticSecond.text).not.toContain(LOCALE_DICTIONARIES.ru.handoffInstruction);
		expect(criticSecond.text).not.toContain(LOCALE_DICTIONARIES.ru.clarityInstruction);
		expect(criticSecond.text).not.toContain(LOCALE_DICTIONARIES.ru.completionInstruction);
	});

	it("preserves leading/trailing whitespace and whitespace-sensitive code blocks verbatim while ignoring whitespace-only blocks", () => {
		const pythonAndMakefileOutput =
			"  def compute(x):\n      if x > 0:\n          return x * 2\n\n\tall:\n\t\t@echo 'tab-indented'  \n";
		const trailingNewlineSummary = "  Compacted step with leading/trailing spaces   \n";

		const entries: ProjectedSessionEntry[] = [
			makeEntry("compaction-ws", [
				{
					role: "compactionSummary",
					summary: trailingNewlineSummary,
					tokensBefore: 10_000,
					timestamp: Date.now(),
				},
			]),
			makeEntry("empty-ws", [fauxAssistantMessage("   \n\t  ")]),
			makeEntry("code-ws", [fauxAssistantMessage(pythonAndMakefileOutput)]),
		];

		const squashed = squashIterationEntries(entries, null);
		expect(squashed).toBe(`${trailingNewlineSummary}\n\n${pythonAndMakefileOutput}`);

		const paddedTask = "  Preserve Makefile tabs:\n\tbuild:\n\t\tcc main.c  \n";
		const paddedClarification = "   Keep 4-space Python indent:\n    pass   \n";

		// applyActorInitialLanguage must NOT strip leading or trailing whitespace from text
		expect(applyActorInitialLanguage(paddedTask, "en")).toBe(
			`${paddedTask}\n\nRespond in English.`,
		);
		expect(applyActorInitialLanguage("   \n\t ", "en")).toBe("Respond in English.");

		const review = buildCriticReviewPrompt({
			prompts: DEFAULT_PROMPTS,
			initialTask: paddedTask,
			squashedOutput: squashed,
			includeCriticTask: true,
			clarifications: [{ text: "   \n  " }, { text: paddedClarification }],
		});

		expect(review.text).toBe(
			[
				`${DEFAULT_PROMPTS.taskHeader}\n${paddedTask}`,
				`${DEFAULT_PROMPTS.clarificationHeader}\n${paddedClarification}`,
				`${DEFAULT_PROMPTS.outputHeader}\n${squashed}`,
				DEFAULT_PROMPTS.criticTask,
			].join("\n\n"),
		);

		const paddedQuery = "  \tindent-sensitive query  \n";
		const formulate = buildCriticFormulatePrompt(DEFAULT_PROMPTS, paddedQuery, undefined, true);
		expect(formulate.text).toBe(
			`${DEFAULT_PROMPTS.userQueryHeader}\n${paddedQuery}\n\n${DEFAULT_PROMPTS.formulateTask}`,
		);

		const paddedFollowUp = "  \tif err != nil {\n  \t\treturn err\n  \t}  \n";
		expect(formatCritiqueMessage(DEFAULT_PROMPTS, paddedFollowUp)).toBe(
			`${DEFAULT_PROMPTS.critiqueHeader}\n${paddedFollowUp}`,
		);
	});

	it("renders custom complete templates and configurable language/clarity instructions without re-injecting setup on later turns", () => {
		const prompts = resolveLocalizedPrompts("es", "ru", {
			actorInitial: "[Actor Setup]\n{{languageInstruction}}\n---\n{{task}}",
			actorLanguageInstruction: "Responde siempre en {{language}}.",
			clarityInstruction: "Пиши предельно конкретно.",
			criticLanguageInstruction:
				"Рабочий язык: {{criticLanguage}}; язык ответа агенту: {{language}}.",
			criticInitialReview:
				"<task>\n{{task}}\n</task>\n\n{{clarifications}}\n\n<output>\n{{output}}\n</output>\n\nReview and call finish_task. {{clarityInstruction}}\n{{languageInstruction}}",
			criticReview: "{{clarifications}}\n\n<next-output>\n{{output}}\n</next-output>",
			formulateInitial:
				"<query>\n{{query}}\n</query>\nFormulate or finish_task. {{clarityInstruction}}\n{{languageInstruction}}",
			formulateFollowup: "<followup-query>\n{{task}}\n</followup-query>\nFormulate next step.",
			clarification: "<clarification>\n{{clarifications}}\n</clarification>",
			critique: "<critique>\n{{followup}}\n</critique>",
		});

		expect(formatActorInitialPrompt(prompts, "Build parser", "es")).toBe(
			"[Actor Setup]\nResponde siempre en Español (Spanish).\n---\nBuild parser",
		);

		const review1 = buildCriticReviewPrompt({
			prompts,
			initialTask: "Build parser",
			squashedOutput: "Wrote parser v1.",
			includeCriticTask: true,
			clarifications: [],
			criticLanguage: "ru",
			actorLanguage: "es",
		});
		expect(review1.text).toBe(
			[
				"<task>\nBuild parser\n</task>",
				"<output>\nWrote parser v1.\n</output>",
				"Review and call finish_task. Пиши предельно конкретно.\nРабочий язык: Русский (Russian); язык ответа агенту: Español (Spanish).",
			].join("\n\n"),
		);

		const review2 = buildCriticReviewPrompt({
			prompts,
			squashedOutput: "Wrote parser v2.",
			includeCriticTask: false,
			clarifications: [{ text: "Keep zero-copy slices." }],
			criticLanguage: "ru",
			actorLanguage: "es",
		});
		expect(review2.text).toBe(
			"<clarification>\nKeep zero-copy slices.\n</clarification>\n\n<next-output>\nWrote parser v2.\n</next-output>",
		);
		expect(review2.text).not.toContain("Build parser");
		expect(review2.text).not.toContain("Пиши предельно конкретно.");
		expect(review2.text).not.toContain("Español");

		const form1 = buildCriticFormulatePrompt(prompts, "add lexer", undefined, true, {
			criticLanguage: "ru",
			actorLanguage: "es",
		});
		expect(form1.text).toBe(
			"<query>\nadd lexer\n</query>\nFormulate or finish_task. Пиши предельно конкретно.\nРабочий язык: Русский (Russian); язык ответа агенту: Español (Spanish).",
		);

		const form2 = buildCriticFormulatePrompt(prompts, "add AST", undefined, false, {
			criticLanguage: "ru",
			actorLanguage: "es",
		});
		expect(form2.text).toBe("<followup-query>\nadd AST\n</followup-query>\nFormulate next step.");

		expect(formatClarificationMessage(prompts, "Use UTF-8")).toBe(
			"<clarification>\nUse UTF-8\n</clarification>",
		);
		expect(formatCritiqueMessage(prompts, "Fix EOF token.")).toBe(
			"<critique>\nFix EOF token.\n</critique>",
		);
	});

	it("validates placeholder names strictly per template and rejects expressions, filters, unclosed braces, and disallowed variables", () => {
		// Disallowed variable for template (e.g. {{task}} is forbidden in subsequent criticReview)
		expect(() => validatePromptTemplate("criticReview", "# Task\n{{task}}\n{{output}}")).toThrow(
			/Invalid placeholder "\{\{task\}\}" in "prompts\.criticReview"/,
		);
		expect(() => validatePromptTemplate("critique", "{{output}}")).toThrow(
			/Invalid placeholder "\{\{output\}\}" in "prompts\.critique"/,
		);
		expect(() =>
			validatePromptTemplate("formulateFollowup", "{{query}} {{clarityInstruction}}"),
		).toThrow(/Invalid placeholder "\{\{clarityInstruction\}\}" in "prompts\.formulateFollowup"/);
		expect(() => validatePromptTemplate("clarityInstruction", "Clear {{task}}")).toThrow(
			/allowed: none/,
		);

		// Expressions, filters, whitespace inside braces, empty braces, and malformed braces
		expect(() => validatePromptTemplate("criticReview", "{{ 1 + 1 }}")).toThrow(
			/Invalid placeholder/,
		);
		expect(() => validatePromptTemplate("criticReview", "{{output | trim}}")).toThrow(
			/Invalid placeholder/,
		);
		expect(() => validatePromptTemplate("criticReview", "{{ output }}")).toThrow(
			/Invalid placeholder/,
		);
		expect(() => validatePromptTemplate("criticReview", "{{}}")).toThrow(/Invalid placeholder/);
		expect(() => validatePromptTemplate("criticReview", "Unclosed {{output")).toThrow(
			/Unclosed "\{\{"/,
		);
		expect(() => validatePromptTemplate("criticReview", "Stray output}}")).toThrow(
			/Unmatched "\}\}"/,
		);

		// Single braces (e.g. JSON or code snippets inside a template) remain valid literal text
		expect(
			validatePromptTemplate("critique", 'JSON example: {"ok": true}\n{{followup}}'),
		).toContain('{"ok": true}');
	});

	it("interpolates once without recursively interpreting template-like syntax, replacement patterns, expressions, or whitespace in values", () => {
		const prompts = resolveLocalizedPrompts("en", "en", {
			actorInitial: "TASK={{task}}\nLANG={{languageInstruction}}",
			criticInitialReview: "T={{task}}\nC={{clarifications}}\nO={{output}}",
			clarification: "NOTE={{clarifications}}",
			critique: "CRIT={{followup}}",
		});

		const adversarialTask =
			"  Render `{{output}}` and `{{languageInstruction}}` and `{{unknown}}` and `{% if x %}$& $$ $1{% endif %}` and `${process.env.HOME}` {{unclosed  \n";
		const adversarialClarification = "  Clarify `{{task}}` and `{{output}}` and `$'`  ";
		const adversarialOutput =
			"  ```ts\nconst tpl = '{{task}} {{clarifications}} {{ 2 * 3 }} $& $$';\n```  \n";
		const adversarialFollowup = "  Keep `{{followup}}` and `$&` literal!  \n";

		expect(formatActorInitialPrompt(prompts, adversarialTask, "en")).toBe(
			`TASK=${adversarialTask}\nLANG=Respond in English.`,
		);

		const review = buildCriticReviewPrompt({
			prompts,
			initialTask: adversarialTask,
			squashedOutput: adversarialOutput,
			includeCriticTask: true,
			clarifications: [{ text: adversarialClarification }],
			criticLanguage: "en",
			actorLanguage: "en",
		});

		expect(review.text).toBe(
			`T=${adversarialTask}\nC=NOTE=${adversarialClarification}\nO=${adversarialOutput}`,
		);
		expect(formatCritiqueMessage(prompts, adversarialFollowup)).toBe(`CRIT=${adversarialFollowup}`);
	});

	it("keeps handoffInstruction and completionInstruction configurable via templates and resolves missing/blank finish_task summaries to localized taskFinishedNote", () => {
		const customCompletionPrompts = resolveLocalizedPrompts("de", "ru", {
			handoffInstruction: "Передавай инструкцию через submit_followup, а заметки — в review.",
			completionInstruction: "Передай итоговую сводку в finish_task.summary.",
			criticInitialReview:
				"TASK: {{task}}\nOUT: {{output}}\n{{handoffInstruction}} | {{clarityInstruction}} | {{completionInstruction}}",
			formulateInitial: "QUERY: {{query}}\n{{handoffInstruction}}\n{{completionInstruction}}",
		});

		const initialReview = buildCriticReviewPrompt({
			prompts: customCompletionPrompts,
			initialTask: "Implement cache",
			squashedOutput: "Cache ready.",
			includeCriticTask: true,
			clarifications: [],
			criticLanguage: "ru",
			actorLanguage: "de",
		});
		expect(initialReview.text).toContain(
			"Передавай инструкцию через submit_followup, а заметки — в review.",
		);
		expect(initialReview.text).toContain("Передай итоговую сводку в finish_task.summary.");

		const initialFormulate = buildCriticFormulatePrompt(
			customCompletionPrompts,
			"check cache",
			undefined,
			true,
			{ criticLanguage: "ru", actorLanguage: "de" },
		);
		expect(initialFormulate.text).toBe(
			"QUERY: check cache\nПередавай инструкцию через submit_followup, а заметки — в review.\nПередай итоговую сводку в finish_task.summary.",
		);

		// Disallow {{handoffInstruction}} and {{completionInstruction}} in subsequent-turn templates
		expect(() =>
			validatePromptTemplate("criticReview", "{{output}} {{handoffInstruction}}"),
		).toThrow(/Invalid placeholder "\{\{handoffInstruction\}\}" in "prompts\.criticReview"/);
		expect(() =>
			validatePromptTemplate("formulateFollowup", "{{query}} {{handoffInstruction}}"),
		).toThrow(/Invalid placeholder "\{\{handoffInstruction\}\}" in "prompts\.formulateFollowup"/);
		expect(() =>
			validatePromptTemplate("criticReview", "{{output}} {{completionInstruction}}"),
		).toThrow(/Invalid placeholder "\{\{completionInstruction\}\}" in "prompts\.criticReview"/);
		expect(() =>
			validatePromptTemplate("formulateFollowup", "{{query}} {{completionInstruction}}"),
		).toThrow(
			/Invalid placeholder "\{\{completionInstruction\}\}" in "prompts\.formulateFollowup"/,
		);

		// resolveCompletionMessage preserves summary verbatim when present and falls back to localized taskFinishedNote when absent/blank
		expect(resolveCompletionMessage(customCompletionPrompts, "  Done: 3 files verified.  ")).toBe(
			"  Done: 3 files verified.  ",
		);
		expect(resolveCompletionMessage(customCompletionPrompts, undefined)).toBe(
			LOCALE_DICTIONARIES.de.taskFinishedNote,
		);
		expect(resolveCompletionMessage(customCompletionPrompts, "")).toBe(
			LOCALE_DICTIONARIES.de.taskFinishedNote,
		);
		expect(resolveCompletionMessage(customCompletionPrompts, "   \n\t  ")).toBe(
			LOCALE_DICTIONARIES.de.taskFinishedNote,
		);
	});
});
