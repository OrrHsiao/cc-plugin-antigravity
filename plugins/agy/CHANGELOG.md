# Changelog

## 0.4.1

- README: a "Data and privacy" section listing what agy is sent and what the plugin keeps on your machine, and a note that the plugin is for Claude Code only.
- `plugin.json`: `icon` and `supportUrl` for directory listings.

## 0.4.0

- `/agy:status --wait [--timeout <dur>]`: wait for a job (by default the newest unfinished one) to finish, then show its output.

## 0.3.0

- Optional review gate (`/agy:setup --enable-review-gate`, per repository, off by default). When Claude ends a turn that changed files, agy reviews that turn's changes, read-only, and can send Claude back to fix real problems, at most twice per turn. Turns without file changes never call agy.

## 0.2.0

- `/agy:adversarial-review`: read-only adversarial review that challenges design choices, tradeoffs, hidden assumptions, and hard-to-detect failure modes.
- Jobs belong to the Claude Code session that started them. When the session ends (but not on `/clear`), its unfinished agy jobs are canceled instead of running on unattended.
- `/agy:rescue` only offers to continue a task from the current session; an explicit `--resume` still falls back to the repository's latest task.
- State now always lives in `~/.cache/cc-plugin-antigravity`.

## 0.1.0

First release.

- `/agy:review`: read-only review of uncommitted changes or a branch, with structured findings.
- `/agy:rescue` and the `agy-rescue` subagent: delegate tasks to agy, with `--resume`, `--read-only`, `--yolo`, `--model` and `--effort`.
- Background jobs with `/agy:status`, `/agy:result` and `/agy:cancel`; foreground runs hand off to a background job instead of hitting Claude Code's shell timeout.
- `/agy:setup`: install and sign-in checks.
