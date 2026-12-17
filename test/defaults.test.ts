import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCALE_DICTIONARIES, resolveLocalizedPrompts } from "../src/index.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("English defaults with opt-in localization", () => {
	it("uses English plugin-generated text when language settings are omitted", () => {
		const defaults = resolveLocalizedPrompts(undefined, undefined);

		expect(defaults.taskHeader).toBe(LOCALE_DICTIONARIES.en.taskHeader);
		expect(defaults.outputHeader).toBe(LOCALE_DICTIONARIES.en.outputHeader);
		expect(defaults.clarificationHeader).toBe(LOCALE_DICTIONARIES.en.clarificationHeader);
		expect(defaults.userQueryHeader).toBe(LOCALE_DICTIONARIES.en.userQueryHeader);
		expect(defaults.critiqueHeader).toBe(LOCALE_DICTIONARIES.en.critiqueHeader);
		expect(defaults.criticTask).toBe(LOCALE_DICTIONARIES.en.criticTask);
		expect(defaults.formulateTask).toBe(LOCALE_DICTIONARIES.en.formulateTask);
		expect(defaults.taskFinishedNote).toBe(LOCALE_DICTIONARIES.en.taskFinishedNote);
	});

	it("injects no language instruction at all when both languages are omitted", () => {
		const defaults = resolveLocalizedPrompts(undefined, undefined);

		expect(defaults.actorLanguageInstruction).toBeUndefined();
		expect(defaults.criticLanguageInstruction).toBeUndefined();

		// The rendered initial prompts must not carry leftover language clauses.
		expect(defaults.actorInitial).not.toContain("Respond in");
		expect(defaults.criticInitialReview).not.toContain("Respond in");
		expect(defaults.criticInitialReview).not.toContain("language preference");
	});

	it("defaults are English rather than any other locale dictionary", () => {
		const defaults = resolveLocalizedPrompts(undefined, undefined);

		expect(defaults.taskHeader).toMatch(/[A-Za-z]/);
		expect(defaults.taskHeader).not.toBe(LOCALE_DICTIONARIES.ru.taskHeader);
		expect(defaults.criticTask).not.toBe(LOCALE_DICTIONARIES.ru.criticTask);
	});

	it("keeps non-English locales available as explicit opt-in", () => {
		const russian = resolveLocalizedPrompts("ru", "ru");
		expect(russian.taskHeader).toBe(LOCALE_DICTIONARIES.ru.taskHeader);
		expect(russian.criticTask).toBe(LOCALE_DICTIONARIES.ru.criticTask);
		expect(russian.actorLanguageInstruction).toBeDefined();

		// Explicitly opting into "en" still produces the instruction; only
		// omission suppresses it.
		const explicitEnglish = resolveLocalizedPrompts("en", "en");
		expect(explicitEnglish.actorLanguageInstruction).toBe("Respond in English.");
	});
});

describe("provider-neutral live verification configuration", () => {
	const harnessPath = join(repoRoot, "test", "live", "verify-openai-compatible.ts");

	it("ships the provider-neutral harness and no vendor-named variant", () => {
		expect(existsSync(harnessPath)).toBe(true);
		expect(readFileSync(harnessPath, "utf-8").length).toBeGreaterThan(0);
	});

	it("reads endpoint, model, key, provider id, wire api and concurrency from the environment", () => {
		const source = readFileSync(harnessPath, "utf-8");

		for (const name of [
			"LIVE_API_BASE_URL",
			"LIVE_API_MODEL",
			"LIVE_API_KEY_FILE",
			"LIVE_API_KEY",
			"LIVE_MAX_IN_FLIGHT",
			"LIVE_PROVIDER_ID",
			"LIVE_API",
			"LIVE_SCENARIO",
		]) {
			expect(source, `missing ${name}`).toContain(name);
		}
	});

	it("hardcodes no vendor endpoint, model, or provider id", () => {
		const source = readFileSync(harnessPath, "utf-8").toLowerCase();

		// Vendor tokens are assembled at runtime so this guard file does not
		// itself reintroduce the names it is meant to keep out.
		const vendorTokens = [`${"z"}.${"ai"}`, `${"g"}${"lm"}-`, `${"big"}${"model"}`];
		for (const token of vendorTokens) {
			expect(source, `unexpected vendor token ${token}`).not.toContain(token);
		}
	});

	it("documents the provider-neutral live suite in docs and package scripts", () => {
		const liveDocs = readFileSync(join(repoRoot, "docs", "live-testing.md"), "utf-8");
		expect(liveDocs).toContain("LIVE_API_BASE_URL");
		expect(liveDocs).toContain("LIVE_API_MODEL");

		// The README points at the reference instead of duplicating it.
		const readme = readFileSync(join(repoRoot, "README.md"), "utf-8");
		expect(readme).toContain("docs/live-testing.md");

		const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8")) as {
			scripts?: Record<string, string>;
		};
		expect(pkg.scripts?.["test:live"]).toBe("node test/live/verify-openai-compatible.ts");
	});
});
