---
description: Show running and recent agy jobs for this repository
argument-hint: '[job-id] [--all]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" status "$ARGUMENTS"`

Show the output above to the user as-is. If it is a table, keep it as a single Markdown table with no extra prose around it.
