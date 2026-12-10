import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	CONFIG_FILE_NAME,
	DEFAULT_CONFIG,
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

	it("validates valid partial config and rejects malformed fields explicitly", () => {
		const parsed = parsePartialConfig({
			enabled: false,
			followupFraming: "critique",
			midTaskInputTarget: "actor",
			formulateTaskWithCritic: true,
			maxIterations: 4,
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
		expect(parsed.criticThinkingLevel).toBe("high");
		expect(parsed.criticTools).toEqual(["read", "grep"]);
		expect(parsed.prompts?.taskHeader).toBe("# Task");

		expect(() => parsePartialConfig("not-an-object")).toThrow(/JSON object/);
		expect(() => parsePartialConfig({ followupFraming: "invalid" })).toThrow(/followupFraming/);
		expect(() => parsePartialConfig({ midTaskInputTarget: "nobody" })).toThrow(
			/midTaskInputTarget/,
		);
		expect(() => parsePartialConfig({ maxIterations: -1 })).toThrow(/maxIterations/);
		expect(() => parsePartialConfig({ maxIterations: 1.5 })).toThrow(/maxIterations/);
		expect(() => parsePartialConfig({ criticThinkingLevel: "ultra" })).toThrow(
			/criticThinkingLevel/,
		);
		expect(() => parsePartialConfig({ prompts: { outputHeader: "   " } })).toThrow(
			/prompts\.outputHeader/,
		);
	});

	it("merges global, trusted project, programmatic, CLI flags, and runtime overrides in strict precedence order", () => {
		const agentDir = createTempDir();
		const projectDir = createTempDir();
		const dotPiDir = join(projectDir, CONFIG_DIR_NAME);
		mkdirSync(dotPiDir, { recursive: true });

		writeFileSync(
			join(agentDir, CONFIG_FILE_NAME),
			JSON.stringify({
				followupFraming: "critique",
				maxIterations: 6,
				prompts: { taskHeader: "# Global Task Header" },
			}),
		);

		writeFileSync(
			join(dotPiDir, CONFIG_FILE_NAME),
			JSON.stringify({
				maxIterations: 3,
				formulateTaskWithCritic: true,
				prompts: { outputHeader: "# Project Output Header" },
			}),
		);

		// Untrusted project must ignore .pi/actor-critic.json
		const untrusted = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: false,
		});
		expect(untrusted.config.maxIterations).toBe(6);
		expect(untrusted.config.formulateTaskWithCritic).toBe(false);
		expect(untrusted.config.prompts.taskHeader).toBe("# Global Task Header");
		expect(untrusted.config.prompts.outputHeader).toBe(DEFAULT_CONFIG.prompts.outputHeader);

		// Trusted project applies .pi/actor-critic.json, and flags/runtime override further
		const trusted = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: true,
			programmatic: { maxIterations: 8 },
			flags: { followupFraming: "user" },
			runtime: { maxIterations: 2 },
		});

		expect(trusted.warnings).toEqual([]);
		expect(trusted.config.formulateTaskWithCritic).toBe(true);
		expect(trusted.config.followupFraming).toBe("user");
		expect(trusted.config.maxIterations).toBe(2);
		expect(trusted.config.prompts.taskHeader).toBe("# Global Task Header");
		expect(trusted.config.prompts.outputHeader).toBe("# Project Output Header");
	});

	it("collects warnings gracefully when a config file contains invalid JSON", () => {
		const agentDir = createTempDir();
		const projectDir = createTempDir();
		writeFileSync(join(agentDir, CONFIG_FILE_NAME), "{ broken json");

		const result = loadEffectiveConfig({
			cwd: projectDir,
			agentDir,
			isProjectTrusted: false,
		});

		expect(result.warnings.length).toBe(1);
		expect(result.config).toEqual(DEFAULT_CONFIG);
	});
});
