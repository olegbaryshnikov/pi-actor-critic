import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfigs, parsePartialConfig } from "../src/config.ts";

describe("displayMode setting", () => {
	it("accepts both, actor and critic and rejects anything else", () => {
		expect(parsePartialConfig({ displayMode: "actor" }).displayMode).toBe("actor");
		expect(parsePartialConfig({ displayMode: "critic" }).displayMode).toBe("critic");
		expect(() => parsePartialConfig({ displayMode: "all" })).toThrow('Invalid "displayMode"');
	});

	it("defaults to both", () => {
		expect(DEFAULT_CONFIG.displayMode).toBe("both");
	});
});

describe("renamed settings", () => {
	it("rejects old setting names with a pointer to the new name", () => {
		expect(() => parsePartialConfig({ followupFraming: "user" })).toThrow(
			'Setting "followupFraming" was renamed to "followupFormat"',
		);
		expect(() => parsePartialConfig({ maxIterations: 3 })).toThrow('renamed to "maxCriticRounds"');
	});
});

describe("languageRules setting", () => {
	it("adds explicit per-recipient rules to both agents when enabled", () => {
		const config = mergeConfigs(DEFAULT_CONFIG, {
			actorLanguage: "ru",
			criticLanguage: "en",
			languageRules: true,
		});
		expect(config.prompts.actorLanguageInstruction).toContain(
			"write all messages to the user in Русский (Russian); write all messages to the Critic in English.",
		);
		expect(config.prompts.criticLanguageInstruction).toContain(
			"write all messages to the user in English; write all messages to the Actor in Русский (Russian).",
		);
	});

	it("adds nothing when disabled (default)", () => {
		const config = mergeConfigs(DEFAULT_CONFIG, { actorLanguage: "ru", criticLanguage: "en" });
		expect(config.prompts.actorLanguageInstruction ?? "").not.toContain("Language rules");
		expect(config.prompts.criticLanguageInstruction ?? "").not.toContain("Language rules");
	});

	it("does nothing without any language set", () => {
		const config = mergeConfigs(DEFAULT_CONFIG, { languageRules: true });
		expect(config.prompts.actorLanguageInstruction ?? "").not.toContain("Language rules");
	});
});
