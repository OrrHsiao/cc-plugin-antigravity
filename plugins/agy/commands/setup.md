---
description: Check that the Antigravity CLI (agy) is installed and signed in, and turn the review gate on or off
argument-hint: '[--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(node:*), Bash(brew install --cask antigravity-cli), AskUserQuestion
---

Raw slash-command arguments:
`$ARGUMENTS`

Run, passing through only the flags `--enable-review-gate` or `--disable-review-gate` if the user gave one:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" setup --json [--enable-review-gate|--disable-review-gate]
```

Then, based on the JSON:

- If `agy.found` is false and `installCommand` is set:
  - Use `AskUserQuestion` exactly once with two options, install first:
    - `Install Antigravity CLI (Recommended)`
    - `Skip for now`
  - If the user chooses install, run `brew install --cask antigravity-cli`, then rerun the setup command above (without the review-gate flag, which is already saved).
- If `agy.found` is false and `installCommand` is null, do not try to install anything. Point the user to https://antigravity.google/product/antigravity-cli.
- If agy is installed but `agy.authenticated` is false, tell the user to sign in once interactively by typing `! agy` in the prompt, completing the login, exiting agy, and running `/agy:setup` again. Do not attempt any other login flow.

Finally run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" setup
```

and show its output to the user as-is.

About the review gate (only explain if the user asks or just toggled it): it is a per-repository setting, off by default. When it is on and Claude ends a turn that changed files, agy reviews exactly that turn's changes, read-only. If agy finds a real problem, Claude is sent back to fix it, at most twice per turn. Turns that change no files never call agy.
