# Configuration

Complete reference for every setting the plugin supports. For template keys
see [templates.md](templates.md); for a short summary see the
[README](../README.md#configuration).

## Precedence

Configuration merges in precedence order (later wins):

1. Built-in defaults (`actorLanguage` and `criticLanguage` omitted → default
   English prompts with no extra language instructions)
2. Global config: `~/.pi/agent/actor-critic.json`
3. Trusted project config: `.pi/actor-critic.json`
4. Programmatic options (`createActorCriticExtension({ config })`)
5. CLI flags
6. In-session `/actor-critic` command overrides

**Project trust**: a project-local `.pi/actor-critic.json` is ignored while
`ctx.isProjectTrusted()` is `false`, so an untrusted repository cannot override
Critic tools, models, languages, or prompts. Invalid file configs emit a
warning and fall back to the lower valid layers.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch for the whole loop. |
| `followupFraming` | `"user"` | `"user"`: follow-ups arrive as transparent user messages; `"critique"`: they are labeled `# Agent critique` notes. |
| `midTaskInputTarget` | `"critic"` | `"critic"`: mid-task user messages route exclusively to the Critic; `"actor"`: they pass straight to the Actor. |
| `formulateTaskWithCritic` | `false` | The Critic turns the user's query into the concrete initial task for the Actor. |
| `criticReviewCheckpoint` | `false` | Opt-in: pause before each Critic review and ask a predefined question through pi's native text-input dialog. Interactive (TUI) only — in print/RPC/JSON modes the checkpoint is skipped without touching stdin. See below. |
| `maxIterations` | `10` | Cap on Critic follow-up iterations per task (`0` = unlimited). |
| `actorLanguage` | _(unset)_ | Actor-facing language preference; unset means English plugin text with no extra language instructions. |
| `criticLanguage` | _(unset)_ | Critic-facing language preference; same default as `actorLanguage`. |
| `criticModel` | Actor's model | Model override for the Critic (`"provider/model"`). |
| `criticThinkingLevel` | Actor's level | Thinking level for the Critic (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). |
| `criticTools` | `["read","bash","grep","find","ls"]` | Inspection tools available to the Critic (plus `submit_followup` / `finish_task`, always). |
| `prompts` | built-in English | Prompt/template overrides — inline string or `{ "file": "..." }` per key. See [templates.md](templates.md). |

Minimal `.pi/actor-critic.json` (English for both agents — the recommended
default):

```json
{
	"followupFraming": "critique",
	"maxIterations": 10,
	"criticModel": "anthropic/claude-sonnet-4-6",
	"criticThinkingLevel": "medium"
}
```

## The pre-review checkpoint (`criticReviewCheckpoint`)

When enabled, immediately before the Critic reviews each Actor iteration the
plugin opens pi's native text-input dialog with the predefined question
"Anything to add before the Critic reviews?" (localized through the Critic
language; override the text via the `prompts.reviewCheckpointQuestion` key —
a plain string with no placeholders).

- A **non-blank answer** is routed exclusively to the Critic together with the
  queued clarifications and the upcoming Actor output. The original text is
  preserved — trimming is used only to detect emptiness. Neither the question
  nor the answer ever appears in the Actor's prompt.
- A **blank answer** or a **cancelled dialog** continues the review without
  adding anything (a dialog cancel is not a task cancellation).
- Disabling the loop while the dialog is open cancels the review; no further
  work is scheduled.
- Exactly one dialog appears per Actor review iteration — never during initial
  task formulation and never on internal clarification-drain passes.
- **Print/RPC/JSON modes** have no supported interactive text input, so the
  checkpoint is skipped there (stdin is never read, nothing can hang).

## Languages (`actorLanguage` / `criticLanguage`)

- **Supported canonical locales**: `en` (English), `ru` (Russian), `zh-CN`
  (Simplified Chinese), `es` (Spanish), `pt` (Portuguese), `fr` (French),
  `de` (German), `ja` (Japanese), `ko` (Korean), `ar` (Arabic), `hi` (Hindi).
- **Recipient-based localization**: plugin-generated headings and instructions
  are localized for the recipient of each message (`criticLanguage` for Critic
  headings/instructions, `actorLanguage` for Actor-facing text such as the
  `# Agent critique` heading). Explicit `prompts.*` overrides take precedence
  over dictionary defaults.
- **Cross-language handoff**: when the two languages differ, the Critic's
  initial setup minimally requests `review` in `criticLanguage` and `prompt` in
  `actorLanguage`.
- **Verbatim content & stable identifiers**: user prompts, clarifications,
  squashed Actor output, `prompt`, `review`, code, file paths, and machine
  identifiers (`submit_followup`, `review`, `finish_task`, `summary`) are never
  translated or rewritten.
- **Locale normalization**: tags are case-insensitive and normalize `_` to `-`
  (`en_US`, `pt-BR`, `zh-Hans`, `zh` all resolve to a canonical locale).
  Regional/script variants fall back by primary subtag (`en-GB` → `en`,
  `es-419` → `es`, `zh`/`zh-*` → `zh-CN`). Setting `null` in JSON (or
  `default` in `/actor-critic`) clears an inherited language. Malformed or
  unsupported tags fail strict validation.
- **Preference semantics**: language settings are prompt-level preferences and
  do not hard-enforce the model's output language.

## CLI Flags

- `--actor-critic` / `--no-actor-critic` — Enable or disable the loop
- `--followup-framing <user|critique>` — Frame Critic follow-ups as transparent user messages or labeled critiques
- `--mid-task-target <critic|actor>` — Route mid-task user inputs exclusively to Critic or directly to Actor
- `--formulate-task` — Have Critic formulate Actor's initial task from the user query
- `--max-iterations <n>` — Cap Critic follow-up iterations per task (`0` = unlimited)
- `--actor-language <locale>` — Language preference for Actor and Actor-addressed headings (default: English, no extra instructions)
- `--critic-language <locale>` — Language preference for Critic and Critic-addressed prompts (default: English, no extra instructions)
- `--critic-model <provider/model>` — Override model used by Critic (defaults to Actor's model)
- `--critic-thinking <level>` — Override thinking level for Critic (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)

## Slash Commands

- `/actor-critic [status | on | off | framing <user|critique> | mid-task <critic|actor> | formulate <on|off> | actor-lang <locale|default> | critic-lang <locale|default> | model <provider/model|default> | max <n>]` (`status` includes `lastOutcome` and `lastError` diagnostics)
- `/critic <message>` — Queue or steer a clarification exclusively to the Critic
