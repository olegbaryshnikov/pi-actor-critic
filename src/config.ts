import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { messageOf } from "./core/decision.ts";
import { type PromptKey, promptsSetting } from "./core/prompts.ts";
import {
	type Layer,
	type Table,
	type Values,
	choice,
	flag,
	language,
	mergeLayers,
	names,
	parseLayer,
	readLayer,
	text,
	wholeNumber,
} from "./core/settings.ts";

export const CONFIG_FILE_NAME = "actor-critic.json";

/** Settings that a CLI flag or `/actor-critic` may also change. */
export const SESSION_SETTINGS = {
	enabled: flag(true, "Run the Critic after the Actor"),
	show: choice(["both", "actor", "critic"], "both", "Whose output to show"),
	maxRounds: wholeNumber(10, "Critic follow-ups per task, 0 = no limit"),
	followupAs: choice(["user", "critique"], "user", "How a Critic follow-up reaches the Actor"),
	midTaskInput: choice(["critic", "actor"], "critic", "Who gets what you type during a task"),
	criticFirst: flag(false, "Critic turns your request into the Actor's first task"),
	askBeforeReview: flag(false, "Ask you for a note before every review"),
	actorLanguage: language("Actor language"),
	criticLanguage: language("Critic language"),
	bilingual: flag(false, "Agents use their own language for you, the other's for each other"),
	criticModel: text("Critic model, default: the Actor's", "provider/model"),
	criticThinking: choice(
		["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		undefined,
		"Critic thinking level, default: the Actor's",
	),
	criticTools: names(["read", "bash", "grep", "find", "ls"], "Tools the Critic may use"),
} satisfies Table;

export const SETTINGS = {
	...SESSION_SETTINGS,
	prompts: promptsSetting("Replacements for the built-in prompts"),
} satisfies Table;

export type Settings = Values<typeof SETTINGS>;
export type SessionLayer = Layer<typeof SESSION_SETTINGS>;

/** The JSON shape of a config file, also accepted by `createActorCriticExtension({ config })`. */
export type ConfigFile = Omit<SessionLayer, "actorLanguage" | "criticLanguage"> & {
	readonly actorLanguage?: string | null | undefined;
	readonly criticLanguage?: string | null | undefined;
	readonly prompts?: { readonly [K in PromptKey]?: string | { readonly file: string } } | undefined;
};

function flagName(setting: string): string {
	return setting.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** `--actor-critic`, `--no-actor-critic`, and one flag per setting: `maxRounds` is `--max-rounds`. */
export function registerFlags(pi: ExtensionAPI): void {
	const { enabled, ...others } = SESSION_SETTINGS;
	pi.registerFlag("actor-critic", { description: enabled.about, type: "boolean" });
	pi.registerFlag("no-actor-critic", { description: "Turn the Critic off", type: "boolean" });
	for (const [name, setting] of Object.entries(others)) {
		const isSwitch = typeof setting.fallback === "boolean";
		pi.registerFlag(flagName(name), {
			description: isSwitch ? setting.about : `${setting.about} (${setting.values})`,
			type: isSwitch ? "boolean" : "string",
		});
	}
}

function readFlags(pi: ExtensionAPI): SessionLayer {
	const raw: Record<string, unknown> = {};
	if (pi.getFlag("actor-critic") === true) {
		raw["enabled"] = true;
	}
	if (pi.getFlag("no-actor-critic") === true) {
		raw["enabled"] = false;
	}
	for (const [name, setting] of Object.entries(SESSION_SETTINGS)) {
		const value = name === "enabled" ? undefined : pi.getFlag(flagName(name));
		if (value === true) {
			raw[name] = true;
		} else if (typeof value === "string") {
			raw[name] = setting.fromText(value.trim());
		}
	}
	return parseLayer(SESSION_SETTINGS, raw);
}

export interface SettingsSources {
	readonly pi: ExtensionAPI;
	readonly cwd: string;
	readonly isTrusted: boolean;
	readonly agentDir: string | undefined;
	readonly code: ConfigFile | undefined;
	readonly session: SessionLayer;
}

export interface LoadedSettings {
	readonly settings: Settings;
	/** Sources that were ignored, and why. */
	readonly problems: readonly string[];
}

/** Later sources win: global file, trusted project file, code, flags, session commands. */
export function loadSettings(sources: SettingsSources): LoadedSettings {
	const { pi, cwd, isTrusted, agentDir, code, session } = sources;
	const problems: string[] = [];
	const attempt = <T>(source: string, read: () => T): T | undefined => {
		try {
			return read();
		} catch (error) {
			problems.push(`Ignored ${source}: ${messageOf(error)}`);
			return undefined;
		}
	};
	const globalPath = join(agentDir ?? getAgentDir(), CONFIG_FILE_NAME);
	const projectPath = join(cwd, ".pi", CONFIG_FILE_NAME);
	const settings = mergeLayers<typeof SETTINGS>(SETTINGS, [
		attempt(globalPath, () => readLayer(SETTINGS, globalPath)),
		isTrusted ? attempt(projectPath, () => readLayer(SETTINGS, projectPath)) : undefined,
		attempt("the config passed in code", () =>
			parseLayer(SETTINGS, code ?? {}, isTrusted ? cwd : undefined),
		),
		attempt("command-line flags", () => readFlags(pi)),
		session,
	]);
	return { settings, problems };
}
