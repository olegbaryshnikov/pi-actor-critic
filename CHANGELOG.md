# Changelog

## [Unreleased]

## [0.3.1]

### Fixed

- Align package and lockfile versions with the published release (`0.3.1`).

This is a release-metadata correction; the Actor–Critic workflow is unchanged.

## [0.3.0]

### Changed settings

Old names are rejected with a hint to the new one. Flags and `/actor-critic` use the same names.

| Before                    | Now               |
| ------------------------- | ----------------- |
| `followupFraming`         | `followupAs`      |
| `midTaskInputTarget`      | `midTaskInput`    |
| `formulateTaskWithCritic` | `criticFirst`     |
| `criticReviewCheckpoint`  | `askBeforeReview` |
| `maxIterations`           | `maxRounds`       |
| `criticThinkingLevel`     | `criticThinking`  |

Unknown settings are now errors, and all problems of a file are reported at once.

### Added

- Live panel with everything the Critic writes and runs, and a permanent log of each turn.
- `show`: see both agents, only the Actor, or only the Critic.
- `bilingual`: explicit language rules for both agents.
- `/actor-critic reset`.

### Fixed

- Escape did nothing while the Critic was working, so a slow or stuck Critic blocked pi.
- A `/critic` note was lost if it arrived while the Critic was starting.
- A message that arrived while the Critic was deciding made the whole task fail.
- When `maxRounds` was reached, the last follow-up was thrown away without showing it.
- Extra reviews caused by notes sent the Actor's whole output again.

## [0.1.0]

Initial release of the `pi-actor-critic` extension for `@earendil-works/pi-coding-agent`:

- Two persistent, continuous sessions (coding Actor and repo-inspecting Critic) sharing the working directory, driven by squashed verbatim Actor output.
- Critic-controlled loop via `submit_followup({ prompt, review? })` (review notes shown to the user only) and `finish_task({ summary? })`, with transparent (`"user"`) or labeled (`"critique"`) follow-up framing.
- Exclusive mid-task user clarification routing to Critic (`midTaskInputTarget: "critic"`) and optional initial task formulation by the Critic (`formulateTaskWithCritic`).
- Opt-in interactive checkpoint before each Critic review (`criticReviewCheckpoint`, TUI only): a non-blank answer is routed exclusively to the Critic; blank or dismissed input continues the review.
- Independent `actorLanguage` and `criticLanguage` configuration with recipient-based localized prompt dictionaries across 11 locales (`en`, `ru`, `zh-CN`, `es`, `pt`, `fr`, `de`, `ja`, `ko`, `ar`, `hi`).
- Task description and language preferences delivered during initial setup and not re-injected on subsequent turns.
- Layered configuration (`actor-critic.json`, CLI flags, `/actor-critic` & `/critic` commands).
