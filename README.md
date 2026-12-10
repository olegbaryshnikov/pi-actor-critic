# pi-actor-critic

Minimalist Actor-Critic loop extension for [`pi`](https://pi.dev) (`@earendil-works/pi-coding-agent`).

## Architecture

`pi-actor-critic` maintains two persistent, continuous sessions in the same working directory — a coding **Actor** (the main `pi` session) and a repo-inspecting **Critic** — driven by minimal default prompts that rely on native model intelligence:

1. **Squashed iteration handoff**: At the end of each Actor iteration, its assistant text messages (including any in-session compaction summary produced during that iteration) are squashed into a single block and passed to the Critic.
2. **Repo-inspecting Critic**: Running in the same `cwd` with inspection tools (`read`, `bash`, `grep`, `find`, `ls`), the Critic verifies task execution, code, tests, and repository state against the task objectives.
3. **Autonomous verdict**: The Critic either concludes the loop by calling `finish_task` or writes a follow-up prompt for the Actor — framed either transparently as an ordinary user message (`"user"`) or explicitly labeled as agent critique (`"critique"`).
4. **Mid-task user clarifications**: User messages submitted while the loop is active route exclusively to the Critic alongside subsequent squashed outputs (or steer the Critic immediately if it is mid-review), steering follow-ups without directly interrupting the Actor.
5. **Optional Critic task formulation**: When `formulateTaskWithCritic` is enabled, the Critic inspects the repo and formulates the concrete initial task prompt for the Actor from the user's query.
6. **First-dialog-only task delivery**: Both sessions are continuous ordinary agent-user dialogs. The task description is given to Actor and Critic **only** in the first dialog — never stored in session state and never re-injected on later turns.

## Installation

```bash
# Install from GitHub
pi install git:github.com/olegbaryshnikov/pi-actor-critic

# Or run for a single invocation from a local checkout
pi -e ./src/index.ts
```

## Configuration

Configuration merges in precedence order:
1. Built-in defaults
2. Global config: `~/.pi/agent/actor-critic.json`
3. Trusted project config: `.pi/actor-critic.json`
4. Programmatic options (`createActorCriticExtension({ config })`)
5. CLI flags
6. In-session `/actor-critic` command overrides

Example `.pi/actor-critic.json`:

```json
{
	"enabled": true,
	"followupFraming": "user",
	"midTaskInputTarget": "critic",
	"formulateTaskWithCritic": false,
	"maxIterations": 10,
	"criticModel": "anthropic/claude-sonnet-4-6",
	"criticThinkingLevel": "medium",
	"criticTools": ["read", "bash", "grep", "find", "ls"],
	"prompts": {
		"taskHeader": "# Task other agent is doing",
		"outputHeader": "# Its output",
		"clarificationHeader": "# User clarification",
		"criticTask": "You are in the same working dir. Verify implementation correctness and write a follow-up, or call finish_task when the task is finished.",
		"userQueryHeader": "# User query",
		"formulateTask": "You are in the same working dir. Formulate the task for the other coding agent from this query (afterwards verify its output and write follow-ups or call finish_task), or call finish_task if nothing needs to be done.",
		"critiqueHeader": "# Agent critique"
	}
}
```

### CLI Flags

- `--actor-critic` / `--no-actor-critic` — Enable or disable the loop
- `--followup-framing <user|critique>` — Frame Critic follow-ups as transparent user messages or labeled critiques
- `--mid-task-target <critic|actor>` — Route mid-task user inputs exclusively to Critic or directly to Actor
- `--formulate-task` — Have Critic formulate Actor's initial task from the user query
- `--max-iterations <n>` — Cap Critic follow-up iterations per task (`0` = unlimited)
- `--critic-model <provider/model>` — Override model used by Critic (defaults to Actor's model)
- `--critic-thinking <level>` — Override thinking level for Critic (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)

### Slash Commands

- `/actor-critic [status | on | off | framing <user|critique> | mid-task <critic|actor> | formulate <on|off> | max <n>]`
- `/critic <message>` — Queue or steer a clarification exclusively to the Critic

## Development

```bash
npm install
npm run check   # Biome lint/format check + strict tsc --noEmit
npm test        # Vitest unit, SDK integration, and CLI end-to-end tests
```

Git hooks (`husky` + `lint-staged`) automatically run Biome formatting/linting and `tsc --noEmit` on `pre-commit`, and full checks + tests on `pre-push`.
