# Changelog

## [Unreleased]

- **Breaking (renames)**: `followupFraming` → `followupFormat`, `midTaskInputTarget` → `midTaskInputRecipient`, `formulateTaskWithCritic` → `criticFormulatesTask`, `criticReviewCheckpoint` → `askBeforeCriticReview`, `maxIterations` → `maxCriticRounds`. Old names fail with a message naming the replacement. CLI flags and `/actor-critic` subcommands follow the same names (`followup`, `mid-task-recipient`, `max-critic-rounds`).
- New `displayMode` (`both` | `actor` | `critic`), `--display-mode`, `/actor-critic display`.
- New `languageRules` (`--language-rules`, `/actor-critic language-rules`) adding explicit per-recipient language rules to both agents.
- Refactored configuration layer: one raw-to-resolved merge path, explicit typed field parsers.

## [0.1.0]

Initial release of the `pi-actor-critic` extension for `@earendil-works/pi-coding-agent`:

- Two persistent, continuous sessions (coding Actor and repo-inspecting Critic) sharing the working directory, driven by squashed verbatim Actor output.
- Critic-controlled loop via `submit_followup({ prompt, review? })` (review notes shown to the user only) and `finish_task({ summary? })`, with transparent (`"user"`) or labeled (`"critique"`) follow-up framing.
- Exclusive mid-task user clarification routing to Critic (`midTaskInputTarget: "critic"`) and optional initial task formulation by the Critic (`formulateTaskWithCritic`).
- Opt-in interactive checkpoint before each Critic review (`criticReviewCheckpoint`, TUI only): a non-blank answer is routed exclusively to the Critic; blank or dismissed input continues the review.
- Independent `actorLanguage` and `criticLanguage` configuration with recipient-based localized prompt dictionaries across 11 locales (`en`, `ru`, `zh-CN`, `es`, `pt`, `fr`, `de`, `ja`, `ko`, `ar`, `hi`).
- Task description and language preferences delivered during initial setup and not re-injected on subsequent turns.
- Layered configuration (`actor-critic.json`, CLI flags, `/actor-critic` & `/critic` commands).
