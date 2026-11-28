---
description: Show the output of a finished agy job (the latest one by default)
argument-hint: '[job-id]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" result "$ARGUMENTS"`

Present the full output above to the user. Do not summarize or condense it. Keep file paths, line numbers, findings, the conversation id, and follow-up commands exactly as shown.
If it is a review with findings, stop afterwards and ask which findings, if any, the user wants fixed. Do not apply fixes on your own.
