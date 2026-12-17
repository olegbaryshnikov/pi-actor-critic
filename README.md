# pi-actor-critic

An Actor–Critic extension for [`pi`](https://pi.dev): your coding agent does
the work, a second agent — the **Critic** — reviews each iteration against
the task, and they go back and forth until the Critic verifies the job is
done.

![Actor–Critic loop with optional checkpoint](docs/diagrams/actor-critic-loop.svg)

## How it works

- Two persistent sessions share one working directory: the **Actor** (your
  main `pi` session) and a repo-inspecting **Critic** with read/bash/grep/find/ls
  tools.
- After each Actor iteration its output is squashed verbatim and handed to the
  Critic, which either sends the next instruction back with
  `submit_followup({ prompt, review? })` or concludes with
  `finish_task({ summary? })`. `prompt` reaches the Actor verbatim; `review`
  notes are shown only to you and never enter the Actor's context.
- Messages you type while the loop runs route exclusively to the Critic, so
  you can steer without interrupting the Actor.
- Optional extras: Critic-formulated initial tasks
  (`formulateTaskWithCritic`) and an interactive checkpoint before each review
  (`criticReviewCheckpoint`).
- Task, guidance, and language preferences are delivered only in each
  session's first dialog — never re-injected on later turns.

![Review notes stay with the user; only the prompt reaches the Actor](docs/diagrams/prompt-vs-review-notes.svg)

## Installation

> **The extension is not on the default branch yet** — it ships with this open
> PR. Use the local-checkout instructions to try it now.

```bash
# Try it now (from a clone of this PR branch)
git clone https://github.com/olegbaryshnikov/pi-actor-critic
cd pi-actor-critic
git checkout feat/actor-critic-extension
pi -e ./src/index.ts            # load the extension for this invocation

# After the PR is merged, install from GitHub instead:
pi install git:github.com/olegbaryshnikov/pi-actor-critic
```

## Quick start

1. Launch `pi -e ./src/index.ts` in your repository.
2. Describe a task as usual — the Critic reviews each iteration and drives
   follow-ups until it calls `finish_task`.
3. Use `/actor-critic status` to see loop state, `/critic <message>` to steer
   the Critic mid-task, and `/actor-critic off` to stop.

## Configuration

Settings merge in this order (later wins): built-in defaults →
`~/.pi/agent/actor-critic.json` → trusted `.pi/actor-critic.json` →
programmatic options → CLI flags → `/actor-critic` command overrides. Project
configs are ignored in untrusted workspaces.

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for the loop. |
| `followupFraming` | `"user"` | Follow-ups as transparent user messages (`"user"`) or labeled `# Agent critique` notes (`"critique"`). |
| `midTaskInputTarget` | `"critic"` | Where mid-task user messages go: exclusively to the Critic, or straight to the Actor. |
| `formulateTaskWithCritic` | `false` | Critic turns your query into the Actor's initial task. |
| `criticReviewCheckpoint` | `false` | Opt-in: ask "Anything to add before the Critic reviews?" before each review. Interactive TUI only — skipped in print/RPC modes. |
| `maxIterations` | `10` | Follow-up iterations per task (`0` = unlimited). |
| `actorLanguage` / `criticLanguage` | English (unset) | Independent language preferences; unset means English plugin text with no extra instructions. |
| `criticModel` | Actor's model | Model override for the Critic (`"provider/model"`). |
| `criticThinkingLevel` | Actor's level | Thinking level for the Critic (`off` … `max`). |
| `criticTools` | `read, bash, grep, find, ls` | Inspection tools available to the Critic. |
| `prompts` | built-in English | Prompt/template overrides — see below. |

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

Full reference — every option, the checkpoint semantics, locale rules, CLI
flags, and precedence details: [docs/configuration.md](docs/configuration.md).

### Languages

`actorLanguage` and `criticLanguage` are set independently (11 canonical
locales, English by default, regional variants normalized automatically).
Plugin text is localized per recipient while your prompts, clarifications, and
handed-off text stay verbatim. Details:
[docs/configuration.md](docs/configuration.md#languages-actorlanguage--criticlanguage).

### Prompt customization

Override any generated prompt inline or via a UTF-8 file:

```json
{
	"prompts": {
		"critique": "## Reviewer notes\n{{followup}}",
		"criticInitialReview": { "file": "./prompts/critic-initial.md" }
	}
}
```

Complete placeholder reference (every key, allowed `{{placeholders}}`, file
resolution and trust rules): [docs/templates.md](docs/templates.md).

## Commands

- `/actor-critic [status | on | off | framing <user|critique> | mid-task <critic|actor> | formulate <on|off> | actor-lang <locale|default> | critic-lang <locale|default> | model <provider/model|default> | max <n>]`
- `/critic <message>` — queue or steer a clarification exclusively for the Critic

CLI flags mirror these controls — see
[docs/configuration.md](docs/configuration.md#cli-flags).

## Repository layout

```
pi-actor-critic/
├── src/                  # Extension source (entry: src/index.ts)
├── test/                 # Deterministic Vitest suite (unit, integration, CLI e2e)
│   └── live/             # Opt-in live OpenAI-compatible harness (never in npm test)
├── docs/                 # Reference documentation
│   └── diagrams/         # D2 sources + rendered SVGs
├── .github/workflows/    # CI
├── CHANGELOG.md
├── package.json
└── README.md
```

## Development

```bash
npm install
npm run check   # Biome lint/format + strict tsc --noEmit
npm test        # Vitest unit, SDK integration, and CLI end-to-end tests
```

Git hooks (`husky` + `lint-staged`) run Biome and `tsc` on pre-commit, and
full checks + tests on pre-push.

**Diagrams** are plain-text [D2](https://d2lang.com) sources rendered with
TALA, D2's built-in layout engine (d2 ≥ 0.11):

```bash
d2 --layout=tala docs/diagrams/actor-critic-loop.d2 docs/diagrams/actor-critic-loop.svg
d2 --layout=tala docs/diagrams/prompt-vs-review-notes.d2 docs/diagrams/prompt-vs-review-notes.svg
```

**Verification status, live-LLM testing, and known limitations** are recorded
in [docs/verification.md](docs/verification.md); the opt-in live harness has
its own reference in [docs/live-testing.md](docs/live-testing.md).
