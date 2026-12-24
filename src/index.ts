import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { SESSION_SETTINGS, registerFlags } from "./config.ts";
import { isBlank, messageOf } from "./core/decision.ts";
import { type ActorCriticOptions, Loop } from "./loop.ts";

export type { ConfigFile } from "./config.ts";
export type { ActorCriticOptions } from "./loop.ts";

const COMPLETIONS: readonly string[] = [
	...["status", "on", "off", "reset"],
	...Object.entries(SESSION_SETTINGS).flatMap(([name, { values }]) =>
		values.includes("|") ? values.split("|").map((value) => `${name} ${value}`) : [`${name} `],
	),
];

/** Runs `/actor-critic <args>` and returns the text to show. */
function runCommand(loop: Loop, ctx: ExtensionCommandContext, args: string): string {
	const [name = "", ...rest] = args.trim().split(/\s+/);
	const value = rest.join(" ");
	switch (name) {
		case "":
		case "status":
			return loop.describe();
		case "reset":
			loop.reset(ctx);
			return "Actor-Critic was reset.";
		case "on":
		case "off":
			loop.change(ctx, "enabled", name);
			return `Actor-Critic is ${name}.`;
		default:
			loop.change(ctx, name, value);
			return `Actor-Critic: ${name} ${value}`;
	}
}

export function createActorCriticExtension(options: ActorCriticOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		registerFlags(pi);
		const loop = new Loop(pi, options);

		pi.registerCommand("actor-critic", {
			description:
				"Show or change Actor-Critic settings: status, on, off, reset, <setting> <value>",
			getArgumentCompletions: (prefix) => {
				const matches = COMPLETIONS.filter((item) => item.startsWith(prefix));
				return matches.length === 0 ? null : matches.map((value) => ({ value, label: value }));
			},
			handler: async (args, ctx) => {
				try {
					loop.report(ctx, runCommand(loop, ctx, args), "info");
				} catch (error) {
					loop.report(ctx, messageOf(error), "warning");
				}
			},
		});
		pi.registerCommand("critic", {
			description: "Send a note to the Critic only",
			handler: async (args, ctx) => {
				if (isBlank(args)) {
					loop.report(ctx, "Usage: /critic <note>", "warning");
					return;
				}
				await loop.addNote(ctx, { text: args, images: [] });
				loop.report(ctx, "Sent to the Critic.", "info");
			},
		});

		pi.on("session_start", (_event, ctx) => loop.start(ctx));
		pi.on("session_shutdown", () => loop.dispose());
		pi.on("input", (event, ctx) => loop.onInput(event, ctx));
		pi.on("before_agent_start", (_event, ctx) => loop.onActorStart(ctx));
		pi.on("agent_before_settle", (event, ctx) => loop.onActorDone(event, ctx));
		pi.on("agent_settled", (event, ctx) => loop.onActorIdle(event, ctx));
	};
}

export default createActorCriticExtension();
