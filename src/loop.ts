import type {
	AgentBeforeSettleEvent,
	AgentSettledEvent,
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	InputEventResult,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import {
	type ConfigFile,
	SESSION_SETTINGS,
	SETTINGS,
	type SessionLayer,
	type Settings,
	loadSettings,
} from "./config.ts";
import { type Decision, failed, isBlank, isLimitReached, messageOf } from "./core/decision.ts";
import {
	type Prompts,
	actorPrompt,
	critiquePrompt,
	finishedMessage,
	firstReviewPrompt,
	notesPrompt,
	planPrompt,
	resolvePrompts,
	reviewPrompt,
} from "./core/prompts.ts";
import {
	describeValues,
	isRecord,
	mergeLayers,
	parseCommand,
	parseLayer,
} from "./core/settings.ts";
import { Critic, type CriticInput } from "./critic.ts";
import { actorOutput } from "./transcript.ts";
import { CRITIQUE_MESSAGE, type CritiqueDetails, LOG_ENTRY, type LogEntry, View } from "./view.ts";

export const STATE_ENTRY = "actor-critic-state";

/** Extra Critic turns for notes that arrive while it reviews. Only a flood of input reaches this. */
const MAX_NOTE_PASSES = 4;

const OUTCOMES = ["finished", "inconclusive", "error", "max_rounds"] as const;
type Outcome = (typeof OUTCOMES)[number];
type Followup = Extract<Decision, { kind: "followup" }>;

const CONTINUE: InputEventResult = { action: "continue" };
const HANDLED: InputEventResult = { action: "handled" };

export interface ActorCriticOptions {
	readonly config?: ConfigFile | undefined;
	readonly agentDir?: string | undefined;
	readonly modelRuntime?: ModelRuntime | undefined;
}

/** The task being worked on. Work that finishes after the task was replaced or cancelled is dropped. */
interface Task {
	/** Follow-ups sent to the Actor so far. */
	round: number;
	/** Session position where the Actor's current turn began. */
	startLeaf: string | null;
	/** The user's request until the Critic has seen it. */
	request: CriticInput | undefined;
	/** Follow-up to send as soon as the Actor's session is idle. */
	next: Followup | undefined;
	/** Closes an open "anything to add?" question when the task is cancelled. */
	readonly dialog: AbortController;
}

/** Saved in the session file, so a resumed session continues where it stopped. */
interface SavedState {
	readonly criticSessionFile?: string | undefined;
	readonly firstDialogCompleted: boolean;
	readonly criticDialogStarted: boolean;
	readonly lastOutcome?: Outcome | undefined;
	readonly lastError?: string | undefined;
	readonly runtimeOverrides?: unknown;
}

function readSavedState(data: unknown): SavedState | undefined {
	if (!isRecord(data)) {
		return undefined;
	}
	const { criticSessionFile, criticDialogStarted, lastError } = data;
	const firstDialogCompleted = data["firstDialogCompleted"] === true;
	return {
		criticSessionFile: typeof criticSessionFile === "string" ? criticSessionFile : undefined,
		firstDialogCompleted,
		criticDialogStarted:
			typeof criticDialogStarted === "boolean" ? criticDialogStarted : firstDialogCompleted,
		lastOutcome: OUTCOMES.find((outcome) => outcome === data["lastOutcome"]),
		lastError: typeof lastError === "string" ? lastError : undefined,
		runtimeOverrides: data["runtimeOverrides"],
	};
}

/**
 * The Actor-Critic loop:
 * request → (Critic plans) → Actor works → Critic reviews → follow-up to the Actor, or done.
 */
export class Loop {
	readonly #pi: ExtensionAPI;
	readonly #options: ActorCriticOptions;
	readonly #critic: Critic;
	readonly #view: View;
	#settings: Settings = mergeLayers(SETTINGS, []);
	#prompts: Prompts = resolvePrompts(this.#settings);
	/** Settings changed with `/actor-critic` in this session. */
	#changes: SessionLayer = {};
	#isReady = false;
	#isFirstActorPrompt = true;
	#task: Task | undefined;
	/** Notes for the Critic that it has not seen yet. */
	#notes: CriticInput[] = [];
	/** Follow-ups sent as user messages that will come back as input events. */
	#ownMessages = 0;
	#lastOutcome: Outcome | undefined;
	#lastError: string | undefined;

	constructor(pi: ExtensionAPI, options: ActorCriticOptions) {
		this.#pi = pi;
		this.#options = options;
		this.#critic = new Critic({
			modelRuntime: options.modelRuntime,
			agentDir: options.agentDir,
			onUsage: (record) => pi.appendUsage(record),
		});
		this.#view = new View(pi, () => this.#settings);
	}

	/** Loads settings and the saved state of the current session. */
	start(ctx: ExtensionContext): void {
		const entries = ctx.sessionManager.getBranch();
		const saved = entries
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === STATE_ENTRY
					? [readSavedState(entry.data)]
					: [],
			)
			.findLast((state) => state !== undefined);
		const hasUserMessage = entries.some(
			(entry) => entry.type === "message" && entry.message.role === "user",
		);
		this.#cancel();
		this.#isReady = true;
		this.#ownMessages = 0;
		this.#isFirstActorPrompt = saved === undefined ? !hasUserMessage : !saved.firstDialogCompleted;
		this.#lastOutcome = saved?.lastOutcome;
		this.#lastError = saved?.lastError;
		this.#critic.restore(saved?.criticSessionFile, saved?.criticDialogStarted === true);
		this.#view.restore(
			entries.flatMap((entry) =>
				entry.type === "custom" && entry.customType === LOG_ENTRY ? [entry.data as LogEntry] : [],
			),
		);
		const problems: string[] = [];
		try {
			this.#changes = parseLayer(SESSION_SETTINGS, saved?.runtimeOverrides ?? {});
		} catch (error) {
			this.#changes = {};
			problems.push(`Ignored settings saved in this session: ${messageOf(error)}`);
		}
		for (const problem of [...problems, ...this.#loadSettings(ctx)]) {
			this.#view.report(ctx, problem, "warning");
		}
		this.#showStatus(ctx);
	}

	dispose(): void {
		this.#cancel();
		this.#isReady = false;
		this.#critic.dispose();
	}

	report(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
		this.#view.report(ctx, message, level);
	}

	/** Text of `/actor-critic status`. */
	describe(): string {
		const session = this.#critic.hasStarted ? "in memory" : "not started";
		return [
			describeValues(this.#settings),
			`task: ${this.#task === undefined ? "none" : `running, round ${this.#task.round + 1}`}`,
			`criticSession: ${this.#critic.sessionFile ?? session}`,
			`lastOutcome: ${this.#lastOutcome ?? "none"}`,
			...(this.#lastError === undefined ? [] : [`lastError: ${this.#lastError}`]),
		].join("\n");
	}

	/** Changes one setting for this session. Throws a usage message when the input is wrong. */
	change(ctx: ExtensionContext, name: string, value: string): void {
		const shown = this.#settings.show;
		this.#changes = { ...this.#changes, ...parseCommand(SESSION_SETTINGS, name, value) };
		this.#loadSettings(ctx);
		if (!this.#settings.enabled) {
			this.#cancel();
			this.#critic.abort();
		}
		if (this.#settings.show !== shown) {
			this.#view.redraw(ctx);
		}
		this.#save();
		this.#showStatus(ctx);
	}

	/** Stops the task and forgets the Critic session and all session settings. */
	reset(ctx: ExtensionContext): void {
		this.#cancel();
		this.#critic.abort();
		this.#critic.dispose();
		this.#changes = {};
		this.#lastOutcome = undefined;
		this.#lastError = undefined;
		this.#loadSettings(ctx);
		this.#save();
		this.#showStatus(ctx);
	}

	/** Gives the Critic a note: at once if it is working, otherwise with its next turn. */
	async addNote(ctx: ExtensionContext, note: CriticInput): Promise<void> {
		if (this.#critic.canSteer) {
			await this.#critic.steer(this.#noteInput([note]));
		} else {
			this.#notes.push(note);
		}
		this.#showStatus(ctx);
	}

	async onInput(event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult> {
		if (this.#isReady) {
			this.#loadSettings(ctx);
		} else {
			this.start(ctx);
		}
		const input: CriticInput = { text: event.text, images: event.images ?? [] };
		if (!this.#settings.enabled) {
			return CONTINUE;
		}
		if (event.source === "extension" && this.#ownMessages > 0) {
			this.#ownMessages -= 1;
			return CONTINUE;
		}
		if (isBlank(input.text) && input.images.length === 0) {
			return CONTINUE;
		}
		if (this.#task !== undefined && event.source !== "extension") {
			if (this.#settings.midTaskInput === "actor") {
				return CONTINUE;
			}
			await this.addNote(ctx, input);
			if (ctx.hasUI) {
				ctx.ui.notify("Sent to the Critic.", "info");
			}
			return HANDLED;
		}
		return this.#startTask(ctx, input);
	}

	onActorStart(ctx: ExtensionContext): void {
		if (this.#task !== undefined) {
			this.#task.startLeaf = ctx.sessionManager.getLeafId();
			this.#showStatus(ctx);
		}
	}

	/** The Actor finished a turn: let the Critic review it before the session settles. */
	async onActorDone(event: AgentBeforeSettleEvent, ctx: ExtensionContext): Promise<void> {
		const task = this.#task;
		if (task === undefined) {
			return;
		}
		if (event.outcome !== "completed") {
			this.#cancel();
			this.#showStatus(ctx);
			return;
		}
		if (this.#settings.askBeforeReview) {
			await this.#askForNote(ctx, task);
		}
		if (this.#task !== task) {
			return;
		}
		const output = actorOutput(
			event.context.contextEntries,
			task.startLeaf,
			this.#prompts.text.emptyOutputPlaceholder,
		);
		const title = `Critic #${task.round + 1}`;
		const followup = await this.#consult(ctx, task, title, this.#reviewInput(task, output));
		if (followup === undefined) {
			return;
		}
		const { maxRounds } = this.#settings;
		if (isLimitReached(task.round, maxRounds)) {
			this.#finish(ctx, "max_rounds");
			// The Actor never gets this follow-up, so the user should see what is still open.
			const open = [followup.review, followup.prompt].filter((text) => text !== "").join("\n\n");
			this.#view.review(ctx, open, task.round + 1);
			this.#view.report(ctx, `Actor-Critic reached maxRounds (${maxRounds}).`, "warning");
			return;
		}
		task.round += 1;
		task.next = followup;
		this.#save();
		this.#showStatus(ctx);
	}

	/** The Actor's session is idle: send the follow-up that waits for it. */
	onActorIdle(event: AgentSettledEvent, ctx: ExtensionContext): void {
		if (event.aborted) {
			this.#cancel();
			this.#showStatus(ctx);
		}
		const task = this.#task;
		const followup = task?.next;
		if (task === undefined || followup === undefined) {
			return;
		}
		task.next = undefined;
		this.#view.review(ctx, followup.review, task.round);
		if (this.#settings.followupAs === "user") {
			this.#ownMessages += 1;
			this.#pi.sendUserMessage(followup.prompt);
			return;
		}
		this.#pi.sendMessage<CritiqueDetails>(
			{
				customType: CRITIQUE_MESSAGE,
				content: critiquePrompt(this.#prompts, followup.prompt),
				display: true,
				details: { iteration: task.round },
			},
			{ triggerTurn: true },
		);
	}

	async #startTask(ctx: ExtensionContext, input: CriticInput): Promise<InputEventResult> {
		const task: Task = {
			round: 0,
			startLeaf: null,
			request: undefined,
			next: undefined,
			dialog: new AbortController(),
		};
		this.#task = task;
		let text = input.text;
		if (this.#settings.criticFirst) {
			const plan = planPrompt(this.#prompts, input.text, !this.#critic.hasStarted);
			const request = { text: plan, images: input.images };
			const followup = await this.#consult(ctx, task, "Critic plan", request);
			if (followup === undefined) {
				return HANDLED;
			}
			this.#view.review(ctx, followup.review, 0);
			text = followup.prompt;
		} else {
			task.request = input;
		}
		if (this.#isFirstActorPrompt) {
			this.#isFirstActorPrompt = false;
			text = actorPrompt(this.#prompts, text);
		}
		this.#showStatus(ctx);
		return text === input.text
			? CONTINUE
			: { action: "transform", text, images: [...input.images] };
	}

	#reviewInput(task: Task, output: string): CriticInput {
		const { request } = task;
		const notes = this.#takeNotes();
		task.request = undefined;
		const inputs = request === undefined ? notes : [request, ...notes];
		const images = inputs.flatMap((input) => input.images);
		const texts = notes.map(({ text }) => text);
		if (!this.#critic.hasStarted) {
			const text = firstReviewPrompt(this.#prompts, request?.text ?? "", texts, output);
			return { text, images };
		}
		// The Critic already knows its role, so a new request is just another message from the user.
		const updates = inputs.map(({ text }) => text);
		return { text: reviewPrompt(this.#prompts, updates, output), images };
	}

	#takeNotes(): CriticInput[] {
		return this.#notes.splice(0);
	}

	#noteInput(notes: readonly CriticInput[]): CriticInput {
		const text = notesPrompt(
			this.#prompts,
			notes.map((note) => note.text),
		);
		return {
			text: text === "" ? this.#prompts.text.clarificationHeader : text,
			images: notes.flatMap(({ images }) => images),
		};
	}

	/**
	 * Runs the Critic until it has seen every note, then acts on its decision. Returns the
	 * follow-up for the Actor, or undefined when the task has ended.
	 */
	async #consult(
		ctx: ExtensionContext,
		task: Task,
		title: string,
		input: CriticInput,
	): Promise<Followup | undefined> {
		let decision = await this.#runCritic(ctx, task, title, input);
		for (let pass = 0; decision !== undefined && decision.kind !== "failed"; pass += 1) {
			const notes = this.#takeNotes();
			if (notes.length === 0) {
				break;
			}
			decision =
				pass < MAX_NOTE_PASSES
					? await this.#runCritic(ctx, task, title, this.#noteInput(notes))
					: failed(`Notes kept arriving; ${notes.length} did not reach the Critic.`, true);
		}
		if (decision === undefined || decision.kind === "followup") {
			return decision;
		}
		if (decision.kind === "finished") {
			this.#finish(ctx, "finished");
			this.#view.completion(ctx, finishedMessage(this.#prompts, decision.summary));
		} else {
			this.#finish(ctx, decision.inconclusive ? "inconclusive" : "error", decision.reason);
			this.#view.report(ctx, decision.reason, "error");
		}
		return undefined;
	}

	/** One Critic turn with live output. Undefined when the task was cancelled meanwhile. */
	async #runCritic(
		ctx: ExtensionContext,
		task: Task,
		title: string,
		input: CriticInput,
	): Promise<Decision | undefined> {
		const feed = this.#view.openCritic(ctx, title);
		const removeKeyHandler = this.#stopOnEscape(ctx);
		this.#showStatus(ctx, title);
		const decision = await this.#critic.run(ctx, this.#settings, input, feed);
		removeKeyHandler();
		this.#view.closeCritic(ctx, title, feed, decision.kind === "followup" ? decision.prompt : "");
		this.#showStatus(ctx);
		return this.#task === task ? decision : undefined;
	}

	/** pi's own Escape only stops the Actor's session, so the Critic needs its own handler. */
	#stopOnEscape(ctx: ExtensionContext): () => void {
		if (ctx.mode !== "tui") {
			return () => {};
		}
		return ctx.ui.onTerminalInput((data) => {
			if (matchesKey(data, "escape") && this.#task !== undefined) {
				this.#cancel();
				this.#critic.abort();
				ctx.ui.notify("Critic stopped.", "info");
			}
			return undefined;
		});
	}

	/** Terminal only: other modes have no text input, so they go on without asking. */
	async #askForNote(ctx: ExtensionContext, { dialog }: Task): Promise<void> {
		if (ctx.mode !== "tui") {
			return;
		}
		const answer = await ctx.ui.input(this.#prompts.text.reviewCheckpointQuestion, undefined, {
			signal: dialog.signal,
		});
		if (answer !== undefined && !isBlank(answer) && !dialog.signal.aborted) {
			this.#notes.push({ text: answer, images: [] });
		}
	}

	#cancel(): void {
		this.#task?.dialog.abort();
		this.#task = undefined;
		this.#notes = [];
	}

	#finish(ctx: ExtensionContext, outcome: Outcome, error?: string): void {
		this.#lastOutcome = outcome;
		this.#lastError = error;
		this.#cancel();
		this.#save();
		this.#showStatus(ctx);
	}

	#loadSettings(ctx: ExtensionContext): readonly string[] {
		const { settings, problems } = loadSettings({
			pi: this.#pi,
			cwd: ctx.cwd,
			isTrusted: ctx.isProjectTrusted(),
			agentDir: this.#options.agentDir,
			code: this.#options.config,
			session: this.#changes,
		});
		this.#settings = settings;
		this.#prompts = resolvePrompts(settings);
		return problems;
	}

	#save(): void {
		this.#pi.appendEntry<SavedState>(STATE_ENTRY, {
			criticSessionFile: this.#critic.sessionFile,
			firstDialogCompleted: !this.#isFirstActorPrompt,
			criticDialogStarted: this.#critic.hasStarted,
			lastOutcome: this.#lastOutcome,
			lastError: this.#lastError,
			runtimeOverrides: this.#changes,
		});
	}

	#showStatus(ctx: ExtensionContext, worker?: string): void {
		if (!this.#settings.enabled) {
			this.#view.status(ctx, undefined, false);
			return;
		}
		const actor = this.#task === undefined ? "Actor-Critic" : `Actor #${this.#task.round + 1}`;
		const notes = this.#notes.length === 0 ? "" : ` (+${this.#notes.length} for the Critic)`;
		this.#view.status(ctx, `${worker ?? actor}${notes}`, this.#task !== undefined);
	}
}
