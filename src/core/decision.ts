/** What one Critic turn decided. */
export const FOLLOWUP_TOOL = "submit_followup";
export const FINISH_TOOL = "finish_task";

export type Decision =
	/** Work remains: `prompt` goes to the Actor, `review` only to the user. */
	| { readonly kind: "followup"; readonly prompt: string; readonly review: string }
	/** The task is verified: `summary` goes to the user. */
	| { readonly kind: "finished"; readonly summary: string }
	/** No usable decision. `inconclusive` separates a confused Critic from a technical error. */
	| { readonly kind: "failed"; readonly reason: string; readonly inconclusive: boolean };

export function failed(reason: string, inconclusive = false): Decision {
	return { kind: "failed", reason, inconclusive };
}

export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isBlank(text: string): boolean {
	return text.trim() === "";
}

function optionalText(value: unknown): string {
	return typeof value === "string" && !isBlank(value) ? value : "";
}

/** Reads the arguments of a `submit_followup` or `finish_task` call. */
export function readDecision(tool: string, args: Readonly<Record<string, unknown>>): Decision {
	if (tool === FINISH_TOOL) {
		return { kind: "finished", summary: optionalText(args["summary"]) };
	}
	const prompt = optionalText(args["prompt"]);
	return prompt === ""
		? failed(`Critic called ${FOLLOWUP_TOOL} with a blank prompt.`, true)
		: { kind: "followup", prompt, review: optionalText(args["review"]) };
}

/** True when a follow-up may no longer be sent because `maxRounds` is used up (0 = no limit). */
export function isLimitReached(round: number, maxRounds: number): boolean {
	return maxRounds > 0 && round >= maxRounds;
}
