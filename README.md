# pi-actor-critic

An Actor–Critic extension for [`pi`](https://pi.dev): your coding agent (the
**Actor**) performs the task, a second agent (the **Critic**) reviews every
iteration against the task, and they go back and forth until the Critic
verifies the work is done.

## See it in action

**One agent builds. Another checks. You stay in control.**
Separate persistent sessions, shared project files, and tool-based reviews —
without leaving pi.

### Live demo · three Actor iterations

![Live Actor–Critic demo: a Russian-speaking Critic guides an English-speaking Actor through a duration parser, CLI, and documentation](docs/demos/actor-critic-live.gif)

A real `glm-4.5-flash` session: the Critic formulates the first task, then
checks a duration parser, CLI, and README across three planned Actor iterations.
The Critic reads the files and runs the tests before finishing; all eight tests
pass. This demo uses Russian Critic reviews and English Actor responses to show
independent language settings. Waiting time is shortened; captions and turn
indicators are presentation overlays, not extension UI.

<details>
<summary><strong>Quick walkthrough · catch an edge case, repair, verify (15 seconds)</strong></summary>

![Scripted Actor–Critic walkthrough: the Critic catches an empty-array edge case and verifies the Actor's repair](docs/demos/actor-critic-scripted.gif)

Scripted model responses, real pi CLI and tool execution. The Critic catches
an empty-array edge case, sends an actionable follow-up, and verifies the fix.
Captions and turn indicators are presentation overlays.

</details>

[Install](#installation) · [Quick start](#quick-start) ·
[Configuration](#configuration) · [How it works](#how-it-works)

## How it works

![pi-actor-critic pipeline](docs/diagrams/actor-critic-pipeline.svg)

> Each side keeps its own persistent session; both run in your project's
> working directory. Dashed lines are optional or user-input paths.
> `formulateTaskWithCritic` adds the optional initial route through the Critic.
> `criticReviewCheckpoint` (off by default, skipped outside TUI) gates each
> review on your input: a non-blank answer goes only to the Critic, a blank
> answer or dismissed dialog continues the review, and `/actor-critic off`
> releases a pending checkpoint and stops progression. `midTaskInputTarget:
> "actor"` routes mid-task clarifications to the Actor instead.

- The Actor's output for each iteration is squashed verbatim and handed to the
  Critic, which inspects the repository with its own tools.
- The Critic drives the loop with `submit_followup({ prompt, review? })` —
  `prompt` reaches the Actor verbatim, `review` notes are shown only to you —
  or concludes with `finish_task({ summary? })`.
- Messages you type while the loop runs go to the Critic by default, so you
  can steer without interrupting the Actor.
- Optional behaviors: the Critic can formulate the initial task
  (`formulateTaskWithCritic`), and an interactive checkpoint can ask for your
  input before each review (`criticReviewCheckpoint`).
- Task and language setup are delivered only in each session's first dialog —
  never re-injected on later turns.

## Installation

Prerequisites: Node.js ≥ 22.19 and [`pi`](https://pi.dev).

```bash
git clone https://github.com/olegbaryshnikov/pi-actor-critic.git ~/pi-actor-critic
pi install ~/pi-actor-critic
```

`pi install <path>` registers the checkout in your pi settings; the extension
runs straight from it — no dependency installation is needed to use it.
(`npm install` inside the checkout is only for the lint/test tooling, see
Development below.) To load a checkout ad hoc instead, run it from your
project with an absolute path: `pi -e /absolute/path/to/pi-actor-critic/src/index.ts`.

## Quick start

```bash
cd ~/projects/your-project    # your repository is the Actor/Critic workspace
pi
```

Describe a task as usual — the Critic reviews each iteration and drives
follow-ups until it concludes the task. While the loop runs:

- `/actor-critic status` — loop state and diagnostics
- `/critic <message>` — steer the Critic exclusively
- `/actor-critic off` — stop the loop

## Configuration

Settings merge in this order (later wins): built-in defaults →
`~/.pi/agent/actor-critic.json` → trusted `.pi/actor-critic.json` →
programmatic options → CLI flags → `/actor-critic` command overrides.
Project-local configs are ignored in untrusted workspaces.

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for the loop. |
| `followupFraming` | `"user"` | Follow-ups as transparent user messages (`"user"`) or labeled `# Agent critique` notes (`"critique"`). |
| `midTaskInputTarget` | `"critic"` | Where mid-task user messages go: exclusively to the Critic, or straight to the Actor. |
| `formulateTaskWithCritic` | `false` | Critic turns your query into the Actor's initial task. |
| `criticReviewCheckpoint` | `false` | Opt-in: ask "Anything to add before the Critic reviews?" before each review — interactive TUI only, skipped elsewhere. |
| `maxIterations` | `10` | Follow-up iterations per task (`0` = unlimited). |
| `actorLanguage` / `criticLanguage` | English (unset) | Independent language preferences (11 locales); unset means English plugin text with no extra instructions. |
| `criticModel` | Actor's model | Model override for the Critic (`"provider/model"`). |
| `criticThinkingLevel` | Actor's level | Thinking level for the Critic (`off` … `max`). |
| `criticTools` | `read, bash, grep, find, ls` | Inspection tools available to the Critic. |
| `prompts` | built-in English | Prompt/template overrides (inline or file reference). |

Minimal `.pi/actor-critic.json`:

```json
{
	"followupFraming": "critique",
	"maxIterations": 10,
	"criticModel": "anthropic/claude-sonnet-4-6",
	"criticThinkingLevel": "medium",
	"criticReviewCheckpoint": true
}
```

The full reference — every option, prompt templates and placeholders,
languages, CLI flags, slash commands, and known limitations — lives in
[docs/configuration.md](docs/configuration.md).

## Development

```bash
npm install        # once: lint/test tooling
npm run check      # Biome lint/format + strict tsc --noEmit
npm test           # deterministic Vitest suite (unit, integration, CLI)
npm run test:live  # optional live-LLM harness, see docs/live-testing.md
```

Git hooks (`husky` + `lint-staged`) run Biome and `tsc` on pre-commit, and
full checks + tests on pre-push.

The diagram above is plain-text [D2](https://d2lang.com) rendered with TALA
(D2's built-in layout engine, d2 ≥ 0.11):

```bash
d2 --layout=tala --pad 40 docs/diagrams/actor-critic-pipeline.d2 docs/diagrams/actor-critic-pipeline.svg
```
