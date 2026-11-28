---
description: Show running and recent agy jobs for this repository, or wait for one to finish
argument-hint: '[job-id] [--wait [--timeout <dur>]] [--all]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Raw slash-command arguments:
`$ARGUMENTS`

Run exactly one Bash call with a 10 minute timeout, passing the arguments through unchanged:

```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" status "$ARGUMENTS"`,
  description: "agy job status",
  timeout: 600000
})
```

What the companion does:
- Without `--wait`: prints a table of recent jobs, or the details of one job, and returns at once.
- With `--wait`: blocks until the job finishes (without a job id, the newest unfinished job), then prints that job's full output. It waits at most about 9 minutes, or `--timeout` if shorter; after that the job keeps running and the output says how to pick it up.

Output rules:
- A table: show it as a single Markdown table with no extra prose around it.
- Anything else: show it to the user as-is. Do not summarize or condense a job's output; keep file paths, line numbers, findings and follow-up commands exactly as printed.
- If the output is a review with findings, stop afterwards and ask which findings, if any, the user wants fixed. Do not apply fixes on your own.
- Do not call status again to poll. One call per command.
