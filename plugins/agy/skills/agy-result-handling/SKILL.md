---
name: agy-result-handling
description: Internal guidance for presenting agy companion output (reviews, delegated tasks, job results) back to the user
user-invocable: false
---

# Presenting agy output

- Show the companion output verbatim. Keep its structure, ordering, file paths and line numbers exactly as printed.
- Reviews: findings are already ordered by severity. After showing them, stop and ask which findings, if any, the user wants fixed. Never apply fixes from a review on your own, even obvious ones.
- Delegated tasks: if the output lists "Files changed by agy", say plainly that agy edited those files. Do not silently redo, revert or polish agy's edits; if something looks wrong, tell the user and ask first.
- If the output lists permission-denied actions, mention that agy skipped them and repeat the suggested fix (an allow rule, or `--yolo` if the user trusts the task).
- A "still working" message means the job is running in the background. Point to `/agy:status <job> --wait` (waits and shows the output) or `/agy:result <job>`; do not poll in a loop.
- If agy failed, show the error and stop. Do not substitute your own implementation or answer for agy's.
- If agy is missing or not signed in, direct the user to `/agy:setup`.
