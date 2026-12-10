import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	FINISH_TASK_TOOL_NAME,
	type LocalePromptsSubset,
	SUPPORTED_LOCALES,
	type SupportedLocale,
	resolveLocale,
	resolveLocalizedPrompts,
} from "./i18n.ts";

export { FINISH_TASK_TOOL_NAME };

export const CONFIG_FILE_NAME = "actor-critic.json";

export const FOLLOWUP_FRAMINGS = ["user", "critique"] as const;
export type FollowupFraming = (typeof FOLLOWUP_FRAMINGS)[number];

export const MID_TASK_TARGETS = ["critic", "actor"] as const;
export type MidTaskInputTarget = (typeof MID_TASK_TARGETS)[number];

export const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ThinkingLevel[];

export type ActorCriticPromptsConfig = LocalePromptsSubset;

export interface ActorCriticConfig {
	readonly enabled: boolean;
	readonly followupFraming: FollowupFraming;
	readonly midTaskInputTarget: MidTaskInputTarget;
	readonly formulateTaskWithCritic: boolean;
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
	readonly maxIterations?: number | undefined;
	readonly actorLanguage?: string | null | undefined;
	readonly criticLanguage?: string | null | undefined;
	readonly criticModel?: string | null | undefined;
	readonly criticThinkingLevel?: ThinkingLevel | undefined;
	readonly criticTools?: readonly string[] | undefined;
	readonly prompts?: Partial<ActorCriticPromptsConfig> | undefined;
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

interface RawPromptsRecord {
	readonly taskHeader?: unknown;
	readonly outputHeader?: unknown;
	readonly clarificationHeader?: unknown;
	readonly criticTask?: unknown;
	readonly userQueryHeader?: unknown;
	readonly formulateTask?: unknown;
	readonly critiqueHeader?: unknown;
}

interface RawConfigRecord {
	readonly enabled?: unknown;
	readonly followupFraming?: unknown;
	readonly midTaskInputTarget?: unknown;
	readonly formulateTaskWithCritic?: unknown;
	readonly maxIterations?: unknown;
	readonly actorLanguage?: unknown;
	readonly criticLanguage?: unknown;
	readonly criticModel?: unknown;
	readonly criticThinkingLevel?: unknown;
	readonly criticTools?: unknown;
	readonly prompts?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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

export function parsePartialConfig(raw: unknown): PartialActorCriticConfig {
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

	const promptsRaw = record.prompts;
	let prompts: Partial<ActorCriticPromptsConfig> | undefined;
	if (promptsRaw !== undefined) {
		if (!isPlainRecord(promptsRaw)) {
			throw new Error('Invalid "prompts": expected object');
		}
		const promptsRecord = promptsRaw as RawPromptsRecord;
		prompts = {
			...(promptsRecord.taskHeader !== undefined
				? { taskHeader: parseNonEmptyString(promptsRecord.taskHeader, "prompts.taskHeader") }
				: {}),
			...(promptsRecord.outputHeader !== undefined
				? {
						outputHeader: parseNonEmptyString(promptsRecord.outputHeader, "prompts.outputHeader"),
					}
				: {}),
			...(promptsRecord.clarificationHeader !== undefined
				? {
						clarificationHeader: parseNonEmptyString(
							promptsRecord.clarificationHeader,
							"prompts.clarificationHeader",
						),
					}
				: {}),
			...(promptsRecord.criticTask !== undefined
				? { criticTask: parseNonEmptyString(promptsRecord.criticTask, "prompts.criticTask") }
				: {}),
			...(promptsRecord.userQueryHeader !== undefined
				? {
						userQueryHeader: parseNonEmptyString(
							promptsRecord.userQueryHeader,
							"prompts.userQueryHeader",
						),
					}
				: {}),
			...(promptsRecord.formulateTask !== undefined
				? {
						formulateTask: parseNonEmptyString(
							promptsRecord.formulateTask,
							"prompts.formulateTask",
						),
					}
				: {}),
			...(promptsRecord.critiqueHeader !== undefined
				? {
						critiqueHeader: parseNonEmptyString(
							promptsRecord.critiqueHeader,
							"prompts.critiqueHeader",
						),
					}
				: {}),
		};
	}

	return {
		enabled,
		followupFraming,
		midTaskInputTarget,
		formulateTaskWithCritic,
		maxIterations,
		actorLanguage,
		criticLanguage,
		criticModel,
		criticThinkingLevel: criticThinkingRaw,
		criticTools,
		prompts,
	};
}

function extractExplicitPromptOverrides(
	base: ActorCriticConfig,
): Partial<ActorCriticPromptsConfig> {
	const baseDefaults = resolveLocalizedPrompts(base.actorLanguage, base.criticLanguage);
	return {
		...(base.prompts.taskHeader !== baseDefaults.taskHeader
			? { taskHeader: base.prompts.taskHeader }
			: {}),
		...(base.prompts.outputHeader !== baseDefaults.outputHeader
			? { outputHeader: base.prompts.outputHeader }
			: {}),
		...(base.prompts.clarificationHeader !== baseDefaults.clarificationHeader
			? { clarificationHeader: base.prompts.clarificationHeader }
			: {}),
		...(base.prompts.criticTask !== baseDefaults.criticTask
			? { criticTask: base.prompts.criticTask }
			: {}),
		...(base.prompts.userQueryHeader !== baseDefaults.userQueryHeader
			? { userQueryHeader: base.prompts.userQueryHeader }
			: {}),
		...(base.prompts.formulateTask !== baseDefaults.formulateTask
			? { formulateTask: base.prompts.formulateTask }
			: {}),
		...(base.prompts.critiqueHeader !== baseDefaults.critiqueHeader
			? { critiqueHeader: base.prompts.critiqueHeader }
			: {}),
	};
}

export function mergeConfigs(
	base: ActorCriticConfig,
	...layers: readonly (PartialActorCriticConfig | undefined)[]
): ActorCriticConfig {
	let enabled = base.enabled;
	let followupFraming = base.followupFraming;
	let midTaskInputTarget = base.midTaskInputTarget;
	let formulateTaskWithCritic = base.formulateTaskWithCritic;
	let maxIterations = base.maxIterations;
	let actorLanguage = base.actorLanguage;
	let criticLanguage = base.criticLanguage;
	let criticModel = base.criticModel;
	let criticThinkingLevel = base.criticThinkingLevel;
	let criticTools: readonly string[] = [...base.criticTools];
	let promptOverrides: Partial<ActorCriticPromptsConfig> = extractExplicitPromptOverrides(base);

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
			promptOverrides = {
				...promptOverrides,
				...(layer.prompts.taskHeader !== undefined ? { taskHeader: layer.prompts.taskHeader } : {}),
				...(layer.prompts.outputHeader !== undefined
					? { outputHeader: layer.prompts.outputHeader }
					: {}),
				...(layer.prompts.clarificationHeader !== undefined
					? { clarificationHeader: layer.prompts.clarificationHeader }
					: {}),
				...(layer.prompts.criticTask !== undefined ? { criticTask: layer.prompts.criticTask } : {}),
				...(layer.prompts.userQueryHeader !== undefined
					? { userQueryHeader: layer.prompts.userQueryHeader }
					: {}),
				...(layer.prompts.formulateTask !== undefined
					? { formulateTask: layer.prompts.formulateTask }
					: {}),
				...(layer.prompts.critiqueHeader !== undefined
					? { critiqueHeader: layer.prompts.critiqueHeader }
					: {}),
			};
		}
	}

	return {
		enabled,
		followupFraming,
		midTaskInputTarget,
		formulateTaskWithCritic,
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
	return parsePartialConfig(parsed);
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
		description: 'Critic follow-up framing for Actor ("user" or "critique")',
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.midTaskTarget, {
		description: 'Mid-task user message routing target ("critic" or "actor")',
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
		description: `Language preference for Actor (${SUPPORTED_LOCALES.join(", ")})`,
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.criticLanguage, {
		description: `Language preference for Critic (${SUPPORTED_LOCALES.join(", ")})`,
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.criticModel, {
		description: 'Model override for Critic (e.g. "anthropic/claude-sonnet-4-6")',
		type: "string",
	});
	pi.registerFlag(EXTENSION_FLAGS.criticThinking, {
		description: "Thinking level override for Critic",
		type: "string",
	});
}

export function readFlagConfigLayer(pi: ExtensionAPI): PartialActorCriticConfig {
	const enableFlag = pi.getFlag(EXTENSION_FLAGS.enable);
	const disableFlag = pi.getFlag(EXTENSION_FLAGS.disable);
	const enabled = disableFlag === true ? false : enableFlag === true ? true : undefined;

	const framingFlag = pi.getFlag(EXTENSION_FLAGS.followupFraming);
	if (framingFlag !== undefined && !isFollowupFraming(framingFlag)) {
		throw new Error(`Invalid --${EXTENSION_FLAGS.followupFraming}: expected "user" or "critique"`);
	}

	const targetFlag = pi.getFlag(EXTENSION_FLAGS.midTaskTarget);
	if (targetFlag !== undefined && !isMidTaskInputTarget(targetFlag)) {
		throw new Error(`Invalid --${EXTENSION_FLAGS.midTaskTarget}: expected "critic" or "actor"`);
	}

	const formulateFlag = pi.getFlag(EXTENSION_FLAGS.formulateTask);
	const formulateTaskWithCritic = typeof formulateFlag === "boolean" ? formulateFlag : undefined;

	const maxIterFlag = pi.getFlag(EXTENSION_FLAGS.maxIterations);
	let maxIterations: number | undefined;
	if (typeof maxIterFlag === "string") {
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

	const config = mergeConfigs(
		DEFAULT_CONFIG,
		globalLayer,
		projectLayer,
		options.programmatic,
		options.flags,
		options.runtime,
	);

	return { config, warnings };
}
