import { describe, expect, it } from "vitest";
import { LANGUAGES, LOCALES, resolveLocale } from "../src/core/languages.ts";
import {
	type PromptSettings,
	actorPrompt,
	critiquePrompt,
	finishedMessage,
	firstReviewPrompt,
	notesPrompt,
	planPrompt,
	resolvePrompts,
	reviewPrompt,
} from "../src/core/prompts.ts";
import { render } from "../src/core/templates.ts";

const DEFAULTS: PromptSettings = {
	actorLanguage: undefined,
	criticLanguage: undefined,
	bilingual: false,
	prompts: {},
};
const prompts = (settings: Partial<PromptSettings> = {}) =>
	resolvePrompts({ ...DEFAULTS, ...settings });

describe("default prompts", () => {
	it("sends the task and the role only in the first review", () => {
		expect(firstReviewPrompt(prompts(), "Add a CLI.", ["Use ESM."], "Done.")).toBe(
			[
				"# Task other agent is doing\nAdd a CLI.",
				"# User clarification\nUse ESM.",
				"# Its output\nDone.",
				"You are in the same working dir. Verify implementation correctness. Use submit_followup for the other agent's next instruction; put optional review notes in review. When the task is finished, call finish_task with a short completion message in summary. Keep it clear, but simplify as possible.",
			].join("\n\n"),
		);
		expect(reviewPrompt(prompts(), [], "Fixed.")).toBe("# Its output\nFixed.");
	});

	it("leaves the task untouched when no language is set", () => {
		expect(actorPrompt(prompts(), "  keep {{this}} \n")).toBe("  keep {{this}} \n");
		expect(critiquePrompt(prompts(), "Fix it.")).toBe("# Agent critique\nFix it.");
		expect(finishedMessage(prompts({ actorLanguage: "de" }), " ")).not.toBe("");
	});

	it("speaks the language of the agent that reads the text", () => {
		const mixed = prompts({ actorLanguage: "en", criticLanguage: "ru" });
		expect(actorPrompt(mixed, "Task")).toBe("Task\n\nRespond in English.");
		expect(planPrompt(mixed, "Task", true)).toMatch(/^# Запрос пользователя\nTask/);
		expect(planPrompt(mixed, "Task", true)).toContain("пиши на языке: English.");
		expect(critiquePrompt(mixed, "Fix")).toBe("# Agent critique\nFix");
	});
});

describe("bilingual", () => {
	it.each(LOCALES.filter((locale) => locale !== "en"))("states both languages in %s", (locale) => {
		const both = prompts({ actorLanguage: locale, criticLanguage: "en", bilingual: true });
		expect(both.actorLanguage).toContain(LANGUAGES[locale]);
		expect(both.actorLanguage).toContain("English");
		expect(both.criticLanguage).toMatch(
			`Write all messages to the user in English, and all messages to the other agent only in ${LANGUAGES[locale]}.`,
		);
		expect(both.criticLanguage).toContain(
			`write prompt for the other agent in ${LANGUAGES[locale]}`,
		);
	});

	it("adds nothing when it is off, or when both agents share a language", () => {
		const off = prompts({ actorLanguage: "ru", criticLanguage: "en" });
		const same = { actorLanguage: "ru", criticLanguage: "ru" } as const;
		expect(off.actorLanguage).toBe("Отвечай на русском языке.");
		expect(prompts({ ...same, bilingual: true })).toEqual(prompts(same));
	});

	it("gives way to custom language instructions", () => {
		const custom = prompts({
			actorLanguage: "ru",
			criticLanguage: "en",
			bilingual: true,
			prompts: {
				actorLanguageInstruction: "A {{language}}",
				criticLanguageInstruction: "C {{criticLanguage}}",
			},
		});
		expect(custom.actorLanguage).toBe(`A ${LANGUAGES.ru}`);
		expect(custom.criticLanguage).toBe("C English");
	});
});

describe("templates", () => {
	it("inserts values verbatim, without reading placeholders inside them", () => {
		expect(render("{{a}}|{{b}}", { a: " {{b}} }} ", b: "$&" })).toBe(" {{b}} }} |$&");
	});

	it.each([
		["{{a}}\n\n{{b}}\n\nend", { a: "x", b: "" }, "x\n\nend"],
		["{{a}}\n\n{{b}}", { a: "x", b: "" }, "x"],
		["{{a}}\n\n{{b}}", { a: "", b: "x" }, "x"],
		["one {{a}} two", { a: "" }, "one two"],
		["{{a}} {{b}} {{c}}.", { a: "", b: "", c: "x" }, "x."],
		["{{a}}", { a: "" }, ""],
	])("closes the gap of empty values in %j", (template, values, expected) => {
		expect(render(template, values)).toBe(expected);
	});

	it("uses custom templates and skips blank notes", () => {
		const custom = prompts({ prompts: { clarification: "NOTE: {{clarifications}}" } });
		expect(notesPrompt(custom, ["a", "  ", "b"])).toBe("NOTE: a\n\nb");
		expect(notesPrompt(custom, [" "])).toBe("");
	});
});

describe("resolveLocale", () => {
	it.each([
		["EN_us", "en"],
		["zh-Hans", "zh-CN"],
		["zh", "zh-CN"],
		["pt-BR", "pt"],
	])("maps %s to %s", (tag, locale) => {
		expect(resolveLocale(tag)).toBe(locale);
	});
});
