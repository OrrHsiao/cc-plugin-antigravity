#!/usr/bin/env node
// agy companion: the single entry point the agy Claude Code plugin calls.
//
//   setup [--json] [--enable-review-gate|--disable-review-gate]
//   task [--background|--wait] [--read-only] [--resume [id]|--fresh] [--model m] [--effort e]
//        [--timeout 30m] [--yolo] [task text...]          (task text may also come on stdin)
//   review [--background|--wait] [--base ref] [--scope auto|working-tree|branch]
//          [--model m] [--effort e] [focus text...]
//   adversarial-review [--background|--wait] [--base ref] [--scope auto|working-tree|branch]
//                      [--model m] [--effort e] [focus text...]
//   status [job-id] [--all] [--json] [--wait [--timeout 5m]]
//   result [job-id]
//   cancel [job-id]
//   resume-candidate [--json]

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isConversationId, normalizeArgv, parseArgs, parseDurationMs, splitArgsWithOffsets, UsageError } from "./lib/args.mjs";
import { probeAgy, restrictedSettings, SettingsError } from "./lib/agy.mjs";
import { recordTurnStart } from "./lib/gate.mjs";
import { collectReviewContext, isGitRepo } from "./lib/git.mjs";
import { cancelJob, readJobResult, runWorker, startJob, waitForJob } from "./lib/jobs.mjs";
import { formatDuration, formatTokens } from "./lib/render.mjs";
import { currentSessionId, TERMINAL_STATUSES, Workspace } from "./lib/state.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const DEFAULT_WAIT_MS = Number(process.env.AGY_COMPANION_WAIT_MS) || 540_000; // under Claude Code's 10 min Bash cap

function out(text) {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function readStdin(idleMs = 1500) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    let started = false;
    const finish = () => {
      clearTimeout(timer);
      process.stdin.removeAllListeners();
      process.stdin.destroy();
      resolve(data);
    };
    // Nothing on stdin and no EOF (an inherited, never-closed pipe): don't hang.
    const timer = setTimeout(() => {
      if (!started) finish();
    }, idleMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      started = true;
      data += chunk;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function validateRuntimeFlags(flags) {
  if (flags.effort !== undefined && !EFFORTS.has(flags.effort)) {
    throw new UsageError(`--effort must be one of: ${[...EFFORTS].join(", ")}`);
  }
  return {
    model: typeof flags.model === "string" ? flags.model : null,
    effort: flags.effort ?? null,
    timeoutMs: parseDurationMs(flags.timeout),
    waitMs: parseDurationMs(flags["wait-timeout"]) ?? DEFAULT_WAIT_MS
  };
}

function elapsed(job) {
  const start = Date.parse(job.startedAt ?? job.createdAt);
  const end = job.finishedAt ? Date.parse(job.finishedAt) : Date.now();
  return formatDuration((end - start) / 1000);
}

function stillRunningMessage(job) {
  const p = job.progress ?? {};
  return [
    `agy is still working on job \`${job.id}\` (${elapsed(job)} so far, ${p.toolCalls ?? 0} tool calls, last: ${p.lastActivity ?? "starting"}).`,
    "It keeps running in the background; nothing was lost.",
    `Wait for it with \`/agy:status ${job.id} --wait\`, or fetch the output later with \`/agy:result ${job.id}\`.`
  ].join("\n");
}

async function dispatchJob(workspace, kind, request, { background, waitMs }) {
  const job = startJob(workspace, kind, request);
  if (background) {
    out(
      [
        `Started agy ${kind} in the background as job \`${job.id}\`.`,
        `Check progress with \`/agy:status ${job.id}\`, wait for it with \`/agy:status ${job.id} --wait\`, or stop it with \`/agy:cancel ${job.id}\`.`
      ].join("\n")
    );
    return 0;
  }
  const finished = await waitForJob(workspace, job.id, waitMs);
  if (!finished || !TERMINAL_STATUSES.has(finished.status)) {
    out(stillRunningMessage(finished ?? job));
    return 0;
  }
  const rendered = readJobResult(workspace, job.id);
  out(rendered ?? `Job \`${job.id}\` ${finished.status}${finished.error ? `: ${finished.error}` : ""}.`);
  return finished.status === "completed" ? 0 : 1;
}

// ---------------------------------------------------------------- task

async function cmdTask(argv) {
  const { flags, positionals } = parseArgs(argv, {
    booleans: ["background", "wait", "read-only", "write", "fresh", "yolo"],
    values: ["model", "effort", "timeout", "wait-timeout"],
    optionalValues: { resume: isConversationId },
    stopAtFirstPositional: true
  });
  const runtime = validateRuntimeFlags(flags);
  const workspace = new Workspace(process.cwd());

  let prompt = positionals.join(" ").trim();
  if (!prompt) prompt = (await readStdin()).trim();
  if (!prompt) throw new UsageError("No task text. Pass it as arguments or on stdin.");

  let conversationId = null;
  if (flags.resume && !flags.fresh) {
    if (typeof flags.resume === "string") {
      conversationId = flags.resume;
    } else {
      // An explicit --resume prefers this Claude session's task, then the repository's latest.
      const last = workspace.lastConversation("task", currentSessionId()) ?? workspace.lastConversation("task");
      if (!last) throw new UsageError("There is no previous agy task in this workspace to resume. Start a new one without --resume.");
      conversationId = last.conversationId;
    }
  }
  if (flags["read-only"] && flags.yolo) throw new UsageError("--read-only and --yolo cannot be combined.");
  if (flags["read-only"]) restrictedSettings("readOnly"); // fail now, not inside the worker

  const request = {
    kind: "task",
    sessionId: currentSessionId(),
    cwd: workspace.root,
    prompt,
    summary: prompt.replace(/\s+/g, " ").slice(0, 120),
    model: runtime.model,
    effort: runtime.effort,
    timeoutMs: runtime.timeoutMs,
    conversationId,
    permissionProfile: flags["read-only"] ? "readOnly" : null,
    skipPermissions: Boolean(flags.yolo)
  };
  return dispatchJob(workspace, "task", request, { background: Boolean(flags.background), waitMs: runtime.waitMs });
}

// ---------------------------------------------------------------- review

async function runReview(argv, { variant, templateFile, title, summaryPrefix }) {
  // `--stdin-args`: the slash command passes $ARGUMENTS through a quoted heredoc,
  // so backticks, quotes and `$` in the focus text never reach a shell.
  let tokens = argv;
  let raw = null;
  if (argv[0] === "--stdin-args") {
    raw = (await readStdin()).trim();
    tokens = splitArgsWithOffsets(raw);
  }
  const { flags, positionals } = parseArgs(raw === null ? tokens : tokens.map((t) => t.value), {
    booleans: ["background", "wait"],
    values: ["base", "scope", "model", "effort", "timeout", "wait-timeout"],
    stopAtFirstPositional: true
  });
  // Focus text is taken verbatim from the raw string, quotes and all.
  const flagTokenCount = tokens.length - positionals.length;
  const focus = raw !== null && positionals.length ? raw.slice(tokens[flagTokenCount].start).trim() : positionals.join(" ").trim();
  const runtime = validateRuntimeFlags(flags);
  const scope = flags.scope ?? "auto";
  if (!["auto", "working-tree", "branch"].includes(scope)) {
    throw new UsageError("--scope must be auto, working-tree, or branch.");
  }
  restrictedSettings("review"); // fail now, not inside the worker
  const workspace = new Workspace(process.cwd());
  const context = collectReviewContext(workspace.root, { scope, base: flags.base ?? null });
  if (context.empty) {
    out(`Nothing to review: ${context.reason}`);
    return 0;
  }

  const template = fs.readFileSync(path.join(PLUGIN_ROOT, "prompts", templateFile), "utf8");
  const contextText = context.sections.map((s) => `### ${s.title}\n\`\`\`\n${s.body}\n\`\`\``).join("\n\n");
  const fill = {
    "{{TARGET}}": context.label,
    "{{WORKSPACE}}": workspace.root,
    "{{FOCUS}}": focus ? `User focus (weight this heavily): ${focus}` : "",
    "{{TRUNCATION_NOTE}}": context.truncated ? "4. The diff was truncated. Read the changed files listed in the status/stat section directly." : "",
    "{{CONTEXT}}": contextText
  };
  // Function replacements: `$&`, `$'` etc. in user text or diffs must stay literal.
  const prompt = template.replace(/\{\{[A-Z_]+\}\}/g, (key) => fill[key] ?? key);

  const request = {
    kind: "review",
    sessionId: currentSessionId(),
    variant,
    title,
    cwd: workspace.root,
    prompt,
    target: context.label,
    summary: `${summaryPrefix} ${context.label}${focus ? `: ${focus}` : ""}`.slice(0, 120),
    model: runtime.model,
    effort: runtime.effort,
    timeoutMs: runtime.timeoutMs,
    permissionProfile: "review",
    jsonSchemaPath: path.join(PLUGIN_ROOT, "schemas", "review-output.schema.json")
  };
  return dispatchJob(workspace, "review", request, { background: Boolean(flags.background), waitMs: runtime.waitMs });
}

function cmdReview(argv) {
  return runReview(argv, {
    variant: "review",
    templateFile: "review.md",
    title: "Antigravity review",
    summaryPrefix: "review"
  });
}

function cmdAdversarialReview(argv) {
  return runReview(argv, {
    variant: "adversarial",
    templateFile: "adversarial-review.md",
    title: "Antigravity adversarial review",
    summaryPrefix: "adversarial review"
  });
}

// ---------------------------------------------------------------- status / result / cancel

function pickJob(workspace, id, predicate) {
  if (id) {
    const job = workspace.readJob(id);
    if (!job) throw new UsageError(`No job \`${id}\` in this workspace. Run /agy:status to list jobs.`);
    return job;
  }
  return workspace.listJobs().find(predicate) ?? null;
}

// --wait: block until the job finishes, then show its output. Without a job id,
// wait for the newest unfinished job, preferring this Claude session's. Capped
// below Claude Code's 10-minute shell limit; past that the job keeps running
// and the caller is told how to pick it up.
async function waitAndShow(workspace, id, flags) {
  const waitMs = Math.min(parseDurationMs(flags.timeout) ?? DEFAULT_WAIT_MS, DEFAULT_WAIT_MS);
  const unfinished = (j) => !TERMINAL_STATUSES.has(j.status);
  const session = currentSessionId();
  const jobs = id ? [] : workspace.listJobs();
  const job = id
    ? pickJob(workspace, id)
    : (session && jobs.find((j) => unfinished(j) && j.sessionId === session)) || jobs.find(unfinished) || null;
  if (!job) return out("No running agy jobs in this workspace. `/agy:result` shows the latest finished one."), 0;

  const finished = unfinished(job) ? await waitForJob(workspace, job.id, waitMs) : job;
  if (!finished || unfinished(finished)) return out(stillRunningMessage(finished ?? job)), 0;
  if (flags.json) return out(JSON.stringify(finished, null, 2)), 0;
  out(
    readJobResult(workspace, finished.id) ??
      `Job \`${finished.id}\` ${finished.status}${finished.error ? `: ${finished.error}` : ""} (no output recorded).`
  );
  return 0;
}

async function cmdStatus(argv) {
  const { flags, positionals } = parseArgs(argv, { booleans: ["all", "json", "wait"], values: ["timeout"] });
  const workspace = new Workspace(process.cwd());
  const id = positionals[0];
  if (flags.wait) return waitAndShow(workspace, id, flags);
  if (flags.timeout !== undefined) throw new UsageError("--timeout only applies together with --wait.");

  if (id) {
    const job = pickJob(workspace, id);
    if (flags.json) return out(JSON.stringify(job, null, 2)), 0;
    const p = job.progress ?? {};
    const lines = [
      `**Job \`${job.id}\`** (${job.kind}) — ${job.status}`,
      `- Summary: ${job.summary || "-"}`,
      `- Elapsed: ${elapsed(job)}`,
      `- Tool calls: ${p.toolCalls ?? 0}; last activity: ${p.lastActivity ?? "-"}`,
      `- Conversation: ${job.conversationId ? `\`${job.conversationId}\`` : "-"}`
    ];
    if (job.usage?.total_tokens) lines.push(`- Tokens: ${formatTokens(job.usage.total_tokens)}`);
    if (job.error) lines.push(`- Error: ${job.error}`);
    lines.push(
      TERMINAL_STATUSES.has(job.status)
        ? `\nFetch the output with \`/agy:result ${job.id}\`.`
        : `\nStill running. Wait for it with \`/agy:status ${job.id} --wait\`, or cancel it with \`/agy:cancel ${job.id}\`.`
    );
    return out(lines.join("\n")), 0;
  }

  const jobs = workspace.listJobs();
  const shown = flags.all ? jobs : jobs.slice(0, 10);
  if (flags.json) return out(JSON.stringify(shown, null, 2)), 0;
  if (!shown.length) return out("No agy jobs in this workspace yet."), 0;
  const rows = shown.map((job) => {
    const summary = (job.summary || "").replace(/\|/g, "\\|").slice(0, 60);
    const activity = TERMINAL_STATUSES.has(job.status) ? job.error ?? "" : job.progress?.lastActivity ?? "";
    return `| \`${job.id}\` | ${job.kind} | ${job.status} | ${elapsed(job)} | ${job.progress?.toolCalls ?? 0} | ${String(activity).replace(/\|/g, "\\|").slice(0, 50)} | ${summary} |`;
  });
  out(
    [
      "| Job | Kind | Status | Elapsed | Tools | Activity | Summary |",
      "|---|---|---|---|---|---|---|",
      ...rows,
      "",
      "`/agy:status <job> --wait` waits for a job and shows its output; `/agy:result <job>` shows a finished job's output; `/agy:cancel <job>` stops a running one."
    ].join("\n")
  );
  return 0;
}

function cmdResult(argv) {
  const { positionals } = parseArgs(argv, {});
  const workspace = new Workspace(process.cwd());
  const job = pickJob(workspace, positionals[0], (j) => TERMINAL_STATUSES.has(j.status));
  if (!job) return out("No finished agy jobs in this workspace yet."), 0;
  if (!TERMINAL_STATUSES.has(job.status)) return out(stillRunningMessage(job)), 0;
  out(readJobResult(workspace, job.id) ?? `Job \`${job.id}\` ${job.status}${job.error ? `: ${job.error}` : ""} (no output recorded).`);
  return 0;
}

async function cmdCancel(argv) {
  const { positionals } = parseArgs(argv, {});
  const workspace = new Workspace(process.cwd());
  const job = pickJob(workspace, positionals[0], (j) => !TERMINAL_STATUSES.has(j.status));
  if (!job) return out("No running agy jobs in this workspace."), 0;
  const res = await cancelJob(workspace, job.id);
  out(res.ok ? `Canceled job \`${job.id}\`.` : res.message);
  return res.ok ? 0 : 1;
}

function cmdResumeCandidate(argv) {
  const { flags } = parseArgs(argv, { booleans: ["json"] });
  const workspace = new Workspace(process.cwd());
  // Only offer to continue work started in this Claude session (when known).
  const last = workspace.lastConversation("task", currentSessionId());
  const payload = last
    ? { available: true, conversationId: last.conversationId, summary: last.summary, updatedAt: last.updatedAt, jobId: last.jobId }
    : { available: false };
  out(flags.json ? JSON.stringify(payload) : last ? `Last agy task: ${last.summary} (${last.conversationId})` : "No resumable agy task.");
  return 0;
}

// ---------------------------------------------------------------- setup

function cmdSetup(argv) {
  const { flags } = parseArgs(argv, { booleans: ["json", "enable-review-gate", "disable-review-gate"] });
  if (flags["enable-review-gate"] && flags["disable-review-gate"]) {
    throw new UsageError("Pass only one of --enable-review-gate and --disable-review-gate.");
  }
  const workspace = new Workspace(process.cwd());
  let gateChange = null;
  if (flags["enable-review-gate"] && !isGitRepo(workspace.root)) {
    throw new UsageError("The review gate needs a git repository: it compares snapshots of the working tree.");
  }
  if (flags["enable-review-gate"] || flags["disable-review-gate"]) {
    workspace.setConfig({ reviewGate: Boolean(flags["enable-review-gate"]) });
    workspace.clearGateTurns(); // never carry turn state across an off/on switch
    // Start tracking the current turn right away instead of from the next prompt.
    if (flags["enable-review-gate"]) recordTurnStart(workspace, currentSessionId());
    gateChange = flags["enable-review-gate"] ? "enabled" : "disabled";
  }
  const reviewGate = workspace.config().reviewGate;
  const agy = probeAgy();
  const brew = spawnSync("sh", ["-c", "command -v brew"], { encoding: "utf8" }).status === 0;
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const nextSteps = [];
  if (!agy.found) {
    nextSteps.push(
      brew
        ? "Install the Antigravity CLI: `brew install --cask antigravity-cli` (or see https://antigravity.google/product/antigravity-cli)."
        : "Install the Antigravity CLI from https://antigravity.google/product/antigravity-cli."
    );
  } else if (!agy.authenticated) {
    nextSteps.push("Sign in once interactively: run `! agy` in Claude Code, finish the login, then exit agy and rerun /agy:setup.");
  }
  if (nodeMajor < 18) nextSteps.push(`Node ${process.versions.node} is too old; the companion needs Node 18+.`);
  const ready = agy.found && agy.authenticated && nodeMajor >= 18;
  const report = {
    ready,
    node: process.versions.node,
    agy: { found: agy.found, path: agy.path, version: agy.version, authenticated: agy.authenticated, modelCount: agy.models.length, detail: agy.detail },
    brewAvailable: brew,
    installCommand: brew ? "brew install --cask antigravity-cli" : null,
    stateDir: workspace.stateDir,
    reviewGate,
    reviewGateChange: gateChange,
    nextSteps
  };
  if (flags.json) return out(JSON.stringify(report, null, 2)), 0;
  const mark = (ok) => (ok ? "✅" : "❌");
  out(
    [
      "## agy setup",
      `- Node ${report.node} ${mark(nodeMajor >= 18)}`,
      `- agy CLI: ${agy.found ? `${agy.path ?? "agy"} (${agy.version})` : "not found"} ${mark(agy.found)}`,
      `- Signed in: ${agy.authenticated ? `yes (${agy.models.length} models available)` : agy.found ? "no" : "-"} ${mark(agy.authenticated)}`,
      ...(agy.detail && !ready ? [`- Detail: ${agy.detail}`] : []),
      `- Review gate for this repository: ${reviewGate ? "on" : "off"}${gateChange ? ` (just ${gateChange})` : ""}` +
        (reviewGate
          ? ". When Claude ends a turn that changed files, agy reviews those changes and can send Claude back to fix them."
          : ". Turn it on with `/agy:setup --enable-review-gate`."),
      "",
      ready ? "Ready. Try `/agy:review` or `/agy:rescue <task>`." : nextSteps.map((s) => `- ${s}`).join("\n")
    ].join("\n")
  );
  return 0;
}

// ---------------------------------------------------------------- main

const COMMANDS = {
  setup: cmdSetup,
  task: cmdTask,
  review: cmdReview,
  "adversarial-review": cmdAdversarialReview,
  status: cmdStatus,
  result: cmdResult,
  cancel: cmdCancel,
  "resume-candidate": cmdResumeCandidate
};

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "_worker") {
    try {
      await runWorker(rest[0]);
    } catch (error) {
      // The worker has no stdio; leave a trace next to the job and fail it visibly.
      fs.writeFileSync(path.join(rest[0], "worker-error.log"), `${error?.stack ?? error}\n`);
      const id = path.basename(rest[0]);
      const request = JSON.parse(fs.readFileSync(path.join(rest[0], "request.json"), "utf8"));
      new Workspace(request.cwd).updateJob(id, {
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: `Worker crashed: ${error?.message ?? error}`
      });
      return 1;
    }
    return 0;
  }
  const handler = COMMANDS[command];
  if (!handler) {
    out(`Usage: agy-companion.mjs <${Object.keys(COMMANDS).join("|")}> [options]`);
    return 2;
  }
  // status/result/cancel come from `!` inline commands that pass "$ARGUMENTS" as one
  // string; task and review always receive real argv (or stdin), never re-split.
  const RESPLIT = new Set(["setup", "status", "result", "cancel", "resume-candidate"]);
  return handler(RESPLIT.has(command) ? normalizeArgv(rest) : rest.filter((arg) => arg !== ""));
}

main().then(
  (code) => {
    process.exitCode = code ?? 0;
  },
  (error) => {
    if (error instanceof UsageError) {
      out(`agy companion: ${error.message}`);
      process.exitCode = 2;
    } else if (error instanceof SettingsError) {
      out(`agy companion: ${error.message}`);
      process.exitCode = 1;
    } else {
      process.stderr.write(`agy companion error: ${error?.stack ?? error}\n`);
      process.exitCode = 1;
    }
  }
);
