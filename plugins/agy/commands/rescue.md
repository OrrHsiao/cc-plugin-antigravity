---
description: Hand a task, investigation, or fix to Google Antigravity (agy) through the agy rescue subagent
argument-hint: '[--background] [--resume|--fresh] [--read-only] [--yolo] [--model <slug>] [--effort low|medium|high|xhigh|max] [what agy should do]'
allowed-tools: Bash(node:*), AskUserQuestion, Agent
---

Invoke the `agy:agy-rescue` subagent with the `Agent` tool (`subagent_type: "agy:agy-rescue"`), forwarding the user's request as the prompt.
`agy:agy-rescue` is a subagent, not a skill: do not call `Skill(agy:agy-rescue)` (no such skill) or `Skill(agy:rescue)` (that re-enters this command).
The final user-visible response must be agy's output, verbatim.

Raw user request:
$ARGUMENTS

If the request is empty, ask the user what agy should do and stop.

Resume check:
- If the request contains `--resume` or `--fresh`, the user already chose. Do not ask.
- Otherwise run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" resume-candidate --json
```

- If it reports `"available": true`, use `AskUserQuestion` exactly once:
  - `Continue the previous agy task` (its `summary` tells the user what it was)
  - `Start a new agy task`
  - Put `(Recommended)` on "Continue" when the request reads like a follow-up ("continue", "keep going", "now also...", "apply the fix", "dig deeper"); otherwise on "Start a new".
- Add `--resume` to the forwarded request if the user chose continue, `--fresh` if they chose new.
- If it reports `"available": false`, do not ask.

Forwarding rules:
- Forward the request text unchanged, including the flags. The subagent knows how to route them.
- Do not add `--model` or `--effort` unless the user asked for them.
- Do not ask the subagent to inspect files, poll status, fetch results, or do follow-up work of its own.

After the subagent returns:
- Show agy's output verbatim. Do not paraphrase or add commentary before it.
- If agy changed files, say so and list them as reported. Do not silently redo or "fix up" agy's work; if you see a problem, tell the user and ask before changing anything.
- If agy failed or was never invoked, report that and stop. Do not substitute your own answer.
- If the output says agy is missing or not signed in, tell the user to run `/agy:setup`.
