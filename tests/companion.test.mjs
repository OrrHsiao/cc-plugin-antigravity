import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { normalizeArgv, parseArgs, parseDurationMs, splitArgs } from "../plugins/agy/scripts/lib/args.mjs";
import { snapshotTree } from "../plugins/agy/scripts/lib/git.mjs";
import { rewriteFileLinks } from "../plugins/agy/scripts/lib/render.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMPANION = path.join(HERE, "..", "plugins", "agy", "scripts", "agy-companion.mjs");
const SESSION_HOOK = path.join(HERE, "..", "plugins", "agy", "scripts", "session-hook.mjs");
const FAKE_AGY = path.join(HERE, "fake-agy.mjs");

describe("args", () => {
  test("splitArgs handles quotes and escapes", () => {
    assert.deepEqual(splitArgs(`--base main "two words" 'single quoted' a\\ b`), ["--base", "main", "two words", "single quoted", "a b"]);
    assert.deepEqual(splitArgs(`don't stop the user's --base main`), ["don't", "stop", "the", "user's", "--base", "main"]);
    assert.deepEqual(splitArgs(`--base="feature x" C:\\temp`), ["--base=feature x", "C:\\temp"]);
  });

  test("normalizeArgv re-splits a single $ARGUMENTS string", () => {
    assert.deepEqual(normalizeArgv(["--scope branch focus on auth"]), ["--scope", "branch", "focus", "on", "auth"]);
    assert.deepEqual(normalizeArgv([""]), []);
    assert.deepEqual(normalizeArgv(["--read-only", "fix it"]), ["--read-only", "fix it"]);
  });

  test("parseArgs supports optional values and keeps unknown flags as text", () => {
    const id = "cd145cd7-b4f8-4e74-83fc-1bf3468ad174";
    assert.deepEqual(parseArgs(["--resume", id, "go"], { optionalValues: { resume: (v) => v === id } }).flags, { resume: id });
    const bare = parseArgs(["--resume", "keep", "going"], { optionalValues: { resume: (v) => v === id } });
    assert.equal(bare.flags.resume, true);
    assert.deepEqual(bare.positionals, ["keep", "going"]);
    assert.deepEqual(parseArgs(["--frobnicate", "x"], {}).positionals, ["--frobnicate", "x"]);
    assert.equal(parseArgs(["--model=fast"], { values: ["model"] }).flags.model, "fast");
  });

  test("stopAtFirstPositional keeps flags inside prose as prose", () => {
    const spec = { booleans: ["yolo", "read-only"], stopAtFirstPositional: true };
    const parsed = parseArgs(["--read-only", "explain", "why", "--yolo", "is", "risky"], spec);
    assert.deepEqual(parsed.flags, { "read-only": true });
    assert.deepEqual(parsed.positionals, ["explain", "why", "--yolo", "is", "risky"]);
  });

  test("booleans cannot be switched off inline", () => {
    assert.throws(() => parseArgs(["--read-only=false"], { booleans: ["read-only"] }), /does not take a value/);
  });

  test("parseDurationMs", () => {
    assert.equal(parseDurationMs("90"), 90_000);
    assert.equal(parseDurationMs("1h30m"), 5_400_000);
    assert.equal(parseDurationMs("500ms"), 500);
    assert.equal(parseDurationMs(undefined), null);
    assert.throws(() => parseDurationMs("soon"));
  });
});

describe("render", () => {
  test("rewriteFileLinks makes workspace-relative path:line references", () => {
    const root = "/repo";
    assert.equal(rewriteFileLinks("see [a.js](file:///repo/src/a.js#L10-L12)", root), "see `src/a.js:10-12`");
    assert.equal(rewriteFileLinks("[the parser](file:///repo/src/p.ts#L5)", root), "the parser (`src/p.ts:5`)");
    assert.equal(rewriteFileLinks("[x.txt](file:///elsewhere/x.txt)", root), "`/elsewhere/x.txt`");
    assert.equal(rewriteFileLinks("[x](file:///elsewhere/x.txt)", root), "x (`/elsewhere/x.txt`)");
    assert.equal(rewriteFileLinks("[my%20file](file:///repo/my%20file.md)", root), "my%20file (`my file.md`)");
  });
});

describe("companion end to end (fake agy)", () => {
  let tmp;
  let repo;
  let log;
  let env;

  const run = (args, { input, cwd = repo, extraEnv = {} } = {}) => {
    const out = spawnSync(process.execPath, [COMPANION, ...args], {
      cwd,
      input,
      encoding: "utf8",
      env: { ...env, ...extraEnv },
      timeout: 60_000
    });
    return { code: out.status, stdout: out.stdout, stderr: out.stderr };
  };
  const lastCall = () => {
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    return JSON.parse(lines.at(-1));
  };
  const settingsArg = (call) => JSON.parse(call.args[call.args.indexOf("--settings") + 1]);
  const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-plugin-test-"));
    repo = path.join(tmp, "repo");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    log = path.join(tmp, "calls.jsonl");
    fs.chmodSync(FAKE_AGY, 0o755);
    const home = path.join(tmp, "home");
    fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ permissions: { deny: ["read_file(secrets/)"], allow: ["command(git)"] } })
    );
    // Tests may themselves run inside a Claude Code session that has the plugin installed.
    const { AGY_COMPANION_SESSION_ID: _ignored, ...inherited } = process.env;
    env = {
      ...inherited,
      HOME: home,
      AGY_BIN: FAKE_AGY,
      AGY_COMPANION_HOME: path.join(tmp, "state"),
      FAKE_AGY_LOG: log,
      CLAUDE_PLUGIN_DATA: "/nonexistent/codex-openai-codex"
    };
    git("init", "-q");
    fs.writeFileSync(path.join(repo, "a.js"), "export function f(xs) {\n  let s = 0;\n  for (let i = 0; i < xs.length - 1; i++) s += xs[i];\n  return s;\n}\n");
    git("add", ".");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("setup reports a ready, signed-in agy", () => {
    const res = run(["setup", "--json"]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ready, true);
    assert.equal(report.agy.version, "9.9.9-fake");
    assert.equal(report.agy.modelCount, 2);
    assert.ok(report.stateDir.startsWith(path.join(tmp, "state")));
  });

  test("setup explains how to sign in when agy is not authenticated", () => {
    const res = run(["setup"], { extraEnv: { FAKE_AGY_UNAUTHENTICATED: "1" } });
    assert.match(res.stdout, /Sign in once interactively/);
  });

  test("setup reports a missing agy", () => {
    const res = run(["setup", "--json"], { extraEnv: { AGY_BIN: path.join(tmp, "no-such-agy") } });
    const report = JSON.parse(res.stdout);
    assert.equal(report.ready, false);
    assert.equal(report.agy.found, false);
  });

  test("read-only task sends the prompt on stdin with deny rules merged from user settings", () => {
    const prompt = `Explain "quotes" and $HOME and \`ticks\`\nsecond line`;
    const res = run(["task", "--read-only"], { input: prompt });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Handled: Explain "quotes" and \$HOME/);
    assert.match(res.stdout, /`src\/a\.js:10-12`/);
    const call = lastCall();
    assert.equal(call.prompt, prompt);
    assert.ok(call.args.includes("--input-format"));
    const deny = settingsArg(call).permissions.deny;
    for (const rule of ["write_file(*)", "command(*)", "mcp(*)", "read_file(secrets/)"]) assert.ok(deny.includes(rule), rule);
    assert.ok(!deny.includes("read_url(*)"), "read-only tasks may still read the web per user config");
    assert.ok(!call.args.includes("--dangerously-skip-permissions"));
  });

  test("write task reports touched files and commands, and respects user permissions", () => {
    const res = run(["task", "WRITE the fix"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /\*\*Files changed by agy:\*\* `src\/a\.js`/);
    assert.match(res.stdout, /\*\*Commands run:\*\* `npm test --silent`/);
    const call = lastCall();
    assert.ok(!call.args.includes("--settings"));
  });

  test("--resume continues the last task conversation; --resume <id> picks one", () => {
    run(["task", "first"]);
    const cand = JSON.parse(run(["resume-candidate", "--json"]).stdout);
    assert.equal(cand.available, true);
    run(["task", "--resume", "keep going"]);
    let call = lastCall();
    assert.equal(call.args[call.args.indexOf("--conversation") + 1], cand.conversationId);
    assert.equal(call.prompt, "keep going");
    const other = "99999999-8888-4777-8666-555555555555";
    run(["task", "--resume", other, "and then"]);
    call = lastCall();
    assert.equal(call.args[call.args.indexOf("--conversation") + 1], other);
  });

  test("--resume with no history is a usage error", () => {
    const res = run(["task", "--resume", "x"], { extraEnv: { AGY_COMPANION_HOME: path.join(tmp, "empty-state") } });
    assert.equal(res.code, 2);
    assert.match(res.stdout, /no previous agy task/);
  });

  test("denied actions are surfaced with a fix", () => {
    const res = run(["task", "DENIED please"]);
    assert.match(res.stdout, /Permission-denied actions:\*\* `command` \(Bash\)/);
  });

  test("unknown model fails with agy's error and exit 1", () => {
    const res = run(["task", "--model", "bad-model", "hi"]);
    assert.equal(res.code, 1);
    assert.match(res.stdout, /Antigravity run failed:\*\* invalid model selection/);
  });

  test("usage errors", () => {
    assert.equal(run(["task", "--effort", "ultra", "x"]).code, 2);
    assert.equal(run(["task"], { input: "" }).code, 2);
    assert.equal(run(["task", "--read-only", "--yolo", "x"]).code, 2);
    assert.equal(run(["nope"]).code, 2);
  });

  test("review: nothing to review on a clean main", () => {
    const res = run(["review"]);
    assert.match(res.stdout, /Nothing to review/);
  });

  test("review of working tree is read-only, includes untracked files, and renders sorted findings", () => {
    fs.writeFileSync(path.join(repo, "a.js"), fs.readFileSync(path.join(repo, "a.js"), "utf8").replace("let s = 0", "let s = 1"));
    fs.writeFileSync(path.join(repo, "new.js"), "export const added = 42;\n");
    const res = run(["review", "focus on loops"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const call = lastCall();
    assert.ok(call.args.includes("--json-schema"));
    const deny = settingsArg(call).permissions.deny;
    for (const rule of ["write_file(*)", "command(*)", "read_url(*)"]) assert.ok(deny.includes(rule), rule);
    assert.match(call.prompt, /let s = 1/);
    assert.match(call.prompt, /new file: new\.js\nexport const added = 42;/);
    assert.match(call.prompt, /User focus \(weight this heavily\): focus on loops/);
    assert.match(res.stdout, /Verdict:\*\* ⚠️ needs attention/);
    assert.ok(res.stdout.indexOf("[HIGH] Off by one") < res.stdout.indexOf("[LOW] Minor thing"));
    assert.match(res.stdout, /`a\.js:3-4` · confidence 0\.90/);
    assert.match(res.stdout, /See `a\.js:3`\. Do not ship\./);
    git("checkout", "--", "a.js");
    fs.rmSync(path.join(repo, "new.js"));
  });

  test("review --base compares a branch", () => {
    const main = git("rev-parse", "--abbrev-ref", "HEAD").stdout.trim();
    git("checkout", "-qb", "feature");
    fs.writeFileSync(path.join(repo, "b.js"), "export const b = 1;\n");
    git("add", ".");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "add b");
    const res = run(["review", "--base", main]);
    assert.match(res.stdout, new RegExp(`Antigravity review: feature vs ${main}`));
    assert.match(lastCall().prompt, /add b/);
    git("checkout", "-q", main);
  });

  test("adversarial-review uses the adversarial template, review permissions/schema, and renders its own heading", () => {
    fs.writeFileSync(path.join(repo, "a.js"), fs.readFileSync(path.join(repo, "a.js"), "utf8").replace("let s = 0", "let s = 2"));
    try {
      const res = run(["adversarial-review", "--stdin-args"], { input: "challenge the retry assumptions\n" });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      const call = lastCall();
      assert.ok(call.args.includes("--json-schema"));
      assert.match(call.args[call.args.indexOf("--json-schema") + 1], /review-output\.schema\.json$/);
      const deny = settingsArg(call).permissions.deny;
      for (const rule of ["write_file(*)", "command(*)", "read_url(*)"]) assert.ok(deny.includes(rule), rule);
      assert.match(call.prompt, /adversarial code reviewer/i);
      assert.match(call.prompt, /Adversarially review this change:/);
      assert.match(call.prompt, /User focus \(weight this heavily\): challenge the retry assumptions/);
      assert.ok(!/\{\{[A-Z_]+\}\}/.test(call.prompt), "all template placeholders must be filled");
      assert.match(res.stdout, /^# Antigravity adversarial review: uncommitted changes on /m);
      assert.match(res.stdout, /Verdict:\*\* ⚠️ needs attention/);

      const jobId = res.stdout.match(/job `([^`]+)`/)[1];
      assert.ok(jobId.startsWith("review-"), jobId);
      const status = JSON.parse(run(["status", jobId, "--json"]).stdout);
      assert.equal(status.kind, "review");
      const stateDir = JSON.parse(run(["setup", "--json"]).stdout).stateDir;
      const req = JSON.parse(fs.readFileSync(path.join(stateDir, "jobs", jobId, "request.json"), "utf8"));
      assert.equal(req.variant, "adversarial");
      assert.match(run(["result", jobId]).stdout, /^# Antigravity adversarial review: uncommitted changes on /m);
    } finally {
      git("checkout", "--", "a.js");
    }
  });

  test("background job: status, cancel, result", async () => {
    const started = run(["task", "--background", "SLEEP_FOREVER"]);
    const id = started.stdout.match(/job `([^`]+)`/)[1];
    let status;
    for (let i = 0; i < 40; i++) {
      status = JSON.parse(run(["status", id, "--json"]).stdout);
      if (status.status === "running" && status.progress?.lastActivity?.startsWith("run_command")) break;
      await sleep(150);
    }
    assert.equal(status.status, "running");
    const list = run(["status"]).stdout;
    assert.match(list, new RegExp(`\`${id}\` \\| task \\| running`));
    const cancel = run(["cancel"]);
    assert.match(cancel.stdout, new RegExp(`Canceled job \`${id}\``));
    assert.equal(JSON.parse(run(["status", id, "--json"]).stdout).status, "canceled");
    assert.match(run(["result", id]).stdout, /Canceled by user/);
    assert.match(run(["cancel"]).stdout, /No running agy jobs/);
  });

  test("foreground wait hands off to the background when it runs long", async () => {
    const res = run(["task", "--wait-timeout", "500ms", "SLEEP_2S then answer"]);
    assert.match(res.stdout, /still working on job `([^`]+)`/);
    const id = res.stdout.match(/job `([^`]+)`/)[1];
    for (let i = 0; i < 40; i++) {
      if (JSON.parse(run(["status", id, "--json"]).stdout).status === "completed") break;
      await sleep(150);
    }
    assert.match(run(["result", id]).stdout, /Handled: SLEEP_2S then answer/);
  });

  test("prose that mentions flags is never parsed as flags", () => {
    const res = run(["task", "investigate why --yolo is unsafe"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const call = lastCall();
    assert.ok(!call.args.includes("--dangerously-skip-permissions"));
    assert.equal(call.prompt, "investigate why --yolo is unsafe");
    assert.equal(run(["task", "--read-only=false", "x"]).code, 2);
  });

  test("review --stdin-args keeps backticks, quotes and $ in the focus text literal", () => {
    fs.writeFileSync(path.join(repo, "c.js"), "export const c = 3;\n");
    const focus = 'focus on `parseArgs`, don\'t break $HOME, $& or "quoted" bits';
    const res = run(["review", "--stdin-args"], { input: `--scope working-tree ${focus}\n` });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.ok(lastCall().prompt.includes(`User focus (weight this heavily): ${focus}\n`), lastCall().prompt.slice(0, 600));
    fs.rmSync(path.join(repo, "c.js"));
  });

  test("review does not follow untracked symlinks out of the repository", () => {
    const secret = path.join(tmp, "secret.txt");
    fs.writeFileSync(secret, "TOP_SECRET_VALUE\n");
    fs.symlinkSync(secret, path.join(repo, "link.txt"));
    run(["review"]);
    const prompt = lastCall().prompt;
    assert.ok(!prompt.includes("TOP_SECRET_VALUE"));
    assert.match(prompt, /link\.txt \(symlink, not inlined\)/);
    fs.rmSync(path.join(repo, "link.txt"));
  });

  test("restricted runs fail closed when the user's agy settings cannot be parsed", () => {
    const home = path.join(tmp, "bad-home");
    fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
    const file = path.join(home, ".gemini", "antigravity-cli", "settings.json");
    fs.writeFileSync(file, "{ not json");
    const before = fs.readFileSync(log, "utf8").length;
    const res = run(["task", "--read-only", "x"], { extraEnv: { HOME: home } });
    assert.equal(res.code, 1);
    assert.match(res.stdout, /refusing to run a restricted agy session/);
    assert.equal(fs.readFileSync(log, "utf8").length, before, "agy must not be started");
    // JSONC with comments and trailing commas is accepted and its rules kept
    fs.writeFileSync(file, '{\n  // mine\n  "permissions": { "deny": ["read_file(.env)",], /* x */ },\n}\n');
    assert.equal(run(["task", "--read-only", "x"], { extraEnv: { HOME: home } }).code, 0);
    assert.ok(settingsArg(lastCall()).permissions.deny.includes("read_file(.env)"));
  });

  test("a running job whose pid is not our worker is reconciled as failed", () => {
    const state = JSON.parse(run(["setup", "--json"]).stdout).stateDir;
    const id = "task-20000101-000000-dead";
    const dir = path.join(state, "jobs", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "request.json"), "{}");
    fs.writeFileSync(
      path.join(dir, "job.json"),
      JSON.stringify({ id, kind: "task", status: "running", pid: process.pid, createdAt: "2000-01-01T00:00:00.000Z", summary: "x", progress: {} })
    );
    const job = JSON.parse(run(["status", id, "--json"]).stdout);
    assert.equal(job.status, "failed");
    assert.match(job.error, /exited without recording/);
    assert.match(run(["cancel", id]).stdout, /already failed/);
  });

  const hook = (mode, input, extraEnv = {}) =>
    spawnSync(process.execPath, [SESSION_HOOK, mode], {
      cwd: repo,
      input: typeof input === "string" ? input : JSON.stringify(input),
      encoding: "utf8",
      env: { ...env, ...extraEnv },
      timeout: 60_000
    });

  test("SessionStart exports the session id for later Bash commands", () => {
    const envFile = path.join(tmp, "claude-env.sh");
    fs.writeFileSync(envFile, "");
    const res = hook("start", { session_id: "sess-'quoted'" }, { CLAUDE_ENV_FILE: envFile });
    assert.equal(res.status, 0, res.stderr);
    const sourced = spawnSync("sh", ["-c", '. "$1"; printf %s "$AGY_COMPANION_SESSION_ID"', "sh", envFile], { encoding: "utf8" });
    assert.equal(sourced.stdout, "sess-'quoted'");
  });

  test("resume offers only the current session's task; explicit --resume falls back to the repository's latest", () => {
    const s1 = { AGY_COMPANION_SESSION_ID: "session-one" };
    const s2 = { AGY_COMPANION_SESSION_ID: "session-two" };
    const other = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    run(["task", "--resume", other, "from session one"], { extraEnv: s1 });
    assert.equal(JSON.parse(run(["resume-candidate", "--json"], { extraEnv: s2 }).stdout).available, false);
    assert.equal(JSON.parse(run(["resume-candidate", "--json"], { extraEnv: s1 }).stdout).conversationId, other);
    run(["task", "--resume", "continue it"], { extraEnv: s2 });
    const call = lastCall();
    assert.equal(call.args[call.args.indexOf("--conversation") + 1], other);
  });

  test("SessionEnd cancels only that session's unfinished jobs, and not on /clear", async () => {
    const start = (session) =>
      run(["task", "--background", "SLEEP_FOREVER"], { extraEnv: { AGY_COMPANION_SESSION_ID: session } }).stdout.match(/job `([^`]+)`/)[1];
    const ending = start("session-ending");
    const cleared = start("session-cleared");
    const survivor = start("session-other");
    const statusOf = (id) => JSON.parse(run(["status", id, "--json"]).stdout).status;
    for (let i = 0; i < 40 && [ending, cleared, survivor].some((id) => statusOf(id) !== "running"); i++) await sleep(150);

    const started = Date.now();
    assert.equal(hook("end", { session_id: "session-ending", reason: "prompt_input_exit" }).status, 0);
    assert.ok(Date.now() - started < 2_000, "SessionEnd must return quickly; Claude Code does not wait for it");
    assert.equal(hook("end", { session_id: "session-cleared", reason: "clear" }).status, 0);
    for (let i = 0; i < 60 && statusOf(ending) !== "canceled"; i++) await sleep(150);
    assert.equal(statusOf(ending), "canceled");
    assert.equal(statusOf(cleared), "running");
    assert.equal(statusOf(survivor), "running");
    run(["cancel", cleared]);
    run(["cancel", survivor]);
    assert.equal(statusOf(survivor), "canceled");
  });

  test("session hooks never fail the session on bad input", () => {
    assert.equal(hook("end", "not json").status, 0);
    assert.equal(hook("start", "{}").status, 0);
  });

  test("review gate: reviews only the turn's changes, blocks at most twice, never traps the user", () => {
    const S = "gate-session";
    // Anything UserPromptSubmit prints becomes Claude context, so it must print nothing.
    const prompt = () => {
      const res = hook("prompt", { session_id: S, cwd: repo, prompt: "do it" });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, "");
      return res;
    };
    const stop = (extraEnv = {}, msg = "I changed things.") =>
      hook("stop", { session_id: S, cwd: repo, last_assistant_message: msg }, extraEnv);
    const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").length;
    const turnFile = path.join(repo, "turn.js");
    const earlierFile = path.join(repo, "earlier.js");
    try {
      // Off by default: changed files never reach agy.
      assert.equal(JSON.parse(run(["setup", "--json"]).stdout).reviewGate, false);
      prompt();
      fs.writeFileSync(earlierFile, "export const earlier = 1;\n"); // uncommitted before the gate turns on
      let n = calls();
      assert.equal(stop().stdout, "");
      assert.equal(calls(), n);

      const on = JSON.parse(run(["setup", "--json", "--enable-review-gate"], { extraEnv: { AGY_COMPANION_SESSION_ID: S } }).stdout);
      assert.equal(on.reviewGate, true);
      assert.equal(on.reviewGateChange, "enabled");

      // A turn that changes nothing never calls agy.
      prompt();
      n = calls();
      assert.equal(stop().stdout, "");
      assert.equal(calls(), n);

      // A turn that changes a file: agy sees only that turn's diff, read-only, and the stop is blocked.
      prompt();
      fs.writeFileSync(turnFile, "export const turn = 2;\n");
      let out = JSON.parse(stop({}, "Added turn.js.").stdout);
      assert.equal(out.decision, "block");
      assert.match(out.reason, /round 1 of 2/);
      assert.match(out.reason, /\[HIGH\] Off by one/);
      const call = lastCall();
      assert.match(call.prompt, /export const turn = 2;/);
      assert.ok(!call.prompt.includes("earlier = 1"), "changes from before the turn are not reviewed");
      assert.match(call.prompt, /Added turn\.js\./);
      assert.ok(settingsArg(call).permissions.deny.includes("write_file(*)"));
      assert.equal(git("diff", "--cached", "--name-only").stdout, "", "snapshots must not touch the real index");

      // Claude answers without changing anything (explains why): let through, no second review.
      n = calls();
      out = JSON.parse(stop({}, "The user asked for this exact code.").stdout);
      assert.equal(out.decision, undefined);
      assert.match(out.systemMessage, /no further changes after the review/);
      assert.equal(calls(), n);

      // Still flagged after a "fix": blocked once more, then let through.
      fs.writeFileSync(turnFile, "export const turn = 3;\n");
      assert.match(JSON.parse(stop().stdout).reason, /round 2 of 2/);
      fs.writeFileSync(turnFile, "export const turn = 4;\n");
      out = JSON.parse(stop().stdout);
      assert.equal(out.decision, undefined);
      assert.match(out.systemMessage, /after 2 rounds/);

      // An approving review lets Claude stop, with a note.
      prompt();
      fs.writeFileSync(turnFile, "// GATE_APPROVE\n");
      out = JSON.parse(stop().stdout);
      assert.equal(out.decision, undefined);
      assert.match(out.systemMessage, /no blocking issues/);

      // A review without usable structured output is reported, not mistaken for "no issues".
      prompt();
      fs.writeFileSync(turnFile, "// GATE_GARBAGE\n");
      out = JSON.parse(stop().stdout);
      assert.equal(out.decision, undefined);
      assert.match(out.systemMessage, /no usable review result/);

      // A failed snapshot at the start of a turn wipes the previous turn's record
      // instead of letting Stop reuse it.
      prompt();
      fs.writeFileSync(path.join(repo, "blocked.js"), "export const blockedAgain = 1;\n"); // a diff free of fake-agy markers
      assert.equal(JSON.parse(stop().stdout).decision, "block");
      const unreadable = path.join(repo, "unreadable.txt");
      fs.writeFileSync(unreadable, "x");
      fs.chmodSync(unreadable, 0o000);
      try {
        prompt(); // git add fails on the unreadable file, so there is no snapshot
        n = calls();
        assert.equal(stop().stdout, "", "no base for this turn: nothing to review, no stale message");
        assert.equal(calls(), n);
      } finally {
        fs.chmodSync(unreadable, 0o644);
        fs.rmSync(unreadable);
      }

      // agy failing never traps the user.
      prompt();
      fs.writeFileSync(turnFile, "export const broken = 1;\n");
      out = JSON.parse(stop({ AGY_BIN: path.join(tmp, "missing-agy") }).stdout);
      assert.equal(out.decision, undefined);
      assert.match(out.systemMessage, /could not run/);

      // Off again; turn records are dropped.
      const off = JSON.parse(run(["setup", "--json", "--disable-review-gate"]).stdout);
      assert.equal(off.reviewGate, false);
      assert.ok(!fs.existsSync(path.join(off.stateDir, "gate")));
      prompt();
      fs.writeFileSync(turnFile, "export const off = 1;\n");
      n = calls();
      assert.equal(stop().stdout, "");
      assert.equal(calls(), n);
    } finally {
      fs.rmSync(turnFile, { force: true });
      fs.rmSync(earlierFile, { force: true });
      fs.rmSync(path.join(repo, "blocked.js"), { force: true });
      run(["setup", "--json", "--disable-review-gate"]);
    }
  });

  test("status --wait waits for a job and shows its output", () => {
    const jobOf = (res) => res.stdout.match(/job `([^`]+)`/)[1];
    const statusOf = (id) => JSON.parse(run(["status", id, "--json"]).stdout).status;

    // A specific job.
    const id = jobOf(run(["task", "--background", "SLEEP_2S then answer"]));
    const waited = run(["status", id, "--wait"]);
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(waited.stdout, /Handled: SLEEP_2S then answer/);
    // Already finished: returns at once with the output.
    assert.match(run(["status", id, "--wait"]).stdout, /Handled: SLEEP_2S then answer/);

    // No id: the newest unfinished job of this session wins over a newer one from another session.
    const mine = { AGY_COMPANION_SESSION_ID: "wait-mine" };
    jobOf(run(["task", "--background", "SLEEP_2S mine"], { extraEnv: mine }));
    const other = jobOf(run(["task", "--background", "SLEEP_FOREVER other"], { extraEnv: { AGY_COMPANION_SESSION_ID: "wait-other" } }));
    assert.match(run(["status", "--wait"], { extraEnv: mine }).stdout, /Handled: SLEEP_2S mine/);

    // Timeout: the job keeps running and the output says how to pick it up.
    const timedOut = run(["status", other, "--wait", "--timeout", "500ms"]);
    assert.match(timedOut.stdout, /still working on job/);
    assert.match(timedOut.stdout, new RegExp(`/agy:status ${other} --wait`));
    assert.equal(statusOf(other), "running");
    run(["cancel", other]);

    assert.match(run(["status", "--wait"]).stdout, /No running agy jobs/);
    assert.equal(run(["status", "--timeout", "5s"]).code, 2, "--timeout without --wait is a usage error");
  });

  test("the review gate cannot be enabled outside a git repository", () => {
    const plain = fs.mkdtempSync(path.join(tmp, "plain-"));
    const res = run(["setup", "--json", "--enable-review-gate"], { cwd: plain });
    assert.equal(res.code, 2);
    assert.match(res.stdout, /needs a git repository/);
  });

  test("state ignores another plugin's CLAUDE_PLUGIN_DATA", () => {
    const report = JSON.parse(run(["setup", "--json"], { extraEnv: { AGY_COMPANION_HOME: "" } }).stdout);
    assert.ok(!report.stateDir.includes("codex-openai-codex"), report.stateDir);
  });
});

describe("snapshots", () => {
  test("never break a split-index repository's real index", () => {
    // Regression: a plain `git add` on a copy of a split index writes a new
    // shared index and expires the one the real index still points to.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-split-"));
    const g = (...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    try {
      g("init", "-q");
      g("config", "core.splitIndex", "true");
      g("config", "splitIndex.sharedIndexExpire", "now");
      for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), `${i}\n`);
      g("add", ".");
      g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
      for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), "changed\n");
      for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, `u${i}.txt`), "new\n");
      g("add", "f1.txt");
      const before = g("diff", "--cached", "--name-only").stdout;
      const tree = snapshotTree(dir);
      assert.match(tree, /^[0-9a-f]{40,64}$/);
      const status = g("status", "--short");
      assert.equal(status.status, 0, status.stderr);
      assert.equal(g("diff", "--cached", "--name-only").stdout, before);
      assert.equal(snapshotTree(dir), tree, "same working tree, same snapshot");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
