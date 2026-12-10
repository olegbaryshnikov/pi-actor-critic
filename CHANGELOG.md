# Changelog

## [0.1.0] - 2026-12-10

- Initial release of `pi-actor-critic` extension for `@earendil-works/pi-coding-agent`.
- Two persistent, continuous sessions (coding Actor and repo-inspecting Critic) sharing the working directory.
- Squashes Actor assistant messages per iteration (preserving in-session compactions) and passes them to Critic with minimal headers.
- Autonomous Critic conclusion via terminating `finish_task` tool or follow-up prompt framed transparently (`"user"`) or explicitly (`"critique"`).
- Exclusive mid-task user clarification routing to Critic (`midTaskInputTarget: "critic"`) and optional initial task formulation by Critic (`formulateTaskWithCritic`).
- Independent `actorLanguage` and `criticLanguage` configuration with recipient-based localized prompt dictionaries across 11 locales (`en`, `ru`, `zh-CN`, `es`, `pt`, `fr`, `de`, `ja`, `ko`, `ar`, `hi`).
- Task description and language preferences sent only in the first dialog — never stored or re-injected on subsequent turns.
- Layered configuration (`actor-critic.json`, CLI flags, `/actor-critic` & `/critic` commands).
