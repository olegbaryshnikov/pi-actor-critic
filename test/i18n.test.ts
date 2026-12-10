import { describe, expect, it } from "vitest";
import {
	FINISH_TASK_TOOL_NAME,
	LOCALE_DICTIONARIES,
	type LocaleMessages,
	SUPPORTED_LOCALES,
	buildActorLanguageInstruction,
	buildCriticLanguageInstruction,
	getLocaleMessages,
	isSupportedLocale,
	resolveLocale,
	resolveLocalizedPrompts,
} from "../src/index.ts";

describe("i18n locale resolution and dictionary completeness", () => {
	it("includes all 11 required canonical locales with complete, valid dictionaries and stable identifiers", () => {
		expect(SUPPORTED_LOCALES).toEqual([
			"en",
			"ru",
			"zh-CN",
			"es",
			"pt",
			"fr",
			"de",
			"ja",
			"ko",
			"ar",
			"hi",
		]);

		const expectedKeys = Object.keys(LOCALE_DICTIONARIES.en).sort();

		for (const locale of SUPPORTED_LOCALES) {
			expect(isSupportedLocale(locale)).toBe(true);
			const dict: LocaleMessages = getLocaleMessages(locale);
			expect(Object.keys(dict).sort()).toEqual(expectedKeys);

			for (const [key, value] of Object.entries(dict)) {
				expect(typeof value, `${locale}.${key} type`).toBe("string");
				expect(value.trim().length, `${locale}.${key} non-empty`).toBeGreaterThan(0);
				expect(value, `${locale}.${key} trimmed`).toBe(value.trim());
			}

			// Headings must start with markdown H1 marker
			expect(dict.taskHeader.startsWith("# ")).toBe(true);
			expect(dict.outputHeader.startsWith("# ")).toBe(true);
			expect(dict.clarificationHeader.startsWith("# ")).toBe(true);
			expect(dict.userQueryHeader.startsWith("# ")).toBe(true);
			expect(dict.critiqueHeader.startsWith("# ")).toBe(true);

			// Machine-facing tool identifier finish_task and summary parameter must remain verbatim in every locale
			expect(dict.criticTask).toContain(FINISH_TASK_TOOL_NAME);
			expect(dict.formulateTask).toContain(FINISH_TASK_TOOL_NAME);
			expect(dict.formulateFollowup).toContain(FINISH_TASK_TOOL_NAME);
			expect(dict.completionInstruction).toContain(FINISH_TASK_TOOL_NAME);
			expect(dict.completionInstruction).toContain("summary");

			// Initial Critic clarity & completion guidance must appear in both initial review and initial formulation,
			// and must not be repeated in subsequent-turn formulateFollowup
			expect(dict.criticTask).toContain(dict.clarityInstruction);
			expect(dict.formulateTask).toContain(dict.clarityInstruction);
			expect(dict.formulateFollowup).not.toContain(dict.clarityInstruction);

			expect(dict.criticTask).toContain(dict.completionInstruction);
			expect(dict.formulateTask).toContain(dict.completionInstruction);
			expect(dict.formulateFollowup).not.toContain(dict.completionInstruction);

			// Cross-language templates must contain the {{language}} placeholder
			expect(dict.actorFacingLanguageTemplate).toContain("{{language}}");
			expect(dict.mixedLanguageTemplate).toContain("{{language}}");
		}

		expect(LOCALE_DICTIONARIES.en.clarityInstruction).toBe(
			"Keep it clear, but simplify as possible.",
		);
		expect(LOCALE_DICTIONARIES.en.completionInstruction).toBe(
			"When the task is finished, call finish_task with a short completion message in summary.",
		);
	});

	it("normalizes canonical tags and falls back regional and script variants to their base supported locale", () => {
		expect(resolveLocale("en")).toBe("en");
		expect(resolveLocale("EN-US")).toBe("en");
		expect(resolveLocale("en_GB")).toBe("en");
		expect(resolveLocale("ru-RU")).toBe("ru");
		expect(resolveLocale("zh")).toBe("zh-CN");
		expect(resolveLocale("zh-cn")).toBe("zh-CN");
		expect(resolveLocale("zh_CN")).toBe("zh-CN");
		expect(resolveLocale("zh-Hans")).toBe("zh-CN");
		expect(resolveLocale("zh-Hans-CN")).toBe("zh-CN");
		expect(resolveLocale("zh-SG")).toBe("zh-CN");
		expect(resolveLocale("es-MX")).toBe("es");
		expect(resolveLocale("es-419")).toBe("es");
		expect(resolveLocale("pt_BR")).toBe("pt");
		expect(resolveLocale("pt-PT")).toBe("pt");
		expect(resolveLocale("fr-CA")).toBe("fr");
		expect(resolveLocale("de-AT")).toBe("de");
		expect(resolveLocale("ja_JP")).toBe("ja");
		expect(resolveLocale("ko-KR")).toBe("ko");
		expect(resolveLocale("ar-EG")).toBe("ar");
		expect(resolveLocale("hi-IN")).toBe("hi");
	});

	it("rejects non-strings, malformed BCP-47 tags, and unsupported languages explicitly", () => {
		expect(() => resolveLocale(undefined, "actorLanguage")).toThrow(/actorLanguage/);
		expect(() => resolveLocale(42, "actorLanguage")).toThrow(/actorLanguage/);
		expect(() => resolveLocale("", "actorLanguage")).toThrow(/actorLanguage/);
		expect(() => resolveLocale("   ", "actorLanguage")).toThrow(/actorLanguage/);
		expect(() => resolveLocale("123", "criticLanguage")).toThrow(/criticLanguage/);
		expect(() => resolveLocale("en/US", "criticLanguage")).toThrow(/criticLanguage/);
		expect(() => resolveLocale("en-US.UTF-8", "criticLanguage")).toThrow(/criticLanguage/);
		expect(() => resolveLocale("it", "criticLanguage")).toThrow(/unsupported language/);
		expect(() => resolveLocale("nl-NL", "actorLanguage")).toThrow(/unsupported language/);
	});

	it("selects prompt templates by recipient (Actor vs Critic) while honoring explicit prompt overrides", () => {
		const mixed = resolveLocalizedPrompts("es", "ru");
		expect(mixed.taskHeader).toBe(LOCALE_DICTIONARIES.ru.taskHeader);
		expect(mixed.outputHeader).toBe(LOCALE_DICTIONARIES.ru.outputHeader);
		expect(mixed.clarificationHeader).toBe(LOCALE_DICTIONARIES.ru.clarificationHeader);
		expect(mixed.criticTask).toBe(LOCALE_DICTIONARIES.ru.criticTask);
		expect(mixed.userQueryHeader).toBe(LOCALE_DICTIONARIES.ru.userQueryHeader);
		expect(mixed.formulateTask).toBe(LOCALE_DICTIONARIES.ru.formulateTask);
		// critiqueHeader is addressed to Actor -> Spanish!
		expect(mixed.critiqueHeader).toBe(LOCALE_DICTIONARIES.es.critiqueHeader);

		const withOverride = resolveLocalizedPrompts("es", "ru", {
			taskHeader: "# Custom Override",
			completionInstruction: "Custom finish_task summary note.",
		});
		expect(withOverride.taskHeader).toBe("# Custom Override");
		expect(withOverride.completionInstruction).toBe("Custom finish_task summary note.");
		expect(withOverride.criticTask).toContain("Custom finish_task summary note.");
		expect(withOverride.formulateTask).toContain("Custom finish_task summary note.");
		expect(withOverride.outputHeader).toBe(LOCALE_DICTIONARIES.ru.outputHeader);
		expect(withOverride.critiqueHeader).toBe(LOCALE_DICTIONARIES.es.critiqueHeader);
	});

	it("builds minimal language instructions for omitted, single-side, matching, and mixed settings", () => {
		expect(buildActorLanguageInstruction(undefined)).toBeUndefined();
		expect(buildActorLanguageInstruction("en")).toBe("Respond in English.");
		expect(buildActorLanguageInstruction("ru")).toBe("Отвечай на русском языке.");

		expect(buildCriticLanguageInstruction(undefined, undefined)).toBeUndefined();

		// Only criticLanguage set
		expect(buildCriticLanguageInstruction("ru", undefined)).toBe("Отвечай на русском языке.");

		// Only actorLanguage set (Critic defaults to English working prompt, writes Actor text in Russian)
		expect(buildCriticLanguageInstruction(undefined, "ru")).toBe(
			"Write tasks and follow-ups for the other agent in Русский (Russian).",
		);

		// Mixed: Critic in Russian, Actor in English
		const mixedRuEn = buildCriticLanguageInstruction("ru", "en");
		expect(mixedRuEn).toBe(
			"Используй русский язык как рабочий, но задачи и следующие сообщения для другого агента пиши на языке: English.",
		);

		// Matching: both in German
		const bothDe = buildCriticLanguageInstruction("de", "de");
		expect(bothDe).toContain("Antworte auf Deutsch.");
		expect(bothDe).toContain("Deutsch (German)");
	});
});
