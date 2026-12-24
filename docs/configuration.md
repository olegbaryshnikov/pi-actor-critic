# Configuration

Complete reference for every setting the plugin supports — including prompt
templates and current limitations. For a short summary see the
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
| `followupFormat` | `"user"` | `"user"`: follow-ups arrive as transparent user messages; `"critique"`: they are labeled `# Agent critique` notes. |
| `midTaskInputRecipient` | `"critic"` | `"critic"`: mid-task user messages route exclusively to the Critic; `"actor"`: they pass straight to the Actor. |
| `criticFormulatesTask` | `false` | The Critic turns the user's query into the concrete initial task for the Actor. |
| `askBeforeCriticReview` | `false` | Opt-in: pause before each Critic review and ask a predefined question through pi's native text-input dialog. Interactive (TUI) only — in print/RPC/JSON modes the checkpoint is skipped without touching stdin. See below. |
| `maxCriticRounds` | `10` | Cap on Critic follow-up iterations per task (`0` = unlimited). |
| `displayMode` | `"both"` | Which agent's output is shown: `"both"` (inline Critic boxes), `"actor"` (Critic output hidden from the UI), `"critic"` (Critic output pinned in a widget above the editor; the Actor's own replies stay in the chat). See [Display modes](#display-modes). |
| `languageRules` | `false` | Adds explicit rules to both prompts: each agent writes to the user in its own language and to the other agent in that agent's language. Needs `actorLanguage` and/or `criticLanguage`. See [Languages](#languages-actorlanguage--criticlanguage). |
| `actorLanguage` | _(unset)_ | Actor-facing language preference; unset means English plugin text with no extra language instructions. |
| `criticLanguage` | _(unset)_ | Critic-facing language preference; same default as `actorLanguage`. |
| `criticModel` | Actor's model | Model override for the Critic (`"provider/model"`). |
| `criticThinkingLevel` | Actor's level | Thinking level for the Critic (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). |
| `criticTools` | `["read","bash","grep","find","ls"]` | Inspection tools available to the Critic (plus `submit_followup` / `finish_task`, always). |
| `prompts` | built-in English | Prompt/template overrides — inline string or `{ "file": "..." }` per key. See [Prompt templates](#prompt-templates). |

Minimal `.pi/actor-critic.json` (English for both agents — the recommended
default):

```json
{
	"followupFormat": "critique",
	"maxCriticRounds": 10,
	"criticModel": "anthropic/claude-sonnet-4-6",
	"criticThinkingLevel": "medium"
}
```

## Display modes (`displayMode`)

- `both` (default): Actor replies and Critic reviews are shown inline as they happen.
- `actor`: Critic reviews, follow-ups and completion summaries are not shown. The Critic still runs and its output still reaches the Actor.
- `critic`: in the TUI the latest Critic output is pinned in a widget above the editor, so it stays visible while the Actor streams.

Limitations: pi always renders the Actor's own replies, so `critic` cannot hide them. With `followupFormat: "user"` the Critic's follow-up is delivered as a user message that pi shows natively; use `followupFormat: "critique"` for a fully hidden Critic in `actor` mode. Change the mode at runtime with `/actor-critic display <both|actor|critic>` or `--display-mode`.

## The pre-review checkpoint (`askBeforeCriticReview`)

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

- `languageRules: true` adds explicit rules to both agents' prompts, for example with `actorLanguage: "ru"` and `criticLanguage: "en"`: the Actor writes to the user in Russian and to the Critic in English; the Critic writes to the user in English and to the Actor in Russian. Toggle with `/actor-critic language-rules <on|off>` or `--language-rules`.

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

## Prompt templates

Every prompt fragment the plugin generates can be customized through the
`prompts` layer of the configuration: template keys, their placeholders, and
file-based overrides.


### Mechanics

- **Sources**: each value is either an inline string or a UTF-8 file reference:
  `{ "file": "./relative-or-absolute.md" }`.
- **Relative file resolution & trust**: relative `{ "file": "..." }` paths
  resolve against the directory of the declaring config file (`~/.pi/agent/`
  for global config, `.pi/` for trusted project config). Untrusted project
  configs (`.pi/actor-critic.json` when `ctx.isProjectTrusted()` is `false`)
  and relative programmatic file paths in untrusted workspaces are ignored.
- **Single-pass plain-text placeholders**: placeholders use `{{name}}`, are
  validated per template on load, and interpolate once — no expressions, no
  recursive interpretation of inserted values, no code escaping, no whitespace
  trimming. Empty optional slots (`{{clarifications}}`, `{{handoffInstruction}}`,
  `{{clarityInstruction}}`, `{{completionInstruction}}`, `{{languageInstruction}}`)
  collapse their surrounding blank separator lines cleanly.
- **Precedence**: explicit `prompts.*` overrides always win over the localized
  dictionary defaults for the configured `actorLanguage` / `criticLanguage`.

### Template keys

| `prompts` Key | Recipient Default | Allowed Placeholders | Used When |
| --- | --- | --- | --- |
| `actorInitial` | `actorLanguage` | `{{task}}`, `{{languageInstruction}}` | Actor's first dialog only |
| `criticInitialReview` | `criticLanguage` | `{{task}}`, `{{clarifications}}`, `{{output}}`, `{{handoffInstruction}}`, `{{clarityInstruction}}`, `{{completionInstruction}}`, `{{languageInstruction}}` | Critic's first review dialog only |
| `criticReview` | `criticLanguage` | `{{clarifications}}`, `{{output}}` | Subsequent Critic review turns |
| `formulateInitial` | `criticLanguage` | `{{task}}`, `{{query}}`, `{{handoffInstruction}}`, `{{clarityInstruction}}`, `{{completionInstruction}}`, `{{languageInstruction}}` | Critic's first task-formulation dialog (`criticFormulatesTask: true`) |
| `formulateFollowup` | `criticLanguage` | `{{task}}`, `{{query}}` | Subsequent Critic task-formulation turns |
| `clarification` | `criticLanguage` | `{{clarifications}}` | Mid-task clarifications and `/critic` steering |
| `critique` | `actorLanguage` | `{{followup}}` | Critic follow-ups sent to Actor when `followupFormat` is `"critique"` |
| `handoffInstruction` | `criticLanguage` | _(none)_ | Initial Critic `submit_followup` / `review` handoff guidance (`{{handoffInstruction}}`) |
| `clarityInstruction` | `criticLanguage` | _(none)_ | Initial Critic clarity guidance (`{{clarityInstruction}}`) |
| `completionInstruction` | `criticLanguage` | _(none)_ | Initial Critic `finish_task.summary` completion guidance (`{{completionInstruction}}`) |
| `actorLanguageInstruction` | `actorLanguage` | `{{language}}` | Actor initial language instruction (`{{languageInstruction}}`) |
| `criticLanguageInstruction` | `criticLanguage` | `{{language}}`, `{{criticLanguage}}` | Direct override for Critic initial language instruction |
| `criticRespondInLanguage` | `criticLanguage` | `{{criticLanguage}}` | Critic working-language clause when `criticLanguage` is set |
| `criticActorFacingLanguage` | `criticLanguage` | `{{language}}`, `{{criticLanguage}}` | Critic Actor-facing clause when `actorLanguage` is set |
| `criticMixedLanguage` | `criticLanguage` | `{{language}}`, `{{criticLanguage}}` | Critic clause when `criticLanguage` and `actorLanguage` differ |
| `emptyOutputPlaceholder` | `criticLanguage` | _(none)_ | Placeholder for empty Actor text output |
| `taskFinishedNote` | `actorLanguage` | _(none)_ | Fallback completion note when `finish_task.summary` is omitted |
| `reviewCheckpointQuestion` | `criticLanguage` | _(none)_ | Question shown by the optional pre-review checkpoint dialog (`askBeforeCriticReview: true`, TUI only) |

Section-heading/body overrides (`taskHeader`, `outputHeader`,
`clarificationHeader`, `criticTask`, `userQueryHeader`, `formulateTask`,
`critiqueHeader`) are also supported when customizing individual defaults
without replacing full templates.

### Example

`.pi/actor-critic.json` + `.pi/prompts/critic-initial.md`:

```json
{
	"followupFormat": "critique",
	"prompts": {
		"criticInitialReview": { "file": "./prompts/critic-initial.md" },
		"criticReview": "{{clarifications}}\n\n## Agent output\n{{output}}",
		"critique": "## Reviewer notes\n{{followup}}",
		"clarityInstruction": "Be concise and concrete."
	}
}
```

```markdown
## Task
{{task}}

{{clarifications}}

## Agent output
{{output}}

Inspect the code and tests in the working directory, then either request fixes or call finish_task. {{clarityInstruction}}
{{languageInstruction}}
```

Templates are rendered verbatim, so any language works — the example above is
English to match the defaults. Non-English dictionaries (`ru`, `zh-CN`, `es`, …)
remain available by setting `actorLanguage` / `criticLanguage` (see Languages
above).

## CLI Flags

- `--actor-critic` / `--no-actor-critic` — Enable or disable the loop
- `--followup-format <user|critique>` — Frame Critic follow-ups as transparent user messages or labeled critiques
- `--mid-task-recipient <critic|actor>` — Route mid-task user inputs exclusively to Critic or directly to Actor
- `--formulate-task` — Have Critic formulate Actor's initial task from the user query
- `--max-critic-rounds <n>` — Cap Critic follow-up iterations per task (`0` = unlimited)
- `--actor-language <locale>` — Language preference for Actor and Actor-addressed headings (default: English, no extra instructions)
- `--critic-language <locale>` — Language preference for Critic and Critic-addressed prompts (default: English, no extra instructions)
- `--critic-model <provider/model>` — Override model used by Critic (defaults to Actor's model)
- `--critic-thinking <level>` — Override thinking level for Critic (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)

## Slash Commands

- `/actor-critic [status | on | off | followup <user|critique> | display <both|actor|critic> | language-rules <on|off> | mid-task <critic|actor> | formulate <on|off> | actor-lang <locale|default> | critic-lang <locale|default> | model <provider/model|default> | max <n>]` (`status` includes `lastOutcome` and `lastError` diagnostics)
- `/critic <message>` — Queue or steer a clarification exclusively to the Critic

## Limitations

- **Critic extension isolation**: the Critic session runs with `noExtensions: true` to prevent recursive Actor–Critic loops, so it uses only `pi`'s built-in inspection tools (`read`, `bash`, `grep`, `find`, `ls`) plus `submit_followup` and `finish_task` — not third-party extension tools.
- **Pre-settlement abort signal**: `pi`'s `agent_before_settle` hook does not expose an `AbortSignal` when `session.abort()` is triggered mid-review; if aborted during Critic review, `pi` marks `_abortDuringBeforeSettle` and discards any queued follow-up on settlement (or `/actor-critic off` aborts the Critic session directly). The pre-review checkpoint dialog is separately cancellable through its own operation-scoped signal (released by disable/reset/shutdown).
