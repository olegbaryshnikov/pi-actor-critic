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
	getLocaleMessages,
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

/** `user`: follow-ups are transparent user messages. `critique`: labeled `# Agent critique` notes. */
export const FOLLOWUP_FORMATS = ["user", "critique"] as const;
export type FollowupFormat = (typeof FOLLOWUP_FORMATS)[number];

/** Who receives user messages that arrive while the Actor is working. */
export const MID_TASK_RECIPIENTS = ["critic", "actor"] as const;
export type MidTaskInputRecipient = (typeof MID_TASK_RECIPIENTS)[number];

/** Which agent's output is shown in the chat: both, only the Actor, or only the Critic. */
export const DISPLAY_MODES = ["both", "actor", "critic"] as const;
export type DisplayMode = (typeof DISPLAY_MODES)[number];

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export const DEFAULT_CRITIC_TOOLS: readonly string[] = ["read", "bash", "grep", "find", "ls"];

export type ActorCriticPromptsConfig = LocalePromptsSubset;

export type PartialActorCriticPromptsConfig = {
	readonly [K in PromptTemplateKey]?: PromptTemplateSource | undefined;
};

export interface ActorCriticConfig {
	readonly enabled: boolean;
	readonly followupFormat: FollowupFormat;
	readonly midTaskInputRecipient: MidTaskInputRecipient;
	readonly criticFormulatesTask: boolean;
	readonly askBeforeCriticReview: boolean;
	readonly maxCriticRounds: number;
	readonly displayMode: DisplayMode;
	readonly languageRules: boolean;
	readonly actorLanguage: SupportedLocale | undefined;
	readonly criticLanguage: SupportedLocale | undefined;
	readonly criticModel: string | undefined;
	readonly criticThinkingLevel: ThinkingLevel | undefined;
	readonly criticTools: readonly string[];
	readonly prompts: ActorCriticPromptsConfig;
}

/** A configuration layer. `null` clears an inherited value; `undefined` leaves it untouched. */
export interface PartialActorCriticConfig {
	readonly enabled?: boolean | undefined;
	readonly followupFormat?: FollowupFormat | undefined;
	readonly midTaskInputRecipient?: MidTaskInputRecipient | undefined;
	readonly criticFormulatesTask?: boolean | undefined;
	readonly askBeforeCriticReview?: boolean | undefined;
	readonly maxCriticRounds?: number | undefined;
	readonly displayMode?: DisplayMode | undefined;
	readonly languageRules?: boolean | undefined;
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

export const DEFAULT_CONFIG: ActorCriticConfig = {
	enabled: true,
	followupFormat: "user",
	midTaskInputRecipient: "critic",
	criticFormulatesTask: false,
	askBeforeCriticReview: false,
	maxCriticRounds: 10,
	displayMode: "both",
	languageRules: false,
	actorLanguage: undefined,
	criticLanguage: undefined,
	criticModel: undefined,
	criticThinkingLevel: undefined,
	criticTools: DEFAULT_CRITIC_TOOLS,
	prompts: DEFAULT_PROMPTS,
};

/** Old setting names that were renamed; configs using them fail with a pointer to the new name. */
const RENAMED_SETTINGS: Readonly<Record<string, string>> = {
	followupFraming: "followupFormat",
	midTaskInputTarget: "midTaskInputRecipient",
	formulateTaskWithCritic: "criticFormulatesTask",
	criticReviewCheckpoint: "askBeforeCriticReview",
	maxIterations: "maxCriticRounds",
};

export const EXTENSION_FLAGS = {
	enable: "actor-critic",
	disable: "no-actor-critic",
	followupFormat: "followup-format",
	midTaskRecipient: "mid-task-recipient",
	formulateTask: "formulate-task",
	maxCriticRounds: "max-critic-rounds",
	displayMode: "display-mode",
	languageRules: "language-rules",
	actorLanguage: "actor-language",
	criticLanguage: "critic-language",
	criticModel: "critic-model",
	criticThinking: "critic-thinking",
} as const;

export function isFollowupFormat(value: unknown): value is FollowupFormat {
	return typeof value === "string" && (FOLLOWUP_FORMATS as readonly string[]).includes(value);
}

export function isMidTaskInputRecipient(value: unknown): value is MidTaskInputRecipient {
	return typeof value === "string" && (MID_TASK_RECIPIENTS as readonly string[]).includes(value);
}

export function isDisplayMode(value: unknown): value is DisplayMode {
	return typeof value === "string" && (DISPLAY_MODES as readonly string[]).includes(value);
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export interface ParsePartialConfigOptions {
	readonly baseDir?: string | undefined;
	readonly allowTemplateFiles?: boolean | undefined;
}

type RawRecord = Readonly<Record<string, unknown>>;

function isPlainRecord(value: unknown): value is RawRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBoolean(value: unknown, key: string): boolean {
	if (typeof value !== "boolean") {
		throw new Error(`Invalid "${key}": expected boolean`);
	}
	return value;
}

function parseEnum<T extends string>(allowed: readonly T[]): (value: unknown, key: string) => T {
	return (value, key) => {
		if (typeof value !== "string" || !allowed.some((item) => item === value)) {
			throw new Error(`Invalid "${key}": expected one of ${allowed.join(", ")}`);
		}
		return value as T;
	};
}

function parseNonNegativeInt(value: unknown, key: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new Error(`Invalid "${key}": expected non-negative integer`);
	}
	return value;
}

function parseNonEmptyString(value: unknown, key: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`Invalid "${key}": expected non-empty string`);
	}
	return value.trim();
}

function parseLanguage(value: unknown, key: string): SupportedLocale | null {
	return value === null ? null : resolveLocale(value, key);
}

function parseStringArray(value: unknown, key: string): readonly string[] {
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
		throw new Error(`Invalid "${key}": expected array of strings`);
	}
	return value.map((item) => item.trim()).filter((item) => item.length > 0);
}

function parsePromptsLayer(
	raw: unknown,
	options: ResolveTemplateSourceOptions | undefined,
): ResolvedPromptOverrides {
	if (!isPlainRecord(raw)) {
		throw new Error('Invalid "prompts": expected object');
	}
	const resolved: Partial<Record<PromptTemplateKey, string>> = {};
	for (const [key, rawValue] of Object.entries(raw)) {
		if (!Object.hasOwn(PROMPT_PLACEHOLDERS, key)) {
			throw new Error(`Unknown prompt key "prompts.${key}"`);
		}
		const templateKey = key as PromptTemplateKey;
		if (rawValue !== undefined) {
			resolved[templateKey] = resolvePromptTemplateSource(templateKey, rawValue, options);
		}
	}
	return resolved;
}

/** Keep only the keys whose value is not `undefined`. */
function definedOnly<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(
		Object.entries(value).filter(([, entry]) => entry !== undefined),
	) as Partial<T>;
}

/** Parse one raw JSON object into a configuration layer. Throws on the first invalid field. */
export function parsePartialConfig(
	raw: unknown,
	options?: ParsePartialConfigOptions,
): PartialActorCriticConfig {
	if (!isPlainRecord(raw)) {
		throw new Error("Configuration root must be a JSON object");
	}
	for (const [oldKey, newKey] of Object.entries(RENAMED_SETTINGS)) {
		if (Object.hasOwn(raw, oldKey)) {
			throw new Error(`Setting "${oldKey}" was renamed to "${newKey}"`);
		}
	}

	const optional = <T>(key: string, parse: (value: unknown, key: string) => T): T | undefined =>
		raw[key] === undefined ? undefined : parse(raw[key], key);

	return {
		enabled: optional("enabled", parseBoolean),
		followupFormat: optional("followupFormat", parseEnum(FOLLOWUP_FORMATS)),
		midTaskInputRecipient: optional("midTaskInputRecipient", parseEnum(MID_TASK_RECIPIENTS)),
		criticFormulatesTask: optional("criticFormulatesTask", parseBoolean),
		askBeforeCriticReview: optional("askBeforeCriticReview", parseBoolean),
		maxCriticRounds: optional("maxCriticRounds", parseNonNegativeInt),
		displayMode: optional("displayMode", parseEnum(DISPLAY_MODES)),
		languageRules: optional("languageRules", parseBoolean),
		actorLanguage: optional("actorLanguage", parseLanguage),
		criticLanguage: optional("criticLanguage", parseLanguage),
		criticModel: optional("criticModel", (value, key) =>
			value === null ? null : parseNonEmptyString(value, key),
		),
		criticThinkingLevel: optional("criticThinkingLevel", parseEnum(THINKING_LEVELS)),
		criticTools: optional("criticTools", parseStringArray),
		prompts:
			raw["prompts"] === undefined
				? undefined
				: parsePromptsLayer(raw["prompts"], {
						baseDir: options?.baseDir,
						allowFiles: options?.allowTemplateFiles,
					}),
	};
}

/** Explicit `prompts.*` overrides present in a config (values differing from the locale defaults). */
function extractExplicitPromptOverrides(base: ActorCriticConfig): ResolvedPromptOverrides {
	const registered = getExplicitPromptOverrides(base.prompts);
	const localeDefaults = resolveLocalizedPrompts(base.actorLanguage, base.criticLanguage);
	const merged: Partial<Record<PromptTemplateKey, string>> = { ...registered };
	for (const key of Object.keys(PROMPT_PLACEHOLDERS) as PromptTemplateKey[]) {
		const current = base.prompts[key];
		if (merged[key] === undefined && current !== undefined && current !== localeDefaults[key]) {
			merged[key] = current;
		}
	}
	return merged;
}

/** `null` clears the language, `undefined` keeps the current value, anything else is resolved. */
function resolveLanguageField(
	next: string | null | undefined,
	key: string,
	current: SupportedLocale | undefined,
): SupportedLocale | undefined {
	if (next === undefined) {
		return current;
	}
	return next === null ? undefined : resolveLocale(next, key);
}

/** `null` clears the model override, `undefined` keeps the current value. */
function resolveModelField(
	next: string | null | undefined,
	current: string | undefined,
): string | undefined {
	if (next === undefined) {
		return current;
	}
	return next === null ? undefined : parseNonEmptyString(next, "criticModel");
}

/**
 * Explicit language rules for both agents. Each agent writes to the user in its own
 * language and to the other agent in that agent's language.
 */
function buildLanguageRuleOverrides(
	actorLanguage: SupportedLocale | undefined,
	criticLanguage: SupportedLocale | undefined,
): ResolvedPromptOverrides {
	const actorLabel = getLocaleMessages(actorLanguage).languageLabel;
	const criticLabel = getLocaleMessages(criticLanguage).languageLabel;
	return {
		actorLanguageInstruction: `Language rules: write all messages to the user in ${actorLabel}; write all messages to the Critic in ${criticLabel}.`,
		criticLanguageInstruction: `Language rules: write all messages to the user in ${criticLabel}; write all messages to the Actor in ${actorLabel}.`,
	};
}

/** Merge layers in precedence order (later wins) and resolve localized prompts. */
export function mergeConfigs(
	base: ActorCriticConfig,
	...layers: readonly (PartialActorCriticConfig | undefined)[]
): ActorCriticConfig {
	const { prompts: _basePrompts, ...baseSettings } = base;
	let settings: Omit<ActorCriticConfig, "prompts"> = baseSettings;
	let promptOverrides: ResolvedPromptOverrides = extractExplicitPromptOverrides(base);

	for (const layer of layers) {
		if (layer === undefined) {
			continue;
		}
		const { prompts, actorLanguage, criticLanguage, criticModel, ...scalars } = layer;
		settings = Object.assign({}, settings, definedOnly(scalars), {
			actorLanguage: resolveLanguageField(actorLanguage, "actorLanguage", settings.actorLanguage),
			criticLanguage: resolveLanguageField(
				criticLanguage,
				"criticLanguage",
				settings.criticLanguage,
			),
			criticModel: resolveModelField(criticModel, settings.criticModel),
		});
		if (prompts !== undefined) {
			promptOverrides = { ...promptOverrides, ...parsePromptsLayer(prompts, undefined) };
		}
	}

	const languageRuleOverrides =
		settings.languageRules &&
		(settings.actorLanguage !== undefined || settings.criticLanguage !== undefined)
			? buildLanguageRuleOverrides(settings.actorLanguage, settings.criticLanguage)
			: {};

	return {
		...settings,
		criticTools: [...settings.criticTools],
		prompts: resolveLocalizedPrompts(settings.actorLanguage, settings.criticLanguage, {
			...languageRuleOverrides,
			...promptOverrides,
		}),
	};
}

export function readConfigFileIfExists(filePath: string): PartialActorCriticConfig | undefined {
	if (!existsSync(filePath)) {
		return undefined;
	}
	const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
	return parsePartialConfig(parsed, { baseDir: dirname(filePath), allowTemplateFiles: true });
}

export function registerExtensionFlags(pi: ExtensionAPI): void {
	const flags: readonly [string, string, "boolean" | "string"][] = [
		[EXTENSION_FLAGS.enable, "Enable the Actor-Critic loop", "boolean"],
		[EXTENSION_FLAGS.disable, "Disable the Actor-Critic loop", "boolean"],
		[
			EXTENSION_FLAGS.followupFormat,
			"Critic follow-up format for Actor (user | critique)",
			"string",
		],
		[
			EXTENSION_FLAGS.midTaskRecipient,
			"Recipient of mid-task user input (critic | actor)",
			"string",
		],
		[
			EXTENSION_FLAGS.formulateTask,
			"Have Critic formulate Actor's initial task from user query",
			"boolean",
		],
		[
			EXTENSION_FLAGS.maxCriticRounds,
			"Maximum Critic follow-up rounds per task (0 = unlimited)",
			"string",
		],
		[EXTENSION_FLAGS.displayMode, "Which agent output to show (both | actor | critic)", "string"],
		[
			EXTENSION_FLAGS.languageRules,
			"Add explicit per-recipient language rules to both agents",
			"boolean",
		],
		[
			EXTENSION_FLAGS.actorLanguage,
			"Actor language (en, ru, zh-CN, es, pt, fr, de, ja, ko, ar, hi)",
			"string",
		],
		[
			EXTENSION_FLAGS.criticLanguage,
			"Critic language (en, ru, zh-CN, es, pt, fr, de, ja, ko, ar, hi)",
			"string",
		],
		[EXTENSION_FLAGS.criticModel, "Model override for Critic (provider/model-id)", "string"],
		[
			EXTENSION_FLAGS.criticThinking,
			"Thinking level override for Critic (off|minimal|low|medium|high|xhigh|max)",
			"string",
		],
	];
	for (const [name, description, type] of flags) {
		pi.registerFlag(name, { description, type });
	}
}

function readStringFlag(pi: ExtensionAPI, name: string): string | undefined {
	const value = pi.getFlag(name);
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`Invalid --${name}: expected a value`);
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Build the configuration layer from CLI flags. Invalid values throw. */
export function readFlagConfigLayer(pi: ExtensionAPI): PartialActorCriticConfig {
	const enabled =
		pi.getFlag(EXTENSION_FLAGS.disable) === true
			? false
			: pi.getFlag(EXTENSION_FLAGS.enable) === true
				? true
				: undefined;

	const flagValue = <T>(name: string, parse: (value: string, flag: string) => T): T | undefined => {
		const raw = readStringFlag(pi, name);
		return raw === undefined ? undefined : parse(raw, `--${name}`);
	};

	const formulate = pi.getFlag(EXTENSION_FLAGS.formulateTask) === true ? true : undefined;
	const languageRules = pi.getFlag(EXTENSION_FLAGS.languageRules) === true ? true : undefined;

	return {
		enabled,
		followupFormat: flagValue(EXTENSION_FLAGS.followupFormat, parseEnum(FOLLOWUP_FORMATS)),
		midTaskInputRecipient: flagValue(
			EXTENSION_FLAGS.midTaskRecipient,
			parseEnum(MID_TASK_RECIPIENTS),
		),
		criticFormulatesTask: formulate,
		maxCriticRounds: flagValue(EXTENSION_FLAGS.maxCriticRounds, (value, flag) =>
			parseNonNegativeInt(Number(value), flag),
		),
		displayMode: flagValue(EXTENSION_FLAGS.displayMode, parseEnum(DISPLAY_MODES)),
		languageRules,
		actorLanguage: flagValue(EXTENSION_FLAGS.actorLanguage, (value, flag) =>
			resolveLocale(value, flag),
		),
		criticLanguage: flagValue(EXTENSION_FLAGS.criticLanguage, (value, flag) =>
			resolveLocale(value, flag),
		),
		criticModel: readStringFlag(pi, EXTENSION_FLAGS.criticModel),
		criticThinkingLevel: flagValue(EXTENSION_FLAGS.criticThinking, parseEnum(THINKING_LEVELS)),
	};
}

export interface LoadConfigOptions {
	readonly cwd: string;
	readonly isProjectTrusted: boolean;
	readonly agentDir?: string | undefined;
	readonly programmatic?: unknown;
	readonly flags?: PartialActorCriticConfig | undefined;
	readonly runtime?: PartialActorCriticConfig | undefined;
}

export interface LoadConfigResult {
	readonly config: ActorCriticConfig;
	readonly warnings: readonly string[];
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Load global, trusted-project, programmatic, flag, and runtime layers into one config. */
export function loadEffectiveConfig(options: LoadConfigOptions): LoadConfigResult {
	const warnings: string[] = [];
	const globalPath = join(options.agentDir ?? getAgentDir(), CONFIG_FILE_NAME);
	const projectPath = join(options.cwd, CONFIG_DIR_NAME, CONFIG_FILE_NAME);

	const loadFile = (path: string): PartialActorCriticConfig | undefined => {
		try {
			return readConfigFileIfExists(path);
		} catch (error) {
			warnings.push(`Failed to load ${path}: ${describeError(error)}`);
			return undefined;
		}
	};

	const globalLayer = loadFile(globalPath);
	const projectLayer = options.isProjectTrusted ? loadFile(projectPath) : undefined;

	let programmaticLayer: PartialActorCriticConfig | undefined;
	if (options.programmatic !== undefined) {
		try {
			programmaticLayer = parsePartialConfig(options.programmatic, {
				baseDir: options.isProjectTrusted ? options.cwd : undefined,
				allowTemplateFiles: true,
			});
		} catch (error) {
			warnings.push(`Invalid programmatic actor-critic config: ${describeError(error)}`);
		}
	}

	const config = mergeConfigs(
		DEFAULT_CONFIG,
		globalLayer,
		projectLayer,
		programmaticLayer,
		options.flags,
		options.runtime,
	);
	return { config, warnings };
}
