# pi-actor-critic

Minimalist Actor-Critic loop extension for [`pi`](https://pi.dev) (`@earendil-works/pi-coding-agent`).

## Architecture

`pi-actor-critic` maintains two persistent, continuous sessions in the same working directory — a coding **Actor** (the main `pi` session) and a repo-inspecting **Critic** — driven by minimal default prompts that rely on native model intelligence:

1. **Squashed iteration handoff**: At the end of each Actor iteration, its assistant text messages (including any in-session compaction summary produced during that iteration) are squashed into a single block verbatim and passed to the Critic.
2. **Repo-inspecting Critic**: Running in the same `cwd` with inspection tools (`read`, `bash`, `grep`, `find`, `ls`), the Critic verifies task execution, code, tests, and repository state against the task objectives.
3. **Structured handoff & completion**: To send the next instruction or formulated task to the Actor, the Critic calls `submit_followup({ prompt, review? })` (`terminate: true`): `prompt` (required, non-blank) is routed verbatim to the Actor (`"user"` or `"critique"` framing), while optional `review` notes (concise findings or verification evidence) are displayed separately to the user in TUI transcripts (`[Critic review]`) and on `stderr` in `pi -p` print mode without entering Actor's LLM context. To conclude the loop, the Critic calls `finish_task({ summary? })` (falling back to localized `taskFinishedNote` if omitted). Plain-text follow-ups remain a compatibility fallback strictly when no handoff tool was called.
4. **Mid-task user clarifications**: User messages submitted while the loop is active route exclusively to the Critic alongside subsequent squashed outputs (or steer the Critic immediately if it is mid-review), steering follow-ups without directly interrupting the Actor.
5. **Optional Critic task formulation**: When `formulateTaskWithCritic` is enabled, the Critic inspects the repo and formulates the concrete initial task prompt for the Actor from the user's query via `submit_followup` (or concludes immediately via `finish_task` if nothing needs to be done).
6. **First-dialog-only task & language setup**: Both sessions are continuous ordinary agent-user dialogs. The task description, handoff/completion guidance, and any configured language preference are delivered **only** in the first dialog — never stored in session state and never re-injected on later turns.

### Handoff Contract (`submit_followup` / `finish_task`)

```json
// Continue or formulate task for Actor (ends Critic's turn immediately):
{
	"tool": "submit_followup",
	"arguments": {
		"prompt": "Handle empty input in src/parse.ts without throwing.",
		"review": "Verified src/parse.ts: parse('') throws TypeError; unit tests cover non-empty inputs."
	}
}

// Conclude loop when verified complete (ends Critic's turn immediately):
{
	"tool": "finish_task",
	"arguments": {
		"summary": "All parser edge cases and tests pass."
	}
}
```

- Only `prompt` is sent verbatim to the Actor; accompanying Critic commentary is ignored when a handoff tool is called, and `review` notes remain in Critic's session history while rendering separately for the user.
- Whitespace-only `prompt` values, schema-invalid handoff tool calls, or conflicting `submit_followup` + `finish_task` calls in the same turn terminate as `inconclusive` without scheduling the Actor or claiming completion.

## Installation

```bash
# Install from GitHub
pi install git:github.com/olegbaryshnikov/pi-actor-critic

# Or run for a single invocation from a local checkout
pi -e ./src/index.ts
```

## Configuration

Configuration merges in precedence order:
1. Built-in defaults (`actorLanguage` and `criticLanguage` omitted → default English prompts with no extra language instructions)
2. Global config: `~/.pi/agent/actor-critic.json`
3. Trusted project config: `.pi/actor-critic.json`
4. Programmatic options (`createActorCriticExtension({ config })`)
5. CLI flags
6. In-session `/actor-critic` command overrides

Example `.pi/actor-critic.json` (the default setup — English for both agents):

```json
{
	"enabled": true,
	"followupFraming": "critique",
	"midTaskInputTarget": "critic",
	"formulateTaskWithCritic": false,
	"maxIterations": 10,
	"criticModel": "anthropic/claude-sonnet-4-6",
	"criticThinkingLevel": "medium",
	"criticTools": ["read", "bash", "grep", "find", "ls"]
}
```

Both `actorLanguage` and `criticLanguage` are omitted above: that is the recommended default, giving English plugin-generated text with no redundant language instructions. To opt into another language, set either key explicitly:

```json
{
	"actorLanguage": "en",
	"criticLanguage": "ru"
}
```

### Independent Actor & Critic Languages (`actorLanguage` / `criticLanguage`)

- **Supported canonical locales**: `en` (English), `ru` (Russian), `zh-CN` (Simplified Chinese), `es` (Spanish), `pt` (Portuguese), `fr` (French), `de` (German), `ja` (Japanese), `ko` (Korean), `ar` (Arabic), `hi` (Hindi).
- **Recipient-based localization**: Plugin-generated headings and instructions are localized for the **recipient** of each message (`criticLanguage` for Critic task/output/clarification/query headings and verification/formulation instructions; `actorLanguage` for Actor's initial language preference and `# Agent critique` heading). Explicit `prompts.*` overrides take precedence over dictionary defaults.
- **Cross-language handoff**: When `actorLanguage` and/or `criticLanguage` are set, Critic's initial setup minimally requests `review` in `criticLanguage` and `prompt` in `actorLanguage`.
- **Verbatim content & stable identifiers**: Original user prompts, clarifications, squashed Actor output, `prompt`, `review`, code, file paths, and machine identifiers (`submit_followup`, `review`, `finish_task`, `summary`) are preserved verbatim without translation or rewriting.
- **Locale normalization, regional variants & validation**: Tags are case-insensitive and normalize `_` to `-` (e.g. `en_US`, `pt-BR`, `zh-Hans`, `zh`). Regional and script variants fall back by primary language subtag to the canonical supported locale (`en-GB` → `en`, `es-419` → `es`, `zh` / `zh-*` → `zh-CN`). Setting `null` in JSON (or `default` in `/actor-critic`) clears an inherited language setting. Malformed tags or unsupported primary languages (e.g. `it`, `123`, `""`) fail strict validation; invalid file configs emit a warning and fall back to lower valid layers.
- **Preference semantics**: Language settings express prompt-level preferences and do not hard-enforce model output compliance.

### Prompt Templates (`prompts`)

Every prompt and instruction can be customized in `prompts` as either an inline string or a UTF-8 file reference (`{ "file": "./relative-or-absolute.md" }`):

- **Relative file resolution & trust**: Relative `{ "file": "..." }` paths resolve against the directory of the declaring config file (`~/.pi/agent/` for global config, `.pi/` for trusted project config). Untrusted project configs (`.pi/actor-critic.json` when `ctx.isProjectTrusted()` is `false`) and relative programmatic file paths in untrusted workspaces are ignored.
- **Single-pass plain-text placeholders**: Placeholders use `{{name}}`, are validated per template on load, and interpolate once without evaluating expressions, recursively interpreting inserted values, escaping code, or trimming whitespace. Empty optional instruction/clarification slots (`{{clarifications}}`, `{{handoffInstruction}}`, `{{clarityInstruction}}`, `{{completionInstruction}}`, `{{languageInstruction}}`) collapse their surrounding blank separator lines cleanly.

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
| `emptyOutputPlaceholder` / `taskFinishedNote` | `criticLanguage` / `actorLanguage` | _(none)_ | Empty Actor text placeholder and finished-task fallback note |

Section-heading/body overrides (`taskHeader`, `outputHeader`, `clarificationHeader`, `criticTask`, `userQueryHeader`, `formulateTask`, `critiqueHeader`) are also supported when customizing individual defaults without replacing full templates.

Example `.pi/actor-critic.json` + `.pi/prompts/critic-initial.md`:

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

Templates are rendered verbatim, so any language works — the example above is English to match the defaults. Non-English dictionaries (`ru`, `zh-CN`, `es`, …) remain available by setting `actorLanguage` / `criticLanguage`; see the localization section above.

### CLI Flags

- `--actor-critic` / `--no-actor-critic` — Enable or disable the loop
- `--followup-framing <user|critique>` — Frame Critic follow-ups as transparent user messages or labeled critiques
- `--mid-task-target <critic|actor>` — Route mid-task user inputs exclusively to Critic or directly to Actor
- `--formulate-task` — Have Critic formulate Actor's initial task from the user query
- `--max-iterations <n>` — Cap Critic follow-up iterations per task (`0` = unlimited)
- `--actor-language <locale>` — Language preference for Actor and Actor-addressed headings (default: English, no extra instructions)
- `--critic-language <locale>` — Language preference for Critic and Critic-addressed prompts (default: English, no extra instructions)
- `--critic-model <provider/model>` — Override model used by Critic (defaults to Actor's model)
- `--critic-thinking <level>` — Override thinking level for Critic (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)

### Slash Commands

- `/actor-critic [status | on | off | framing <user|critique> | mid-task <critic|actor> | formulate <on|off> | actor-lang <locale|default> | critic-lang <locale|default> | model <provider/model|default> | max <n>]` (`status` includes `lastOutcome` and `lastError` diagnostics)
- `/critic <message>` — Queue or steer a clarification exclusively to the Critic

## Development & Verification

```bash
npm install
npm run check   # Biome lint/format check + strict tsc --noEmit
npm test        # Vitest unit, SDK integration, and CLI end-to-end tests
```

Git hooks (`husky` + `lint-staged`) automatically run Biome formatting/linting and `tsc --noEmit` on `pre-commit`, and full checks + tests on `pre-push`.

### Test Coverage vs. Live LLM APIs

- **Unit tests (`test/i18n.test.ts`, `test/prompts.test.ts`, `test/config.test.ts`)**: Deterministic verification of locale resolution, 11-locale dictionary completeness, recipient-based localized prompt construction, assistant message squashing across turns and mid-iteration compaction boundaries, first-dialog-only setup, and layered config validation/trust rules.
- **Mocked-LLM integration & CLI tests (`test/loop.integration.test.ts`)**: Execute against real `@earendil-works/pi-coding-agent` `AgentSession` instances, real built-in workspace tools (`read`, `write`, `ls`, `submit_followup`, `finish_task`) in temporary directories, real `.jsonl` session persistence, mixed-language loops, and the installed `pi` CLI binary (`pi -p -e ...`), using `@earendil-works/pi-ai` `fauxProvider` to script deterministic Actor and Critic model responses. They verify prompt localization and routing mechanics rather than real-model language compliance against external live LLM APIs.

### Live LLM Verification (`npm run test:live`)

`test/live/verify-openai-compatible.ts` is an opt-in, real-model verification suite that runs against **any OpenAI-compatible API**. It is **never** part of `npm test`, and it has no built-in vendor endpoint or model — you supply both.

| Variable | Required | Meaning |
| --- | --- | --- |
| `LIVE_API_BASE_URL` | yes | Provider base URL, e.g. `https://host.example/v1`. Pi appends the API path (`/chat/completions`) itself. |
| `LIVE_API_MODEL` | yes | Model identifier sent to the provider. |
| `LIVE_API_KEY_FILE` | preferred | Path to a file containing the API key. |
| `LIVE_API_KEY` | fallback | API key given directly, used when no key file is set. |
| `LIVE_MAX_IN_FLIGHT` | no | Max concurrent upstream requests (default `1`, must be ≥ 1). |
| `LIVE_PROVIDER_ID` | no | Local provider id written into the throwaway `models.json` (default `live`). |
| `LIVE_API` | no | Wire API used by pi. Only `openai-completions` is supported (the default); any other value is rejected before any request is made. |
| `LIVE_SCENARIO` | no | Comma-separated scenario id filter (`01`, `03,07`, …). |

The key is read once at startup, immediately removed from `process.env`, and held in memory only for the run; it is never accepted as a CLI argument (so it cannot leak via process listings or shell history) and is never propagated to the spawned `pi` child processes. No key is ever written to disk, logged, or embedded in report output. If no key is supplied, the suite exits without making requests.

The runner starts an in-process loopback proxy in front of the upstream endpoint that (a) enforces the configured concurrency ceiling (one in-flight request by default), (b) records Actor vs. Critic role attribution and tool calls per request, and (c) asserts on the captured wire messages. Each scenario drives the **real installed `pi` CLI** with the extension loaded in either `-p` print mode or `--mode rpc`, inside a throwaway fixture directory, and then independently re-verifies the produced files in a Node subprocess (never trusting the model's own claim of success).

### Retry policy and limits

Exactly **one** layer retries: the loopback proxy. Pi's agent-level and provider-level retries are disabled for live runs (`retry.enabled: false`, `retry.provider.maxRetries: 0`), so a recorded attempt maps 1:1 to a real upstream request instead of multiplying across layers.

| Aspect | Value |
| --- | --- |
| Retried statuses | `429`, `502`, `503`, `504` only |
| Never retried | `400`, `401`, `403`, `404`, `422` and other non-transient 4xx; transport timeouts/aborts |
| Attempts per logical request | at most `5`, counting the first |
| Backoff | `5s` exponential with ±25% jitter, capped at `60s` |
| `Retry-After` | honored for both delta-seconds and HTTP-date forms; malformed values fall back to backoff |
| Scenario deadline | `5` minutes total, covering request execution and every retry wait |
| Per-attempt upstream timeout | `90s` |
| Scenario attempt ceiling | `40` real upstream attempts, retries included |

Additional guarantees:

- If a `Retry-After` exceeds the remaining budget, the run stops with a `provider_blocked` result rather than retrying earlier than the provider asked.
- A local timeout or aborted fetch is **not** replayed: it proves nothing about remote completion, so it is reported as `inconclusive`.
- Cancellation interrupts a backoff wait and prevents any further attempt.
- Retries stay inside the configured concurrency ceiling.
- Scenarios are never restarted automatically to obtain a pass, and failed functional assertions are never retried.

Outcomes are reported honestly: `passed`, `failed` (functional assertion failure), `provider_blocked` (provider budget/Retry-After exhausted), or `inconclusive` (transport outcome unknown). Any non-passing scenario — including a run that produced no scenarios — exits non-zero, and merging a filtered run into an existing report never upgrades a partial run to green.

- `LIVE_SCENARIO` accepts exact scenario ids or the documented two-digit aliases (`01`, `03,07`). Unknown ids, partial/ambiguous substrings, and selections that resolve to nothing are rejected before the proxy starts, so a typo can never be reported as a successful 0/0 run.

Scenarios cover: basic verified completion under the default English configuration, controlled-defect repair via `submit_followup`, an **explicit localization test** (Actor English / Critic Russian via `--actor-language` / `--critic-language`), mid-task `steer` clarification routed only to the Critic in RPC mode, persistent sessions reopened with `--continue`, the `--max-iterations` cap, and `--followup-framing critique` (`# Agent critique` header delivered while the review note stays out of Actor context).

```bash
LIVE_API_BASE_URL=https://host.example/v1 LIVE_API_MODEL=some-model \
  LIVE_API_KEY_FILE=/path/to/key LIVE_SCENARIO=03,07 npm run test:live   # subset

LIVE_API_BASE_URL=https://host.example/v1 LIVE_API_MODEL=some-model \
  LIVE_API_KEY_FILE=/path/to/key npm run test:live                        # all scenarios
```

Evidence is written to `.live-verification/report.json` and `.live-verification/SUMMARY.md` (git-ignored). A filtered run merges its results into the existing report instead of overwriting it, so subsets can be re-run incrementally; every artifact is sanitized before it is persisted.

## Known Limitations

- **Critic extension isolation**: The Critic `AgentSession` runs with `noExtensions: true` to prevent recursive Actor-Critic loops and side-effecting hooks, so the Critic only uses `pi` built-in inspection tools (`read`, `bash`, `grep`, `find`, `ls`) plus `submit_followup` and `finish_task` rather than third-party extension-registered tools.
- **Pre-settlement abort signal**: `pi`'s `agent_before_settle` hook does not expose an `AbortSignal` when `session.abort()` is triggered mid-review; if aborted during Critic review, `pi` marks `_abortDuringBeforeSettle` and discards any queued follow-up on settlement (or `/actor-critic off` aborts the Critic session directly).
- **Non-trusted project configs**: Project-local `.pi/actor-critic.json` files are ignored when `ctx.isProjectTrusted()` is `false` to prevent untrusted repositories from overriding Critic tools, models, languages, or prompts.
- **Prompt-level language preference**: `actorLanguage` and `criticLanguage` localize plugin-generated prompt fragments and request communication languages on initial session setup, but actual output language adherence depends on the underlying model.
