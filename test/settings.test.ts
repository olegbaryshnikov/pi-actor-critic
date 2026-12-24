import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type LoadedSettings,
	loadSettings,
	registerFlags,
	SESSION_SETTINGS,
	SETTINGS,
	type SettingsSources,
} from "../src/config.ts";
import { describeValues, mergeLayers, parseCommand, parseLayer } from "../src/core/settings.ts";

describe("settings", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-ac-settings-"));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		mkdirSync(agentDir);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function load(
		overrides: Partial<SettingsSources> = {},
		flags: Readonly<Record<string, boolean | string>> = {},
	): LoadedSettings {
		const pi = { getFlag: (name: string) => flags[name] } as unknown as ExtensionAPI;
		return loadSettings({
			pi,
			cwd,
			agentDir,
			isTrusted: true,
			code: undefined,
			session: {},
			...overrides,
		});
	}
	const writeGlobal = (value: unknown) =>
		writeFileSync(join(agentDir, "actor-critic.json"), JSON.stringify(value));
	const writeProject = (value: unknown) =>
		writeFileSync(join(cwd, ".pi", "actor-critic.json"), JSON.stringify(value));

	it("keeps the documented defaults", () => {
		expect(load()).toEqual({
			problems: [],
			settings: {
				enabled: true,
				show: "both",
				maxRounds: 10,
				followupAs: "user",
				midTaskInput: "critic",
				criticFirst: false,
				askBeforeReview: false,
				actorLanguage: undefined,
				criticLanguage: undefined,
				bilingual: false,
				criticModel: undefined,
				criticThinking: undefined,
				criticTools: ["read", "bash", "grep", "find", "ls"],
				prompts: {},
			},
		});
	});

	it("applies global file, project file, code, flags and session in that order", () => {
		writeGlobal({ maxRounds: 1, show: "actor", criticModel: "a/global", criticThinking: "low" });
		writeProject({ maxRounds: 2, show: "critic", actorLanguage: "pt_BR" });
		const code = { maxRounds: 3, criticFirst: true, criticModel: null } as const;
		const session = { maxRounds: 5 };
		const { settings, problems } = load({ code, session }, { "max-rounds": "4", bilingual: true });
		expect(problems).toEqual([]);
		expect(settings).toMatchObject({
			maxRounds: 5,
			show: "critic",
			criticFirst: true,
			bilingual: true,
			actorLanguage: "pt",
			criticThinking: "low",
			criticModel: undefined,
		});
	});

	it("ignores the project file until the project is trusted", () => {
		writeProject({ criticModel: "evil/model" });
		expect(load({ isTrusted: false }).settings.criticModel).toBeUndefined();
	});

	it("lists every problem of a file at once and points to renamed settings", () => {
		writeGlobal({
			maxIterations: 3,
			followupFraming: "critique",
			show: "all",
			typo: 1,
			enabled: false,
		});
		const { settings, problems } = load();
		expect(settings.enabled).toBe(true);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('"maxIterations" is now "maxRounds"');
		expect(problems[0]).toContain('"followupFraming" is now "followupAs"');
		expect(problems[0]).toContain('"show": expected one of both, actor, critic');
		expect(problems[0]).toContain('unknown setting "typo"');
	});

	it("reads prompt files next to the config file, and merges prompts of all layers", () => {
		writeFileSync(join(agentDir, "clarity.md"), "Be brief.");
		writeGlobal({ prompts: { clarityInstruction: { file: "./clarity.md" }, taskHeader: "# T" } });
		writeProject({ prompts: { taskHeader: "# Task" } });
		expect(load().settings.prompts).toEqual({
			clarityInstruction: "Be brief.",
			taskHeader: "# Task",
		});
		const code = { prompts: { taskHeader: { file: "./clarity.md" } } };
		expect(load({ code, isTrusted: false }).problems[0]).toContain("needs a trusted project");
	});

	it.each([
		[{ enabled: "yes" }, "expected true or false"],
		[{ maxRounds: -1 }, "expected a whole number"],
		[{ criticModel: " " }, "expected non-empty text"],
		[{ criticLanguage: "xx" }, "expected a language tag"],
		[{ actorLanguage: "en--US" }, "expected a language tag"],
		[{ criticTools: "read" }, "expected a list of names"],
		[{ prompts: { nope: "x" } }, 'unknown prompt "nope"'],
		[{ prompts: { critique: "{{task}}" } }, "unknown placeholder {{task}}"],
		[{ prompts: { critique: "{{ followup }}" } }, 'unmatched "{{" or "}}"'],
		[[], "expected a JSON object"],
	])("rejects %j", (raw, message) => {
		expect(() => parseLayer(SETTINGS, raw)).toThrow(message);
	});

	it("registers one kebab-case flag per setting plus on/off switches", () => {
		const flags = new Map<string, string>();
		const registerFlag = (name: string, { type }: { type: string }) => flags.set(name, type);
		registerFlags({ registerFlag } as unknown as ExtensionAPI);
		expect(Object.fromEntries(flags)).toEqual({
			"actor-critic": "boolean",
			"no-actor-critic": "boolean",
			show: "string",
			"max-rounds": "string",
			"followup-as": "string",
			"mid-task-input": "string",
			"critic-first": "boolean",
			"ask-before-review": "boolean",
			"actor-language": "string",
			"critic-language": "string",
			bilingual: "boolean",
			"critic-model": "string",
			"critic-thinking": "string",
			"critic-tools": "string",
		});
		expect(load({}, { "no-actor-critic": true }).settings.enabled).toBe(false);
		expect(load({}, { "max-rounds": "many" }).problems[0]).toContain("command-line flags");
	});

	it("uses the same names in commands", () => {
		const parse = (name: string, value: string) => parseCommand(SESSION_SETTINGS, name, value);
		expect(parse("maxRounds", "5")).toEqual({ maxRounds: 5 });
		expect(parse("MAXROUNDS", "0")).toEqual({ maxRounds: 0 });
		expect(parse("bilingual", "on")).toEqual({ bilingual: true });
		expect(parse("criticTools", "read, grep")).toEqual({ criticTools: ["read", "grep"] });
		expect(parse("criticModel", "default")).toEqual({ criticModel: null });
		expect(() => parse("show", "")).toThrow("Usage: show <both|actor|critic|default>");
		expect(() => parse("maxIterations", "5")).toThrow('Unknown setting "maxIterations"');
		expect(() => parse("prompts", "x")).toThrow("Unknown setting");
	});

	it("describes values in the order of the table", () => {
		const text = describeValues(mergeLayers(SETTINGS, [{ prompts: { critique: "{{followup}}" } }]));
		expect(text).toContain("show: both\nmaxRounds: 10");
		expect(text).toContain("criticModel: default");
		expect(text).toContain("prompts: critique");
	});
});
