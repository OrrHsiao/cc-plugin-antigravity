# Changelog

## Unreleased

- `/agy:adversarial-review`: read-only adversarial review that challenges design choices, tradeoffs, hidden assumptions, and hard-to-detect failure modes.

## 0.1.0

First release.

- `/agy:review`: read-only review of uncommitted changes or a branch, with structured findings.
- `/agy:rescue` and the `agy-rescue` subagent: delegate tasks to agy, with `--resume`, `--read-only`, `--yolo`, `--model` and `--effort`.
- Background jobs with `/agy:status`, `/agy:result` and `/agy:cancel`; foreground runs hand off to a background job instead of hitting Claude Code's shell timeout.
- `/agy:setup`: install and sign-in checks.
