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
			followupFraming: "critique",
			midTaskInputTarget: "actor",
			formulateTaskWithCritic: true,
			maxIterations: 4,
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
		expect(parsed.followupFraming).toBe("critique");
		expect(parsed.midTaskInputTarget).toBe("actor");
		expect(parsed.formulateTaskWithCritic).toBe(true);
		expect(parsed.maxIterations).toBe(4);
		expect(parsed.actorLanguage).toBe("en");
		expect(parsed.criticLanguage).toBe("zh-CN");
		expect(parsed.criticThinkingLevel).toBe("high");
		expect(parsed.criticTools).toEqual(["read", "grep"]);
		expect(parsed.prompts?.taskHeader).toBe("# Task");

		expect(parsePartialConfig({ actorLanguage: null }).actorLanguage).toBeNull();

		expect(() => parsePartialConfig("not-an-object")).toThrow(/JSON object/);
		expect(() => parsePartialConfig({ followupFraming: "invalid" })).toThrow(/followupFraming/);
		expect(() => parsePartialConfig({ midTaskInputTarget: "nobody" })).toThrow(
			/midTaskInputTarget/,
		);
		expect(() => parsePartialConfig({ maxIterations: -1 })).toThrow(/maxIterations/);
		expect(() => parsePartialConfig({ maxIterations: 1.5 })).toThrow(/maxIterations/);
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
				followupFraming: "critique",
				maxIterations: 6,
				actorLanguage: "fr-CA",
				criticLanguage: "ru",
				prompts: { taskHeader: "# Global Task Header" },
			}),
		);

		writeFileSync(
			join(dotPiDir, CONFIG_FILE_NAME),
			JSON.stringify({
				maxIterations: 3,
				formulateTaskWithCritic: true,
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
		expect(untrusted.config.maxIterations).toBe(6);
		expect(untrusted.config.formulateTaskWithCritic).toBe(false);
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
			programmatic: { maxIterations: 8, criticLanguage: "ja" },
			flags: { followupFraming: "user", actorLanguage: "es-MX" },
			runtime: { maxIterations: 2, criticLanguage: "ru-RU" },
		});

		expect(trusted.warnings).toEqual([]);
		expect(trusted.config.formulateTaskWithCritic).toBe(true);
		expect(trusted.config.followupFraming).toBe("user");
		expect(trusted.config.maxIterations).toBe(2);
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
});
