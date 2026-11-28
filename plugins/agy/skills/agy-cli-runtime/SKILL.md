---
name: agy-cli-runtime
description: Internal contract for calling the agy companion task runtime from the agy-rescue subagent
user-invocable: false
---

# agy companion runtime

Use this skill only inside the `agy:agy-rescue` subagent.

## The one call

Pass the task text on stdin through a quoted heredoc, so quotes, backticks and `$` in the text reach agy untouched:

```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" task [flags] <<'AGY_TASK_EOF'
<task text>
AGY_TASK_EOF`,
  description: "Delegate task to Antigravity",
  timeout: 600000
})
```

Keep the heredoc delimiter quoted (`<<'AGY_TASK_EOF'`). If the task text itself contains a line that is exactly `AGY_TASK_EOF`, pick another delimiter.

## Flags

| Flag | Meaning |
|---|---|
| `--background` | Start a background job and return its id immediately. |
| `--resume` | Continue the most recent agy task conversation in this repository. `--resume <conversation-id>` continues a specific one. |
| `--fresh` | Start a new conversation even if the text sounds like a follow-up. |
| `--read-only` | Block file writes, shell commands, MCP tools and browser actions for this run. |
| `--yolo` | Pass `--dangerously-skip-permissions` to agy. Only when the user explicitly asked. |
| `--model <slug>` | agy model slug, for example `gemini-3.8-flash-high` (`agy models` lists them). |
| `--effort <level>` | `low`, `medium`, `high`, `xhigh` or `max`. |
| `--timeout <dur>` | Hard limit for the agy run, for example `30m`. Default: none. |

Without `--background`, the companion waits up to about 9 minutes. If agy is still working by then, it prints the job id and leaves agy running. Return that message as-is; it is not a failure.

Permissions: without `--read-only` or `--yolo`, agy follows the user's own agy settings. Actions that would need an approval prompt are skipped (headless agy cannot ask), and the output lists them.

## Shaping the prompt

agy starts with no knowledge of this Claude conversation. A good forwarded prompt states:

1. The goal, in one or two sentences.
2. The relevant context the user gave: file paths, error messages, failing commands, what has already been tried.
3. Constraints: files or areas not to touch, style to follow, whether to add tests.
4. How to finish: verify the change (run the tests or the reproducer), then summarize what changed and anything left undone.

Keep the user's own words and constraints. Do not invent requirements, and do not research the repository yourself to fill in gaps.
