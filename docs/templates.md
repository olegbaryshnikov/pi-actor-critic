# Prompt Templates

Every prompt fragment the plugin generates can be customized through the
`prompts` layer of the configuration. This page is the complete reference for
template keys, their placeholders, and file-based overrides.

## Mechanics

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

## Template keys

| `prompts` Key | Recipient Default | Allowed Placeholders | Used When |
| --- | --- | --- | --- |
| `actorInitial` | `actorLanguage` | `{{task}}`, `{{languageInstruction}}` | Actor's first dialog only |
| `criticInitialReview` | `criticLanguage` | `{{task}}`, `{{clarifications}}`, `{{output}}`, `{{handoffInstruction}}`, `{{clarityInstruction}}`, `{{completionInstruction}}`, `{{languageInstruction}}` | Critic's first review dialog only |
| `criticReview` | `criticLanguage` | `{{clarifications}}`, `{{output}}` | Subsequent Critic review turns |
| `formulateInitial` | `criticLanguage` | `{{task}}`, `{{query}}`, `{{handoffInstruction}}`, `{{clarityInstruction}}`, `{{completionInstruction}}`, `{{languageInstruction}}` | Critic's first task-formulation dialog (`formulateTaskWithCritic: true`) |
| `formulateFollowup` | `criticLanguage` | `{{task}}`, `{{query}}` | Subsequent Critic task-formulation turns |
| `clarification` | `criticLanguage` | `{{clarifications}}` | Mid-task clarifications and `/critic` steering |
| `critique` | `actorLanguage` | `{{followup}}` | Critic follow-ups sent to Actor when `followupFraming` is `"critique"` |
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
| `reviewCheckpointQuestion` | `criticLanguage` | _(none)_ | Question shown by the optional pre-review checkpoint dialog (`criticReviewCheckpoint: true`, TUI only) |

Section-heading/body overrides (`taskHeader`, `outputHeader`,
`clarificationHeader`, `criticTask`, `userQueryHeader`, `formulateTask`,
`critiqueHeader`) are also supported when customizing individual defaults
without replacing full templates.

## Example

`.pi/actor-critic.json` + `.pi/prompts/critic-initial.md`:

```json
{
	"followupFraming": "critique",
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
remain available by setting `actorLanguage` / `criticLanguage`; see
[configuration.md](configuration.md) for the localization rules.
