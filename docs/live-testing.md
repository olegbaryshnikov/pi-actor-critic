# Live LLM Verification

`test/live/verify-openai-compatible.ts` is an opt-in, real-model verification
suite that runs against **any OpenAI-compatible API**. It is **never** part of
`npm test`, and it has no built-in vendor endpoint or model — you supply both.

## Environment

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

The key is read once at startup, immediately removed from `process.env`, and
held in memory only for the run; it is never accepted as a CLI argument (so it
cannot leak via process listings or shell history) and is never propagated to
the spawned `pi` child processes. No key is ever written to disk, logged, or
embedded in report output. If no key is supplied, the suite exits without
making requests.

## How a run works

The runner starts an in-process loopback proxy in front of the upstream
endpoint that (a) enforces the configured concurrency ceiling (one in-flight
request by default), (b) records Actor vs. Critic role attribution and tool
calls per request, and (c) asserts on the captured wire messages. Each
scenario drives the **real installed `pi` CLI** with the extension loaded in
either `-p` print mode or `--mode rpc`, inside a throwaway fixture directory,
and then independently re-verifies the produced files in a Node subprocess
(never trusting the model's own claim of success).

`LIVE_SCENARIO` accepts exact scenario ids or the documented two-digit
aliases (`01`, `03,07`). Unknown ids, partial/ambiguous substrings, and
selections that resolve to nothing are rejected before the proxy starts, so a
typo can never be reported as a successful 0/0 run.

Scenarios cover: basic verified completion under the default English
configuration, controlled-defect repair via `submit_followup`, an explicit
localization test (Actor English / Critic Russian), mid-task `steer`
clarification routed only to the Critic in RPC mode, persistent sessions
reopened with `--continue`, the `--max-critic-rounds` cap, and
`--followup-format critique`.

## Retry policy and limits

Exactly **one** layer retries: the loopback proxy. Pi's agent-level and
provider-level retries are disabled for live runs (`retry.enabled: false`,
`retry.provider.maxRetries: 0`), so a recorded attempt maps 1:1 to a real
upstream request instead of multiplying across layers.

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

- If a `Retry-After` exceeds the remaining budget, the run stops with a
  `provider_blocked` result rather than retrying earlier than the provider
  asked.
- A local timeout or aborted fetch is **not** replayed: it proves nothing about
  remote completion, so it is reported as `inconclusive`.
- Cancellation interrupts a backoff wait and prevents any further attempt.
- Retries stay inside the configured concurrency ceiling.
- Scenarios are never restarted automatically to obtain a pass, and failed
  functional assertions are never retried.

Outcomes are reported honestly: `passed`, `failed` (functional assertion
failure), `provider_blocked` (provider budget/Retry-After exhausted), or
`inconclusive` (transport outcome unknown). Any non-passing scenario —
including a run that produced no scenarios — exits non-zero.

## Running

```bash
LIVE_API_BASE_URL=https://host.example/v1 LIVE_API_MODEL=some-model \
  LIVE_API_KEY_FILE=/path/to/key LIVE_SCENARIO=03,07 npm run test:live   # subset

LIVE_API_BASE_URL=https://host.example/v1 LIVE_API_MODEL=some-model \
  LIVE_API_KEY_FILE=/path/to/key npm run test:live                        # all scenarios
```

Evidence is written to `.live-verification/report.json` and
`.live-verification/SUMMARY.md` (git-ignored). **Reports describe only the
scenarios executed in the current invocation** — an existing report is never
read or merged in, so a blocked rerun can never inherit an earlier run's pass
and the aggregates (request counts, concurrency, outcomes) always come from
this run alone. Every artifact is sanitized before it is persisted.

Deterministic tests (`npm test`) cover this harness's scenario selection and
retry behavior without any network access.
