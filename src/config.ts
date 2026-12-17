import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	FINISH_TASK_TOOL_NAME,
	type LocalePromptsSubset,
	type ResolvedPromptOverrides,
	SUBMIT_FOLLOWUP_TOOL_NAME,
	type SupportedLocale,
	getExplicitPromptOverrides,
	resolveLocale,
	resolveLocalizedPrompts,
} from "./i18n.ts";
import {
	PROMPT_PLACEHOLDERS,
	type PromptTemplateKey,
	type PromptTemplateSource,
	type ResolveTemplateSourceOptions,
	resolvePromptTemplateSource,
} from "./templates.ts";

export { FINISH_TASK_TOOL_NAME, SUBMIT_FOLLOWUP_TOOL_NAME };

export const CONFIG_FILE_NAME = "actor-critic.json";
export const CONFIG_DIR_NAME = ".pi";

export const FOLLOWUP_FRAMINGS = ["user", "critique"] as const;
export type FollowupFraming = (typeof FOLLOWUP_FRAMINGS)[number];

export const MID_TASK_TARGETS = ["critic", "actor"] as const;
export type MidTaskInputTarget = (typeof MID_TASK_TARGETS)[number];

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export type ActorCriticPromptsConfig = LocalePromptsSubset;

export type PartialActorCriticPromptsConfig = {
	readonly [K in PromptTemplateKey]?: PromptTemplateSource | undefined;
};

export interface ActorCriticConfig {
	readonly enabled: boolean;
	readonly followupFraming: FollowupFraming;
	readonly midTaskInputTarget: MidTaskInputTarget;
	readonly formulateTaskWithCritic: boolean;
	readonly criticReviewCheckpoint: boolean;
	readonly maxIterations: number;
	readonly actorLanguage: SupportedLocale | undefined;
	readonly criticLanguage: SupportedLocale | undefined;
	readonly criticModel: string | undefined;
	readonly criticThinkingLevel: ThinkingLevel | undefined;
	readonly criticTools: readonly string[];
	readonly prompts: ActorCriticPromptsConfig;
}

export interface PartialActorCriticConfig {
	readonly enabled?: boolean | undefined;
	readonly followupFraming?: FollowupFraming | undefined;
	readonly midTaskInputTarget?: MidTaskInputTarget | undefined;
	readonly formulateTaskWithCritic?: boolean | undefined;
	readonly criticReviewCheckpoint?: boolean | undefined;
	readonly maxIterations?: number | undefined;
	readonly actorLanguage?: string | null | undefined;
	readonly criticLanguage?: string | null | undefined;
	readonly criticModel?: string | null | undefined;
	readonly criticThinkingLevel?: ThinkingLevel | undefined;
	readonly criticTools?: readonly string[] | undefined;
	readonly prompts?: PartialActorCriticPromptsConfig | undefined;
}

export const DEFAULT_PROMPTS: ActorCriticPromptsConfig = resolveLocalizedPrompts(
	undefined,
	undefined,
);

export const DEFAULT_CRITIC_TOOLS: readonly string[] = ["read", "bash", "grep", "find", "ls"];

export const DEFAULT_CONFIG: ActorCriticConfig = {
	enabled: true,
	followupFraming: "user",
	midTaskInputTarget: "critic",
	formulateTaskWithCritic: false,
	criticReviewCheckpoint: false,
	maxIterations: 10,
	actorLanguage: undefined,
	criticLanguage: undefined,
	criticModel: undefined,
	criticThinkingLevel: undefined,
	criticTools: DEFAULT_CRITIC_TOOLS,
	prompts: DEFAULT_PROMPTS,
};

export const EXTENSION_FLAGS = {
	enable: "actor-critic",
	disable: "no-actor-critic",
	followupFraming: "followup-framing",
	midTaskTarget: "mid-task-target",
	formulateTask: "formulate-task",
	maxIterations: "max-iterations",
	actorLanguage: "actor-language",
	criticLanguage: "critic-language",
	criticModel: "critic-model",
	criticThinking: "critic-thinking",
} as const;

export function isFollowupFraming(value: unknown): value is FollowupFraming {
	return typeof value === "string" && (FOLLOWUP_FRAMINGS as readonly string[]).includes(value);
}

export function isMidTaskInputTarget(value: unknown): value is MidTaskInputTarget {
	return typeof value === "string" && (MID_TASK_TARGETS as readonly string[]).includes(value);
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

interface RawConfigRecord {
	readonly enabled?: unknown;
	readonly followupFraming?: unknown;
	readonly midTaskInputTarget?: unknown;
	readonly formulateTaskWithCritic?: unknown;
	readonly criticReviewCheckpoint?: unknown;
	readonly maxIterations?: unknown;
	readonly actorLanguage?: unknown;
	readonly criticLanguage?: unknown;
	readonly criticModel?: unknown;
	readonly criticThinkingLevel?: unknown;
	readonly criticTools?: unknown;
	readonly prompts?: unknown;
}

export interface ParsePartialConfigOptions {
	readonly baseDir?: string | undefined;
	readonly allowTemplateFiles?: boolean | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPromptTemplateKey(key: string): key is PromptTemplateKey {
	return Object.hasOwn(PROMPT_PLACEHOLDERS, key);
}

function parseNonEmptyString(value: unknown, fieldName: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`Invalid "${fieldName}": expected non-empty string`);
	}
	return value;
}

function parseStringArray(value: unknown, fieldName: string): readonly string[] {
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
		throw new Error(`Invalid "${fieldName}": expected array of strings`);
	}
	return value.map((item) => item.trim()).filter((item) => item.length > 0);
}

function parseNonNegativeInt(value: unknown, fieldName: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new Error(`Invalid "${fieldName}": expected non-negative integer`);
	}
	return value;
}

function parseOptionalLanguageField(
	value: unknown,
	fieldName: string,
): SupportedLocale | null | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === null) {
		return null;
	}
	return resolveLocale(value, fieldName);
}

function parsePromptsLayer(
	rawPrompts: unknown,
	options?: ResolveTemplateSourceOptions,
): ResolvedPromptOverrides {
	if (!isPlainRecord(rawPrompts)) {
		throw new Error('Invalid "prompts": expected object');
	}

	const resolved: Partial<Record<PromptTemplateKey, string>> = {};
	for (const [key, rawValue] of Object.entries(rawPrompts)) {
		if (!isPromptTemplateKey(key)) {
			throw new Error(`Unknown prompt key "prompts.${key}"`);
		}
		if (rawValue === undefined) {
			continue;
		}
		resolved[key] = resolvePromptTemplateSource(key, rawValue, options);
	}
	return resolved;
}

export function parsePartialConfig(
	raw: unknown,
	options?: ParsePartialConfigOptions,
): PartialActorCriticConfig {
	if (!isPlainRecord(raw)) {
		throw new Error("Configuration root must be a JSON object");
	}
	const record = raw as RawConfigRecord;

	const enabled = record.enabled;
	if (enabled !== undefined && typeof enabled !== "boolean") {
		throw new Error('Invalid "enabled": expected boolean');
	}

	const followupFraming = record.followupFraming;
	if (followupFraming !== undefined && !isFollowupFraming(followupFraming)) {
		throw new Error('Invalid "followupFraming": expected "user" or "critique"');
	}

	const midTaskInputTarget = record.midTaskInputTarget;
	if (midTaskInputTarget !== undefined && !isMidTaskInputTarget(midTaskInputTarget)) {
		throw new Error('Invalid "midTaskInputTarget": expected "critic" or "actor"');
	}

	const formulateTaskWithCritic = record.formulateTaskWithCritic;
	if (formulateTaskWithCritic !== undefined && typeof formulateTaskWithCritic !== "boolean") {
		throw new Error('Invalid "formulateTaskWithCritic": expected boolean');
	}

	const criticReviewCheckpoint = record.criticReviewCheckpoint;
	if (criticReviewCheckpoint !== undefined && typeof criticReviewCheckpoint !== "boolean") {
		throw new Error('Invalid "criticReviewCheckpoint": expected boolean');
	}

	const maxIterationsRaw = record.maxIterations;
	const maxIterations =
		maxIterationsRaw !== undefined
			? parseNonNegativeInt(maxIterationsRaw, "maxIterations")
			: undefined;

	const actorLanguage = parseOptionalLanguageField(record.actorLanguage, "actorLanguage");
	const criticLanguage = parseOptionalLanguageField(record.criticLanguage, "criticLanguage");

	const criticModelRaw = record.criticModel;
	const criticModel =
		criticModelRaw === null
			? null
			: criticModelRaw !== undefined
				? parseNonEmptyString(criticModelRaw, "criticModel")
				: undefined;

	const criticThinkingRaw = record.criticThinkingLevel;
	if (criticThinkingRaw !== undefined && !isThinkingLevel(criticThinkingRaw)) {
		throw new Error(`Invalid "criticThinkingLevel": expected one of ${THINKING_LEVELS.join(", ")}`);
	}

	const criticToolsRaw = record.criticTools;
	const criticTools =
		criticToolsRaw !== undefined ? parseStringArray(criticToolsRaw, "criticTools") : undefined;

	const prompts =
		record.prompts !== undefined
			? parsePromptsLayer(record.prompts, {
					baseDir: options?.baseDir,
					allowFiles: options?.allowTemplateFiles,
				})
			: undefined;

	return {
		enabled,
		followupFraming,
		midTaskInputTarget,
		formulateTaskWithCritic,
		criticReviewCheckpoint,
		maxIterations,
		actorLanguage,
		criticLanguage,
		criticModel,
		criticThinkingLevel: criticThinkingRaw,
		criticTools,
		prompts,
	};
}

function extractExplicitPromptOverrides(base: ActorCriticConfig): ResolvedPromptOverrides {
	const registered = getExplicitPromptOverrides(base.prompts);
	const baseDefaults = resolveLocalizedPrompts(base.actorLanguage, base.criticLanguage);
	const merged: Partial<Record<PromptTemplateKey, string>> = { ...registered };

	for (const key of Object.keys(PROMPT_PLACEHOLDERS) as PromptTemplateKey[]) {
		if (merged[key] !== undefined) {
			continue;
		}
		const currentVal = base.prompts[key];
		const defaultVal = baseDefaults[key];
		if (typeof currentVal === "string" && currentVal !== defaultVal) {
			merged[key] = currentVal;
		}
	}

	return merged;
}

export function mergeConfigs(
	base: ActorCriticConfig,
	...layers: readonly (PartialActorCriticConfig | undefined)[]
): ActorCriticConfig {
	return mergeConfigsWithOptions(undefined, base, ...layers);
}

function mergeConfigsWithOptions(
	templateOptions: ResolveTemplateSourceOptions | undefined,
	base: ActorCriticConfig,
	...layers: readonly (PartialActorCriticConfig | undefined)[]
): ActorCriticConfig {
	let enabled = base.enabled;
	let followupFraming = base.followupFraming;
	let midTaskInputTarget = base.midTaskInputTarget;
	let formulateTaskWithCritic = base.formulateTaskWithCritic;
	let criticReviewCheckpoint = base.criticReviewCheckpoint;
	let maxIterations = base.maxIterations;
	let actorLanguage = base.actorLanguage;
	let criticLanguage = base.criticLanguage;
	let criticModel = base.criticModel;
	let criticThinkingLevel = base.criticThinkingLevel;
	let criticTools: readonly string[] = [...base.criticTools];
	let promptOverrides: ResolvedPromptOverrides = extractExplicitPromptOverrides(base);

	for (const layer of layers) {
		if (layer === undefined) {
			continue;
		}
		if (layer.enabled !== undefined) {
			enabled = layer.enabled;
		}
		if (layer.followupFraming !== undefined) {
			followupFraming = layer.followupFraming;
		}
		if (layer.midTaskInputTarget !== undefined) {
			midTaskInputTarget = layer.midTaskInputTarget;
		}
		if (layer.formulateTaskWithCritic !== undefined) {
			formulateTaskWithCritic = layer.formulateTaskWithCritic;
		}
		if (layer.criticReviewCheckpoint !== undefined) {
			criticReviewCheckpoint = layer.criticReviewCheckpoint;
		}
		if (layer.maxIterations !== undefined) {
			maxIterations = parseNonNegativeInt(layer.maxIterations, "maxIterations");
		}
		if (layer.actorLanguage === null) {
			actorLanguage = undefined;
		} else if (layer.actorLanguage !== undefined) {
			actorLanguage = resolveLocale(layer.actorLanguage, "actorLanguage");
		}
		if (layer.criticLanguage === null) {
			criticLanguage = undefined;
		} else if (layer.criticLanguage !== undefined) {
			criticLanguage = resolveLocale(layer.criticLanguage, "criticLanguage");
		}
		if (layer.criticModel === null) {
			criticModel = undefined;
		} else if (layer.criticModel !== undefined) {
			criticModel = parseNonEmptyString(layer.criticModel, "criticModel");
		}
		if (layer.criticThinkingLevel !== undefined) {
			criticThinkingLevel = layer.criticThinkingLevel;
		}
		if (layer.criticTools !== undefined) {
			criticTools = [...layer.criticTools];
		}
		if (layer.prompts !== undefined) {
			const resolvedLayerPrompts = parsePromptsLayer(layer.prompts, templateOptions);
			promptOverrides = {
				...promptOverrides,
				...resolvedLayerPrompts,
			};
		}
	}

	return {
		enabled,
		followupFraming,
		midTaskInputTarget,
		formulateTaskWithCritic,
		criticReviewCheckpoint,
		maxIterations,
		actorLanguage,
		criticLanguage,
		criticModel,
		criticThinkingLevel,
		criticTools,
		prompts: resolveLocalizedPrompts(actorLanguage, criticLanguage, promptOverrides),
	};
}

export function readConfigFileIfExists(filePath: string): PartialActorCriticConfig | undefined {
	if (!existsSync(filePath)) {
		return undefined;
	}
	const text = readFileSync(filePath, "utf-8");
	const parsed: unknown = JSON.parse(text);
	return parsePartialConfig(parsed, {
		baseDir: dirname(filePath),
		allowTemplateFiles: true,
	});
}

export function registerExtensionFlags(pi: ExtensionAPI): void {
	pi.registerFlag(EXTENSION_FLAGS.enable, {
		description: "Enable the Actor-Critic loop",
		type: "boolean",
	});
	pi.registerFlag(EXTENSION_FLAGS.disable, {
		description: "Disable the Actor-Critic loop",
		type: "boolean",
	});
	pi.registerFlag(EXTENSION_FLAGS.followupFraming, {
		description: "How Critic follow-ups are presented to Actor (user | critique)",
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.midTaskTarget, {
		description: "Recipient for mid-task user inputs (critic | actor)",
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.formulateTask, {
		description: "Have Critic formulate Actor's initial task from user query",
		type: "boolean",
	});
	pi.registerFlag(EXTENSION_FLAGS.maxIterations, {
		description: "Maximum Critic follow-up iterations per task (0 = unlimited)",
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.actorLanguage, {
		description:
			"Language preference for Actor; defaults to English with no extra instructions (en, ru, zh-CN, es, pt, fr, de, ja, ko, ar, hi)",
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.criticLanguage, {
		description:
			"Language preference for Critic; defaults to English with no extra instructions (en, ru, zh-CN, es, pt, fr, de, ja, ko, ar, hi)",
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.criticModel, {
		description: "Model override for Critic (provider/model-id)",
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.criticThinking, {
		description: "Thinking level override for Critic (off|minimal|low|medium|high|xhigh|max)",
		type: "string",
	});
}

export function readFlagConfigLayer(pi: ExtensionAPI): PartialActorCriticConfig {
	const enableFlag = pi.getFlag(EXTENSION_FLAGS.enable);
	const disableFlag = pi.getFlag(EXTENSION_FLAGS.disable);

	let enabled: boolean | undefined;
	if (disableFlag === true) {
		enabled = false;
	} else if (enableFlag === true) {
		enabled = true;
	}

	const framingFlag = pi.getFlag(EXTENSION_FLAGS.followupFraming);
	if (framingFlag !== undefined && !isFollowupFraming(framingFlag)) {
		throw new Error(`Invalid --${EXTENSION_FLAGS.followupFraming}: expected "user" or "critique"`);
	}

	const targetFlag = pi.getFlag(EXTENSION_FLAGS.midTaskTarget);
	if (targetFlag !== undefined && !isMidTaskInputTarget(targetFlag)) {
		throw new Error(`Invalid --${EXTENSION_FLAGS.midTaskTarget}: expected "critic" or "actor"`);
	}

	const formulateFlag = pi.getFlag(EXTENSION_FLAGS.formulateTask);
	const formulateTaskWithCritic = formulateFlag === true ? true : undefined;

	const maxIterFlag = pi.getFlag(EXTENSION_FLAGS.maxIterations);
	let maxIterations: number | undefined;
	if (typeof maxIterFlag === "string" && maxIterFlag.trim().length > 0) {
		const parsed = Number(maxIterFlag);
		maxIterations = parseNonNegativeInt(parsed, `--${EXTENSION_FLAGS.maxIterations}`);
	}

	const actorLangFlag = pi.getFlag(EXTENSION_FLAGS.actorLanguage);
	const actorLanguage =
		actorLangFlag !== undefined
			? resolveLocale(actorLangFlag, `--${EXTENSION_FLAGS.actorLanguage}`)
			: undefined;

	const criticLangFlag = pi.getFlag(EXTENSION_FLAGS.criticLanguage);
	const criticLanguage =
		criticLangFlag !== undefined
			? resolveLocale(criticLangFlag, `--${EXTENSION_FLAGS.criticLanguage}`)
			: undefined;

	const modelFlag = pi.getFlag(EXTENSION_FLAGS.criticModel);
	const criticModel =
		typeof modelFlag === "string" && modelFlag.trim().length > 0 ? modelFlag.trim() : undefined;

	const thinkingFlag = pi.getFlag(EXTENSION_FLAGS.criticThinking);
	if (thinkingFlag !== undefined && !isThinkingLevel(thinkingFlag)) {
		throw new Error(
			`Invalid --${EXTENSION_FLAGS.criticThinking}: expected one of ${THINKING_LEVELS.join(", ")}`,
		);
	}

	return {
		enabled,
		followupFraming: framingFlag,
		midTaskInputTarget: targetFlag,
		formulateTaskWithCritic,
		maxIterations,
		actorLanguage,
		criticLanguage,
		criticModel,
		criticThinkingLevel: thinkingFlag,
	};
}

export interface LoadConfigOptions {
	readonly cwd: string;
	readonly isProjectTrusted: boolean;
	readonly agentDir?: string | undefined;
	readonly programmatic?: PartialActorCriticConfig | undefined;
	readonly flags?: PartialActorCriticConfig | undefined;
	readonly runtime?: PartialActorCriticConfig | undefined;
}

export interface LoadConfigResult {
	readonly config: ActorCriticConfig;
	readonly warnings: readonly string[];
}

export function loadEffectiveConfig(options: LoadConfigOptions): LoadConfigResult {
	const warnings: string[] = [];
	const agentDir = options.agentDir ?? getAgentDir();
	const globalPath = join(agentDir, CONFIG_FILE_NAME);
	const projectPath = join(options.cwd, CONFIG_DIR_NAME, CONFIG_FILE_NAME);

	let globalLayer: PartialActorCriticConfig | undefined;
	try {
		globalLayer = readConfigFileIfExists(globalPath);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		warnings.push(`Failed to load ${globalPath}: ${message}`);
	}

	let projectLayer: PartialActorCriticConfig | undefined;
	if (options.isProjectTrusted) {
		try {
			projectLayer = readConfigFileIfExists(projectPath);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			warnings.push(`Failed to load ${projectPath}: ${message}`);
		}
	}

	let programmaticLayer: PartialActorCriticConfig | undefined;
	if (options.programmatic !== undefined) {
		try {
			programmaticLayer = parsePartialConfig(options.programmatic, {
				baseDir: options.isProjectTrusted ? options.cwd : undefined,
				allowTemplateFiles: true,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			warnings.push(`Invalid programmatic actor-critic config: ${message}`);
		}
	}

	const config = mergeConfigsWithOptions(
		{
			baseDir: options.isProjectTrusted ? options.cwd : undefined,
			allowFiles: true,
		},
		DEFAULT_CONFIG,
		globalLayer,
		projectLayer,
		programmaticLayer,
		options.flags,
		options.runtime,
	);

	return { config, warnings };
}
