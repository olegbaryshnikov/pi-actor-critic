# Live demo

Real `glm-4.5-flash` calls on main `8521549aaf6b0d85a1a515281179ca4657ade0ea`; no scripted model responses.
The chronological replay uses the project's established visual theme, not a native TUI capture.
Exact message paragraphs and marked code/test excerpts are shown; workspace paths are shortened.
A three-second opening shows the original user task before the Critic starts; only the final workflow-instruction paragraph is omitted and labeled. The remaining recorded frames and their timings are unchanged.

Idle time and repetitive setup are omitted. A file/directory setup retry is excerpted; the failed attempt and its recovery remain in the recording. No reasoning blocks are included.

## Recorded workflow

Critic formulates Stage 1 → Actor implements → Critic reads files and runs tests →
Actor implements Stage 2 → Critic reads files, reruns checks and calls `finish_task`.
Two genuine Actor iterations; no inserted cycles or translated messages.
Actor reports in English, Critic in Russian; handoffs to the Actor are in English.
Review notes are user-only, not instructions sent to the Actor.

Native run: 241.76 seconds, 28 recorded provider requests.
The unit and shell checks were also rerun independently after completion.

## Configuration

```json
{
	"enabled": true,
	"criticFirst": true,
	"show": "both",
	"actorLanguage": "en",
	"criticLanguage": "ru",
	"bilingual": true,
	"followupAs": "critique",
	"maxRounds": 4,
	"criticModel": "smoke/glm-4.5-flash"
}
```

## Original task

```text
Build a tiny dependency-free slug CLI in the current directory.
Stage 1 only: slug.mjs exports slugify(text) for ASCII text: trim, lowercase, replace each run of non-alphanumeric characters with a hyphen, and remove leading/trailing hyphens. slug.test.mjs uses node:test to check " Hello, World! " becomes "hello-world", "A___B" becomes "a-b", and empty input becomes an empty string. Run node --test slug.test.mjs, report, then STOP for Critic review. Do not add CLI yet.
Stage 2 only after the Critic requests it: add cli.mjs taking one text argument and printing the slug plus a newline. Add test/cli.sh checking two successful CLI examples, without temporary files. Run node --test slug.test.mjs and bash test/cli.sh, then stop.
The Critic formulates Stage 1 first, reads files and runs tests after Stage 1 before requesting Stage 2, then reads files and reruns both checks before finish_task. Two separate acceptance checkpoints; never combine stages. No dependencies, commits, subagents or extra files. Keep messages very short. Actor speaks English, Critic speaks Russian. Agent-to-agent handoffs use recipient language. Do not repeat specifications in reports.
```
