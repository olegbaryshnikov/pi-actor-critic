import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	Container,
	type TUI,
	Text,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Settings } from "./config.ts";
import { Feed, type FeedItem, formatDuration, formatItem } from "./core/feed.ts";

export const LOG_ENTRY = "actor-critic-log";
export const REVIEW_ENTRY = "actor-critic-review";
export const COMPLETION_ENTRY = "actor-critic-completion";
export const CRITIQUE_MESSAGE = "actor-critic-critique";

const STATUS_KEY = "actor-critic";
const PANEL_KEY = "actor-critic-panel";
const REDRAW_KEY = "actor-critic-redraw";
const PANEL_LINES = 12;
const DRAFT_TAIL = 4000;
const HIDDEN_FOLLOWUP = "↻ Critic follow-up";

/** What the Critic wrote and ran during one turn. */
export interface LogEntry {
	readonly title: string;
	readonly duration: string;
	readonly items: readonly FeedItem[];
	/** Text sent to the Actor, "" if none. */
	readonly followup: string;
}

export interface ReviewEntry {
	readonly review: string;
	/** The round it belongs to; 0 while planning. */
	readonly iteration: number;
}

export interface CompletionEntry {
	readonly message: string;
}

export interface CritiqueDetails {
	readonly iteration: number;
}

/** Live view above the editor while the Critic works. */
class CriticPanel implements Component {
	readonly #title: string;
	readonly #feed: Feed;
	readonly #theme: Theme;
	readonly #clock: NodeJS.Timeout;

	constructor(tui: TUI, theme: Theme, title: string, feed: Feed) {
		this.#title = title;
		this.#feed = feed;
		this.#theme = theme;
		this.#clock = setInterval(() => tui.requestRender(), 1000);
	}

	dispose(): void {
		clearInterval(this.#clock);
	}

	invalidate(): void {}

	render(width: number): string[] {
		const title = this.#theme.fg("accent", `[${this.#title} · ${this.#feed.status()}]`);
		const hint = this.#theme.fg("dim", " esc to stop");
		const body = [
			...this.#feed.items.slice(-PANEL_LINES).map(formatItem),
			this.#feed.draft.slice(-DRAFT_TAIL).trim(),
		]
			.filter((text) => text !== "")
			.flatMap((text) => wrapTextWithAnsi(text, Math.max(1, width - 2)));
		return [title + hint, ...body.slice(-PANEL_LINES).map((line) => ` ${line}`)].map((line) =>
			truncateToWidth(line, width),
		);
	}
}

function criticBox(theme: Theme, label: string, body: string, padding = 1): Box {
	const box = new Box(padding, 1, (text) => theme.bg("customMessageBg", text));
	box.addChild(new Text(`${theme.fg("accent", `[${label}]`)}\n${body}`, 0, 0));
	return box;
}

function toolSummary(items: readonly FeedItem[], hint: string): string {
	const tools = items.filter((item) => item.kind === "tool");
	const failures = tools.filter(({ status }) => status === "failed").length;
	const count = `${tools.length} tool ${tools.length === 1 ? "call" : "calls"}`;
	return tools.length === 0
		? ""
		: `${count}${failures > 0 ? `, ${failures} failed` : ""} (${hint})`;
}

/**
 * Everything the user sees. The session always stores the full record; the `show` setting only
 * decides what is drawn.
 */
export class View {
	readonly #pi: ExtensionAPI;
	readonly #settings: () => Settings;
	/** Follow-ups sent as user messages, so that `show: "actor"` can fold them. */
	readonly #followups = new Set<string>();

	constructor(pi: ExtensionAPI, settings: () => Settings) {
		this.#pi = pi;
		this.#settings = settings;
		this.#registerCriticOutput();
		this.#registerActorFilter();
	}

	get #isCriticHidden(): boolean {
		return this.#settings().show === "actor";
	}

	get #isActorHidden(): boolean {
		return this.#settings().enabled && this.#settings().show === "critic";
	}

	#registerCriticOutput(): void {
		this.#pi.registerEntryRenderer<LogEntry>(LOG_ENTRY, ({ data }, options, theme) => {
			if (data === undefined || this.#isCriticHidden) {
				return undefined;
			}
			const hint = options.keyHint("app.tools.expand", "to expand");
			const texts = data.items.filter((item) => options.expanded || item.kind !== "tool");
			const lines = [
				...texts.map(formatItem),
				options.expanded ? "" : toolSummary(data.items, hint),
			].filter((line) => line !== "");
			return lines.length === 0
				? undefined
				: criticBox(theme, `${data.title} · ${data.duration}`, lines.join("\n"));
		});
		this.#pi.registerEntryRenderer<ReviewEntry>(REVIEW_ENTRY, ({ data }, _options, theme) =>
			data === undefined || this.#isCriticHidden
				? undefined
				: criticBox(
						theme,
						data.iteration === 0 ? "Critic plan" : `Critic review #${data.iteration}`,
						data.review,
					),
		);
		this.#pi.registerEntryRenderer<CompletionEntry>(
			COMPLETION_ENTRY,
			({ data }, _options, theme) =>
				data === undefined || this.#isCriticHidden
					? undefined
					: criticBox(theme, "Critic", data.message),
		);
		this.#pi.registerMessageRenderer<CritiqueDetails>(
			CRITIQUE_MESSAGE,
			({ content, details }, { outputPad }, theme) => {
				if (this.#isCriticHidden) {
					return new Text(theme.fg("dim", HIDDEN_FOLLOWUP), outputPad, 0);
				}
				const body = typeof content === "string" ? content : "";
				return criticBox(theme, `Critic #${details?.iteration ?? 1}`, body, outputPad);
			},
		);
	}

	#registerActorFilter(): void {
		this.#pi.registerMarkdownTransformer((markdown, { messageType }) => {
			if (messageType === "user") {
				return this.#isCriticHidden && this.#followups.has(markdown.trim())
					? HIDDEN_FOLLOWUP
					: markdown;
			}
			return this.#isActorHidden ? "" : markdown;
		});
		this.#pi.registerToolRenderer((_tool, next) =>
			this.#isActorHidden
				? {
						renderShell: "self",
						renderCall: () => new Container(),
						renderResult: () => new Container(),
					}
				: next(),
		);
	}

	/** Recalls the follow-ups of a resumed session. */
	restore(logs: readonly LogEntry[]): void {
		this.#followups.clear();
		for (const { followup } of logs) {
			this.#followups.add(followup.trim());
		}
	}

	/** Starts the live panel and returns the feed that drives it. */
	openCritic(ctx: ExtensionContext, title: string): Feed {
		let tui: TUI | undefined;
		const feed = new Feed(() => tui?.requestRender());
		if (ctx.mode === "tui" && !this.#isCriticHidden) {
			ctx.ui.setWidget(PANEL_KEY, (screen, theme) => {
				tui = screen;
				return new CriticPanel(screen, theme, title, feed);
			});
		}
		return feed;
	}

	/** Replaces the live panel with a permanent entry in the transcript. */
	closeCritic(ctx: ExtensionContext, title: string, feed: Feed, followup: string): void {
		if (ctx.mode === "tui") {
			ctx.ui.setWidget(PANEL_KEY, undefined);
		}
		this.#followups.add(followup.trim());
		if (feed.items.length > 0 || followup !== "") {
			const duration = formatDuration(Date.now() - feed.startedAt);
			this.#pi.appendEntry<LogEntry>(LOG_ENTRY, { title, duration, items: feed.items, followup });
		}
	}

	review(ctx: ExtensionContext, review: string, iteration: number): void {
		if (review !== "") {
			this.#pi.appendEntry<ReviewEntry>(REVIEW_ENTRY, { review, iteration });
			this.#announce(ctx, "Critic review", review);
		}
	}

	completion(ctx: ExtensionContext, message: string): void {
		this.#pi.appendEntry<CompletionEntry>(COMPLETION_ENTRY, { message });
		this.#announce(ctx, "Critic", message);
	}

	/** Modes without a transcript view still get the Critic's final words. */
	#announce(ctx: ExtensionContext, label: string, text: string): void {
		if (this.#isCriticHidden || ctx.mode === "tui") {
			return;
		}
		if (ctx.hasUI) {
			ctx.ui.notify(text, "info");
		} else if (ctx.mode === "print") {
			console.error(`[${label}] ${text}`);
		}
	}

	/** Shows a message to the user in every mode that has a place for it. */
	report(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
		if (ctx.hasUI) {
			ctx.ui.notify(message, level);
		} else {
			console.error(level === "info" ? message : `[actor-critic] ${message}`);
		}
	}

	/** Footer line: who is working now. `undefined` removes it. */
	status(ctx: ExtensionContext, text: string | undefined, isActive: boolean): void {
		if (ctx.hasUI) {
			const line = text === undefined ? undefined : `⇄ ${text}`;
			ctx.ui.setStatus(
				STATUS_KEY,
				line === undefined ? undefined : ctx.ui.theme.fg(isActive ? "accent" : "muted", line),
			);
		}
	}

	/** Draws the transcript again after `show` changed. */
	redraw(ctx: ExtensionContext): void {
		if (ctx.mode === "tui") {
			ctx.ui.setWidget(REDRAW_KEY, (tui) => {
				tui.invalidate();
				tui.requestRender();
				return new Container();
			});
			ctx.ui.setWidget(REDRAW_KEY, undefined);
		}
	}
}
