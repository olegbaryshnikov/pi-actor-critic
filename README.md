# pi-actor-critic

**Give your coding agent a Critic.**

An extension for [pi](https://pi.dev). You describe a task and the **Actor**, your normal pi
session, works on it. Then the **Critic**, a second session in the same folder, reads the files,
runs the checks and sends the Actor back to work until the task is really done.

[![CI](https://github.com/olegbaryshnikov/pi-actor-critic/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/olegbaryshnikov/pi-actor-critic/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/pi-actor-critic)](https://www.npmjs.com/package/pi-actor-critic)
[![npm downloads per month](https://img.shields.io/npm/dm/pi-actor-critic)](https://www.npmjs.com/package/pi-actor-critic)
[![License: MIT](https://img.shields.io/npm/l/pi-actor-critic)](LICENSE)

![The user task appears first; the Russian-speaking Critic guides and verifies two English-speaking Actor stages](docs/demos/actor-critic-live.gif)

_Real run · `criticFirst: true` · Actor EN / Critic RU · `bilingual: true` · `show: "both"`. [Demo notes](docs/demos/README.md). Chronological replay, not native UI; waits removed and excerpts marked._

## How it works

```mermaid
flowchart LR
    You -- task --> Actor
    Actor -- result --> Critic
    Critic -- follow-up --> Actor
    Critic -- review, summary --> You
    You -. notes .-> Critic
```

- Both agents keep their own session, so neither sees the other's thoughts.
- The Critic ends every review with a tool call: `submit_followup` (more work) or `finish_task` (done).
- Its review notes are for you. The Actor only gets the follow-up.

## Install

You need Node.js 22.19 and pi 1.0.1 or newer (tested with 1.9.0).

```bash
pi install npm:pi-actor-critic
```

Or install from a local checkout:

```bash
git clone https://github.com/olegbaryshnikov/pi-actor-critic.git ~/pi-actor-critic
pi install ~/pi-actor-critic
```

To try it without installing: `pi -e ~/pi-actor-critic/src/index.ts`

## Use

Start `pi` in your project and describe a task as usual.

|                                    |                                                         |
| ---------------------------------- | ------------------------------------------------------- |
| Type a message during a task       | The Critic gets it, the Actor is not disturbed          |
| <kbd>Esc</kbd>                     | Stops whoever is working, Actor or Critic               |
| `/actor-critic`                    | Shows all settings and the state of the loop            |
| `/actor-critic <setting> <value>`  | Changes a setting for this session, `default` undoes it |
| `/actor-critic on`, `off`, `reset` | Switches the Critic, or starts over with a fresh one    |
| `/critic <note>`                   | Sends a note to the Critic at any time                  |

### See what the Critic is doing

While the Critic works, a panel above the editor shows what it writes, which commands it runs and
for how long. If nothing happens for 20 seconds, the panel says so, and provider errors and retries
appear there too. Afterwards the whole turn stays in the transcript; press <kbd>Ctrl</kbd>+<kbd>O</kbd> to see its commands.

Use `show` to choose whose output you want to see: `both`, only the `actor`, or only the `critic`.
You can switch at any time with `/actor-critic show critic`. Nothing gets lost: the session always
keeps the full record.

## Settings

Put them in `~/.pi/agent/actor-critic.json`, or in `.pi/actor-critic.json` for one project:

```json
{
	"show": "both",
	"maxRounds": 5,
	"criticModel": "anthropic/claude-sonnet-4-6",
	"criticThinking": "medium"
}
```

| Setting           | Default                                  |                                                                                                                            |
| ----------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `enabled`         | `true`                                   | Turns the Critic on or off.                                                                                                |
| `show`            | `"both"`                                 | Whose output you see: `"both"`, `"actor"` or `"critic"`.                                                                   |
| `maxRounds`       | `10`                                     | How many follow-ups the Critic may send per task. `0` means no limit.                                                      |
| `followupAs`      | `"user"`                                 | How a follow-up reaches the Actor: `"user"`, like a message from you, or `"critique"`, marked as another agent's critique. |
| `midTaskInput`    | `"critic"`                               | Who gets what you type during a task: `"critic"` or `"actor"`.                                                             |
| `criticFirst`     | `false`                                  | The Critic reads your request first and writes the Actor's task.                                                           |
| `askBeforeReview` | `false`                                  | Asks you for a note before every review.                                                                                   |
| `actorLanguage`   | not set                                  | Language of the Actor, for example `"ru"`.                                                                                 |
| `criticLanguage`  | not set                                  | Language of the Critic.                                                                                                    |
| `bilingual`       | `false`                                  | Tells each agent which language to use for whom, see below.                                                                |
| `criticModel`     | the Actor's                              | `"provider/model"`                                                                                                         |
| `criticThinking`  | the Actor's                              | `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"`.                                                 |
| `criticTools`     | `["read", "bash", "grep", "find", "ls"]` | Tools the Critic may use.                                                                                                  |
| `prompts`         | built-in                                 | [Your own prompts](docs/prompts.md)                                                                                        |

The same names work everywhere: `maxRounds` is `--max-rounds 5` on the command line and
`/actor-critic maxRounds 5` in a session. If a setting comes from several places, the last one wins:
global file, project file (only in trusted projects), command line, session.

### Two languages

With `actorLanguage` and `criticLanguage` each agent works in its own language. Add `bilingual` to
make the rules explicit in both prompts. For example, with

```json
{ "actorLanguage": "en", "criticLanguage": "ru", "bilingual": true, "followupAs": "critique" }
```

the Critic writes to you in Russian and to the Actor only in English, and the Actor writes to you in
English and to the Critic only in Russian. `"critique"` helps here, because otherwise the Actor
cannot tell the Critic's messages from yours.

Languages: `en`, `ru`, `zh-CN`, `es`, `pt`, `fr`, `de`, `ja`, `ko`, `ar`, `hi`.

## Good to know

- After you change `show`, tool calls that are already on the screen stay as they are.
- `pi -p` prints only the final messages of the Critic, to stderr. It always prints the Actor's answer.
- In RPC mode the extension cannot notice an abort during a review. Send `/actor-critic off` instead.

## Development

```bash
npm install
npm run check   # lint and types
npm test        # no model is called
```

`src/core` is shared with the [Claude Code](https://github.com/olegbaryshnikov/claude-code-actor-critic)
and [Codex](https://github.com/olegbaryshnikov/codex-actor-critic) ports. Keep files with the same name identical.

`npm run test:live` runs the extension against a real model. It needs `LIVE_API_BASE_URL`,
`LIVE_API_MODEL` and `LIVE_API_KEY_FILE` for any OpenAI-compatible API.
