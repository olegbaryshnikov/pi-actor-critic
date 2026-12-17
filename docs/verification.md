# Verification Notes

How this repository is verified, what has actually been observed, and which
limitations remain. The [README](../README.md#development) links here from its
development section.

## Layers of verification

### 1. Deterministic checks (always run, no network)

```bash
npm run check   # Biome lint/format + strict tsc --noEmit
npm test        # Vitest unit, SDK integration, and CLI end-to-end tests
```

- **Unit tests** (`test/i18n.test.ts`, `test/prompts.test.ts`,
  `test/config.test.ts`, `test/defaults.test.ts`): locale resolution, 11-locale
  dictionary completeness, recipient-based localized prompt construction,
  assistant message squashing across turns and mid-iteration compaction
  boundaries, first-dialog-only setup, English defaults with opt-in
  localization, layered config validation/trust rules, and the retry-policy
  primitives used by the live harness.
- **Mocked-LLM integration & harness tests** (`test/loop.integration.test.ts`,
  `test/live-harness.test.ts`, `test/live-retry.test.ts`,
  `test/live-retry-server.test.ts`): execute against real
  `@earendil-works/pi-coding-agent` `AgentSession` instances, real built-in
  workspace tools (`read`, `write`, `ls`, `submit_followup`, `finish_task`) in
  temporary directories, real `.jsonl` session persistence, mixed-language
  loops, and the installed `pi` CLI binary (`pi -p -e ...`), using
  `@earendil-works/pi-ai` `fauxProvider` to script deterministic Actor and
  Critic model responses; plus deterministic coverage of the live harness
  (scenario selection, retry classification, and bounded retries proven
  against a real local HTTP server). They verify prompt localization and
  routing mechanics — not real-model language compliance against external
  APIs. Routing assertions are red-proved (the mutation is reverted and the
  suite re-run green afterwards).

### 2. Live LLM verification (opt-in, external API)

See [live-testing.md](live-testing.md) for the harness, environment, and
retry policy. It is never part of `npm test`.

Observed status:

- An **earlier commit** of this branch completed the full scenario suite
  successfully against an external OpenAI-compatible endpoint.
- **Subsequent reruns were blocked** by the upstream provider (HTTP 429 on
  every request, including an immediate `Retry-After` — reported as
  `provider_blocked`); one rerun hit a transport abort and is honestly
  reported as `inconclusive`, never as a pass.
- The suite has **not been fully re-run on the latest head**. The latest head
  is verified by the deterministic checks above plus manual testing (below);
  live-scenario results in the git-ignored report files belong to whichever
  invocation produced them and are never merged across runs.

### 3. Manual testing

Manual end-to-end testing of this extension was performed successfully by the
project owner, including a **two-iteration Actor–Critic loop** (Actor works →
Critic reviews → follow-up → Actor works again → Critic concludes with
`finish_task`), together with mid-task routing, configuration, and the
interactive checkpoint dialog.

## Handoff contract guarantees (deterministically tested)

- Only `prompt` is sent verbatim to the Actor. When a handoff tool is called,
  accompanying plain-text commentary is ignored, and `review` notes stay out
  of the Actor's LLM context (they render for the user only). Plain-text
  follow-ups remain a compatibility fallback strictly when no handoff tool was
  called.
- Whitespace-only `prompt` values, schema-invalid handoff tool calls, or
  conflicting `submit_followup` + `finish_task` calls in the same turn
  terminate as `inconclusive` — without scheduling the Actor or claiming
  completion.

## Known limitations

- **Critic extension isolation**: the Critic `AgentSession` runs with
  `noExtensions: true` to prevent recursive Actor-Critic loops and
  side-effecting hooks, so the Critic only uses `pi` built-in inspection tools
  (`read`, `bash`, `grep`, `find`, `ls`) plus `submit_followup` and
  `finish_task` rather than third-party extension-registered tools.
- **Pre-settlement abort signal**: `pi`'s `agent_before_settle` hook does not
  expose an `AbortSignal` when `session.abort()` is triggered mid-review; if
  aborted during Critic review, `pi` marks `_abortDuringBeforeSettle` and
  discards any queued follow-up on settlement (or `/actor-critic off` aborts
  the Critic session directly). The interactive checkpoint dialog checks the
  loop generation after it closes, so disabling the loop while the dialog is
  open cancels the review.
- **Non-trusted project configs**: project-local `.pi/actor-critic.json`
  files are ignored when `ctx.isProjectTrusted()` is `false` to prevent
  untrusted repositories from overriding Critic tools, models, languages, or
  prompts.
- **Prompt-level language preference**: `actorLanguage` and `criticLanguage`
  localize plugin-generated prompt fragments and request communication
  languages on initial session setup, but actual output language adherence
  depends on the underlying model.
- **Checkpoint dialog availability**: the pre-review checkpoint
  (`criticReviewCheckpoint`) needs an interactive text-input-capable UI. In
  print, RPC, and JSON modes the plugin skips it without reading stdin; an
  interactive terminal cannot be simulated in automated tests, so dialog
  behavior is covered through deterministic UI stubs instead.
