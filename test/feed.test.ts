import { describe, expect, it } from "vitest";
import { Feed, describeArguments, formatDuration, formatItem } from "../src/core/feed.ts";

describe("feed", () => {
	it("records text, tools and notices in order and reports each change", () => {
		const changes: string[] = [];
		const feed = new Feed((item) => changes.push(item === undefined ? "draft" : formatItem(item)));
		feed.stream("Look");
		expect(feed.draft).toBe("Look");
		feed.text("Looking.\n");
		feed.toolStarted("1", "bash", { command: "npm  test\n--silent" });
		feed.toolEnded("1", true);
		feed.notice("retry 1/3");
		feed.text("   ");
		expect(feed.draft).toBe("");
		expect(feed.items.map(formatItem)).toEqual([
			"Looking.",
			"✗ bash npm test --silent",
			"! retry 1/3",
		]);
		expect(changes).toEqual([
			"draft",
			"Looking.",
			"… bash npm test --silent",
			"✗ bash npm test --silent",
			"! retry 1/3",
		]);
	});

	it("says when nothing has happened for a while", () => {
		const feed = new Feed();
		expect(feed.status(feed.startedAt + 5_000)).toBe("5s");
		expect(feed.status(feed.startedAt + 95_000)).toBe("1m 35s, no activity for 1m 35s");
		expect(formatDuration(3_600_000)).toBe("60m 00s");
	});

	it("describes a tool call by its most telling argument", () => {
		expect(describeArguments({ path: "a.ts", limit: 3 })).toBe("a.ts");
		expect(describeArguments({ limit: 3 })).toBe("");
		expect(describeArguments(null)).toBe("");
		expect(describeArguments({ command: "x".repeat(300) })).toHaveLength(100);
	});
});
