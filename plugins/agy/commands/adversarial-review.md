---
description: Get a read-only adversarial code review that challenges design choices, assumptions, and failure modes from Google Antigravity (agy)
argument-hint: '[--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <slug>] [--effort low|medium|high|xhigh|max] [focus ...]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Run an adversarial Antigravity review of the local git changes through the agy companion. Instead of only hunting surface bugs, agy challenges the chosen approach, design tradeoffs, hidden assumptions, and hard-to-detect failure modes to surface the strongest reasons the change should not ship yet.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraints:
- This command is review-only. agy runs with writes, shell commands, MCP and network blocked, so it cannot change the workspace.
- Do not fix issues, apply patches, or say you are about to make changes.
- Your only job is to run the review and return agy's output.

Run exactly one Bash call with a 10 minute timeout. Put the raw arguments, unchanged, between the quoted heredoc markers, so quotes, backticks and `$` in them never reach the shell:

```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" adversarial-review --stdin-args <<'AGY_ARGS_EOF'
$ARGUMENTS
AGY_ARGS_EOF`,
  description: "Antigravity adversarial review",
  timeout: 600000
})
```

Flags must come before any focus text (`--base main check the retry logic`, not `check the retry logic --base main`).

What the companion does:
- `--scope auto` (default) reviews uncommitted changes (including untracked files) when the working tree is dirty, otherwise the current branch against its base. `--base <ref>` reviews `<ref>...HEAD`.
- Any text after the flags is a review focus that agy weights heavily.
- `--background` returns immediately with a job id; the user follows up with `/agy:status` and `/agy:result`.
- Without `--background` it waits up to about 9 minutes, then leaves the review running as a background job and says how to fetch it. That is expected, not a failure.

Output rules:
- Return the command stdout exactly as-is. Do not paraphrase, summarize, reorder, or add commentary before it.
- Keep file paths and line numbers exactly as reported.
- If the output says agy is missing or not signed in, tell the user to run `/agy:setup` and stop.
- After the output, stop. If there are findings, ask the user which ones, if any, they want fixed. Never apply fixes from a review on your own, even obvious ones.
