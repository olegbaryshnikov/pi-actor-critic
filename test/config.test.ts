import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	CONFIG_FILE_NAME,
	DEFAULT_CONFIG,
	LOCALE_DICTIONARIES,
	loadEffectiveConfig,
	parsePartialConfig,
} from "../src/index.ts";

describe("configuration parsing and resolution", () => {
	const tempDirs: string[] = [];

	function createTempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-ac-cfg-"));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("validates valid partial config including language settings and rejects malformed fields explicitly", () => {
		const parsed = parsePartialConfig({
			enabled: false,
			followupFormat: "critique",
			midTaskInputRecipient: "actor",
			criticFormulatesTask: true,
			maxCriticRounds: 4,
			actorLanguage: "en_US",
			criticLanguage: "zh-Hans",
			criticModel: "anthropic/claude-sonnet-4-6",
			criticThinkingLevel: "high",
			criticTools: ["read", "grep"],
			prompts: {
				taskHeader: "# Task",
			},
		});

		expect(parsed.enabled).toBe(false);
		expect(parsed.followupFormat).toBe("critique");
		expect(parsed.midTaskInputRecipient).toBe("actor");
		expect(parsed.criticFormulatesTask).toBe(true);
		expect(parsed.maxCriticRounds).toBe(4);
		expect(parsed.actorLanguage).toBe("en");
		expect(parsed.criticLanguage).toBe("zh-CN");
		expect(parsed.criticThinkingLevel).toBe("high");
		expect(parsed.criticTools).toEqual(["read", "grep"]);
		expect(parsed.prompts?.taskHeader).toBe("# Task");

		expect(parsePartialConfig({ actorLanguage: null }).actorLanguage).toBeNull();

		expect(() => parsePartialConfig("not-an-object")).toThrow(/JSON object/);
		expect(() => parsePartialConfig({ followupFormat: "invalid" })).toThrow(/followupFormat/);
		expect(() => parsePartialConfig({ midTaskInputRecipient: "nobody" })).toThrow(
			/midTaskInputRecipient/,
		);
		expect(() => parsePartialConfig({ maxCriticRounds: -1 })).toThrow(/maxCriticRounds/);
		expect(() => parsePartialConfig({ maxCriticRounds: 1.5 })).toThrow(/maxCriticRounds/);
		expect(() => parsePartialConfig({ actorLanguage: "it" })).toThrow(/actorLanguage/);
		expect(() => parsePartialConfig({ criticLanguage: "" })).toThrow(/criticLanguage/);
		expect(() => parsePartialConfig({ criticLanguage: 123 })).toThrow(/criticLanguage/);
		expect(() => parsePartialConfig({ criticThinkingLevel: "ultra" })).toThrow(
			/criticThinkingLevel/,
		);
		expect(() => parsePartialConfig({ prompts: { outputHeader: "   " } })).toThrow(
			/prompts\.outputHeader/,
		);
	});

	it("merges global, trusted project, programmatic, CLI flags, and runtime overrides including actorLanguage and criticLanguage", () => {
		const agentDir = createTempDir();
		const projectDir = createTempDir();
		const dotPiDir = join(projectDir, CONFIG_DIR_NAME);
		mkdirSync(dotPiDir, { recursive: true });

		writeFileSync(
			join(agentDir, CONFIG_FILE_NAME),
			JSON.stringify({
				followupFormat: "critique",
				maxCriticRounds: 6,
				actorLanguage: "fr-CA",
				criticLanguage: "ru",
				prompts: { taskHeader: "# Global Task Header" },
			}),
		);

		writeFileSync(
			join(dotPiDir, CONFIG_FILE_NAME),
			JSON.stringify({
				maxCriticRounds: 3,
				criticFormulatesTask: true,
				actorLanguage: "en-GB",
				criticLanguage: "de-AT",
				prompts: { outputHeader: "# Project Output Header" },
			}),
		);

		// Untrusted project must ignore .pi/actor-critic.json (keeps global fr + ru)
		const untrusted = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: false,
		});
		expect(untrusted.config.maxCriticRounds).toBe(6);
		expect(untrusted.config.criticFormulatesTask).toBe(false);
		expect(untrusted.config.actorLanguage).toBe("fr");
		expect(untrusted.config.criticLanguage).toBe("ru");
		expect(untrusted.config.prompts.taskHeader).toBe("# Global Task Header");
		// Critic outputHeader comes from Russian dictionary because project override was ignored
		expect(untrusted.config.prompts.outputHeader).toBe(LOCALE_DICTIONARIES.ru.outputHeader);
		// Actor critiqueHeader comes from French dictionary
		expect(untrusted.config.prompts.critiqueHeader).toBe(LOCALE_DICTIONARIES.fr.critiqueHeader);

		// Trusted project applies .pi/actor-critic.json, and programmatic/flags/runtime override further
		const trusted = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: true,
			programmatic: { maxCriticRounds: 8, criticLanguage: "ja" },
			flags: { followupFormat: "user", actorLanguage: "es-MX" },
			runtime: { maxCriticRounds: 2, criticLanguage: "ru-RU" },
		});

		expect(trusted.warnings).toEqual([]);
		expect(trusted.config.criticFormulatesTask).toBe(true);
		expect(trusted.config.followupFormat).toBe("user");
		expect(trusted.config.maxCriticRounds).toBe(2);
		expect(trusted.config.actorLanguage).toBe("es");
		expect(trusted.config.criticLanguage).toBe("ru");
		expect(trusted.config.prompts.taskHeader).toBe("# Global Task Header");
		expect(trusted.config.prompts.outputHeader).toBe("# Project Output Header");
		expect(trusted.config.prompts.clarificationHeader).toBe(
			LOCALE_DICTIONARIES.ru.clarificationHeader,
		);
		expect(trusted.config.prompts.critiqueHeader).toBe(LOCALE_DICTIONARIES.es.critiqueHeader);

		// Resetting language and criticModel with null restores undefined (default behavior)
		const resetLang = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: true,
			programmatic: { criticModel: "missing-provider/nonexistent-model" },
			runtime: { actorLanguage: null, criticLanguage: null, criticModel: null },
		});
		expect(resetLang.config.actorLanguage).toBeUndefined();
		expect(resetLang.config.criticLanguage).toBeUndefined();
		expect(resetLang.config.criticModel).toBeUndefined();
		expect(resetLang.config.prompts.critiqueHeader).toBe(DEFAULT_CONFIG.prompts.critiqueHeader);
	});

	it("collects warnings gracefully when a config file contains invalid JSON or an invalid language tag", () => {
		const agentDir = createTempDir();
		const projectDir = createTempDir();
		writeFileSync(join(agentDir, CONFIG_FILE_NAME), JSON.stringify({ actorLanguage: "klingon" }));

		const result = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: false,
		});

		expect(result.warnings.length).toBe(1);
		expect(result.warnings[0]).toMatch(/actorLanguage/);
		expect(result.config).toEqual(DEFAULT_CONFIG);
	});

	it("loads UTF-8 template files relative to declaring config files, enforces layer precedence, and respects project trust", () => {
		const agentDir = createTempDir();
		const projectDir = createTempDir();

		mkdirSync(join(agentDir, "templates"), { recursive: true });
		mkdirSync(join(projectDir, CONFIG_DIR_NAME, "prompts"), { recursive: true });
		mkdirSync(join(projectDir, "shared-prompts"), { recursive: true });

		writeFileSync(
			join(agentDir, "templates", "critic-review.md"),
			"## Глобальная проверка\n{{clarifications}}\n\n{{output}}",
			"utf-8",
		);
		writeFileSync(
			join(agentDir, "templates", "formulate-followup.md"),
			"## Глобальный следующий запрос\n{{query}}",
			"utf-8",
		);
		writeFileSync(
			join(projectDir, CONFIG_DIR_NAME, "prompts", "critic-review.md"),
			"## Project File Review (UTF-8: ✓)\n{{clarifications}}\n\n{{output}}",
			"utf-8",
		);
		writeFileSync(
			join(projectDir, "shared-prompts", "critique.md"),
			"## Project Parent-Relative Critique\n{{followup}}",
			"utf-8",
		);

		writeFileSync(
			join(agentDir, CONFIG_FILE_NAME),
			JSON.stringify({
				actorLanguage: "en",
				criticLanguage: "ru",
				prompts: {
					criticReview: { file: "./templates/critic-review.md" },
					formulateFollowup: { file: "./templates/formulate-followup.md" },
					clarityInstruction: "Глобальная краткость.",
				},
			}),
		);

		writeFileSync(
			join(projectDir, CONFIG_DIR_NAME, CONFIG_FILE_NAME),
			JSON.stringify({
				prompts: {
					criticReview: { file: "./prompts/critic-review.md" },
					critique: { file: "../shared-prompts/critique.md" },
					clarityInstruction: "Проектная краткость.",
				},
			}),
		);

		// 1. Untrusted project: ignores .pi/actor-critic.json and its template files, uses global agentDir files,
		//    and rejects relative programmatic { file } against untrusted cwd
		const untrusted = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: false,
			programmatic: {
				prompts: {
					actorInitial: { file: "./shared-prompts/critique.md" },
				},
			},
		});
		expect(untrusted.warnings).toHaveLength(1);
		expect(untrusted.warnings[0]).toMatch(/requires a trusted base directory/);
		expect(untrusted.config.prompts.criticReview).toBe(
			"## Глобальная проверка\n{{clarifications}}\n\n{{output}}",
		);
		expect(untrusted.config.prompts.formulateFollowup).toBe(
			"## Глобальный следующий запрос\n{{query}}",
		);
		expect(untrusted.config.prompts.clarityInstruction).toBe("Глобальная краткость.");
		// critique was not set in global -> falls back to Actor's English default
		expect(untrusted.config.prompts.critique).toBe("# Agent critique\n{{followup}}");

		// 2. Trusted project: project template files override global, and programmatic inline overrides project
		const trusted = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: true,
			programmatic: {
				prompts: {
					clarityInstruction: "Программная краткость.",
				},
			},
			flags: {
				actorLanguage: "es",
			},
		});
		expect(trusted.warnings).toEqual([]);
		expect(trusted.config.prompts.criticReview).toBe(
			"## Project File Review (UTF-8: ✓)\n{{clarifications}}\n\n{{output}}",
		);
		expect(trusted.config.prompts.critique).toBe(
			"## Project Parent-Relative Critique\n{{followup}}",
		);
		expect(trusted.config.prompts.formulateFollowup).toBe(
			"## Глобальный следующий запрос\n{{query}}",
		);
		expect(trusted.config.prompts.clarityInstruction).toBe("Программная краткость.");
		// Non-overridden Actor language instruction reflects CLI flag `actorLanguage: "es"`
		expect(trusted.config.prompts.actorLanguageInstruction).toBe(
			LOCALE_DICTIONARIES.es.respondInLanguage,
		);
		// Critic initial language instruction combines Russian working language + Spanish Actor-facing language
		expect(trusted.config.prompts.criticLanguageInstruction).toContain("Español (Spanish)");
	});

	it("surfaces actionable warnings and rejects invalid placeholders, unknown prompt keys, missing files, and disallowed file refs", () => {
		const agentDir = createTempDir();
		const projectDir = createTempDir();

		expect(() =>
			parsePartialConfig({
				prompts: { unknownKey: "hello" },
			}),
		).toThrow(/Unknown prompt key "prompts\.unknownKey"/);

		expect(() =>
			parsePartialConfig({
				prompts: { criticReview: "Invalid {{task}}" },
			}),
		).toThrow(/Invalid placeholder "\{\{task\}\}" in "prompts\.criticReview"/);

		expect(() =>
			parsePartialConfig(
				{
					prompts: { critique: { file: "./anything.md" } },
				},
				{ allowTemplateFiles: false },
			),
		).toThrow(/Template file references are not allowed/);

		mkdirSync(join(projectDir, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(
			join(projectDir, CONFIG_DIR_NAME, CONFIG_FILE_NAME),
			JSON.stringify({
				prompts: {
					criticReview: { file: "./missing-template.md" },
				},
			}),
		);

		const missingFileResult = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: true,
		});
		expect(missingFileResult.warnings).toHaveLength(1);
		expect(missingFileResult.warnings[0]).toMatch(/Template file not found/);
		expect(missingFileResult.config).toEqual(DEFAULT_CONFIG);
	});
});
