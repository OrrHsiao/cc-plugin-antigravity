---
description: Check that the Antigravity CLI (agy) is installed and signed in
allowed-tools: Bash(node:*), Bash(brew install --cask antigravity-cli), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" setup --json
```

Then, based on the JSON:

- If `agy.found` is false and `installCommand` is set:
  - Use `AskUserQuestion` exactly once with two options, install first:
    - `Install Antigravity CLI (Recommended)`
    - `Skip for now`
  - If the user chooses install, run `brew install --cask antigravity-cli`, then rerun the setup command above.
- If `agy.found` is false and `installCommand` is null, do not try to install anything. Point the user to https://antigravity.google/product/antigravity-cli.
- If agy is installed but `agy.authenticated` is false, tell the user to sign in once interactively by typing `! agy` in the prompt, completing the login, exiting agy, and running `/agy:setup` again. Do not attempt any other login flow.

Finally run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" setup
```

and show its output to the user as-is.
