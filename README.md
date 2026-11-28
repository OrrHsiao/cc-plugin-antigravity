# agy for Claude Code

<img src="plugins/agy/.claude-plugin/icon.png" alt="" width="96" align="right">

Use [Google Antigravity](https://antigravity.google/product/antigravity-cli)'s CLI (`agy`) from inside Claude Code. Get a second-opinion code review from a different model, or hand a task to agy and keep working.

> **Unofficial.** This is a community plugin. It is not affiliated with or endorsed by Google or Anthropic. Antigravity is a trademark of Google LLC.

## What you get

| Command | What it does |
|---|---|
| `/agy:review` | Read-only review of your uncommitted changes, or of your branch against its base. Returns findings ordered by severity with `file:line` references. |
| `/agy:adversarial-review` | Read-only adversarial review that challenges your approach, design tradeoffs, hidden assumptions, and failure modes to find reasons not to ship yet. |
| `/agy:rescue <task>` | Delegates a task, investigation, or fix to agy through a subagent. agy works in your repo and reports what it changed. |
| `/agy:status [job]` | Lists running and recent agy jobs for this repository. |
| `/agy:result [job]` | Shows the output of a finished job (the latest one by default). |
| `/agy:cancel [job]` | Stops a running job. |
| `/agy:setup` | Checks that `agy` is installed and signed in, and offers to install it with Homebrew. |

Claude can also use the `agy-rescue` subagent on its own when it is stuck or wants an independent attempt.

## Requirements

- Claude Code
- Node.js 18 or newer
- The Antigravity CLI (`agy`), signed in. Install it with `brew install --cask antigravity-cli` or from the [product page](https://antigravity.google/product/antigravity-cli), then run `agy` once to sign in.

## Install

In Claude Code:

```text
/plugin marketplace add OrrHsiao/cc-plugin-antigravity
/plugin install agy@orrhsiao
/agy:setup
```

## Usage

```text
/agy:review
/agy:review --base main focus on error handling
/agy:review --background

/agy:adversarial-review
/agy:adversarial-review --base main challenge the retry and rollback strategy
/agy:adversarial-review --background

/agy:rescue the date parser fails on ISO week dates, find out why and fix it
/agy:rescue --read-only explain how the session cache is invalidated
/agy:rescue --resume now add tests for that fix
/agy:rescue --background migrate the API client to the new SDK
/agy:rescue --model gemini-3.8-flash-high --effort low rename getUser to fetchUser everywhere
```

Flags:

| Flag | Applies to | Meaning |
|---|---|---|
| `--background` | review, adversarial-review, rescue | Start a job and return at once. Follow up with `/agy:status` and `/agy:result`. |
| `--base <ref>` | review, adversarial-review | Review `<ref>...HEAD` instead of uncommitted changes. |
| `--scope auto\|working-tree\|branch` | review, adversarial-review | What to review. `auto` picks uncommitted changes when there are any, otherwise the branch. |
| `--resume [conversation-id]` | rescue | Continue the previous agy task, or a specific conversation. |
| `--fresh` | rescue | Start a new conversation. |
| `--read-only` | rescue | Block writes, shell commands, MCP tools and browser actions. |
| `--yolo` | rescue | Pass `--dangerously-skip-permissions` to agy. Use it only for tasks you trust. |
| `--model <slug>`, `--effort <level>` | review, adversarial-review, rescue | Pick an agy model (`agy models` lists them) and reasoning effort. |
| `--timeout <dur>` | review, adversarial-review, rescue | Hard limit for the agy run, for example `30m`. |

## How it works

All commands go through one zero-dependency Node script, `plugins/agy/scripts/agy-companion.mjs`. It runs `agy` in headless mode with `--input-format stream-json --output-format stream-json`: the prompt goes in on stdin, so there are no argument-length or shell-quoting problems, and progress comes back as events.

**Every run is a job.** A detached worker process runs agy and records its events, its result, and the conversation id. A foreground command waits for up to about 9 minutes (Claude Code caps a single shell command at 10). If agy is still working after that, the command hands the job off instead of failing, and `/agy:result` picks it up later.

**Jobs belong to your Claude Code session.** Session hooks tag every job with the session that started it. When the session ends, its unfinished agy jobs are canceled, so agy does not keep running and spending quota after you close Claude Code. `/clear` does not cancel them; they stay reachable through `/agy:status` and `/agy:result`. `/agy:rescue` only offers to continue a task started in the current session; an explicit `--resume` falls back to the repository's latest task.

**Permissions.**

- `/agy:review` and `/agy:adversarial-review` pass deny rules through `--settings`, which last for that one session: `write_file(*)`, `command(*)`, `mcp(*)`, and browser and web access. agy applies deny rules in every permission mode, so the review cannot change your workspace even if your agy settings use `always-proceed`.
- `/agy:rescue` follows your own agy permission settings. Headless agy cannot ask you for approval, so it skips any action that would need it, and the output names those actions and how to allow them.
- `--read-only` applies the review restrictions to a task, except web reading.
- When the plugin restricts a run, it carries over your own `deny` and `ask` rules from `~/.gemini/antigravity-cli/settings.json`, so a restricted run is never looser than your configuration.

**State** (jobs, results, recent conversations per repository) is kept in `~/.cache/cc-plugin-antigravity`. Set `AGY_COMPANION_HOME` to put it somewhere else. Set `AGY_BIN` to use an `agy` that is not on your `PATH`.

## Development

```bash
npm test                                  # unit and end-to-end tests against a fake agy
claude plugin validate plugins/agy        # check the plugin manifest and components
claude --plugin-dir ./plugins/agy         # try the plugin from a local checkout
```

The tests need no network and no agy account. `tests/fake-agy.mjs` implements the parts of agy's stream-json protocol the plugin uses.

## License

[MIT](LICENSE)
