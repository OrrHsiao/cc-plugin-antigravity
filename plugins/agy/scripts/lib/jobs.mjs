// Job lifecycle. Every run (foreground or background) is a job executed by a
// detached worker process, so a Claude Code Bash timeout never loses agy's work:
// the foreground caller just stops waiting and the result stays retrievable.
//
// Ownership: once a job is created, only its worker writes job.json (status,
// pid, progress). The launcher records the spawned pid in a separate
// `worker.pid` file, so the two processes never race on the same file.
// The one exception is cancelJob/reconcile marking a job whose worker is
// verifiably gone.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { outcomeError, outcomeStatus, runAgy } from "./agy.mjs";
import { renderReview, renderTaskResult } from "./render.mjs";
import { isWorkerProcess, readJson, readWorkerPid, TERMINAL_STATUSES, Workspace, writeJsonAtomic } from "./state.mjs";

const COMPANION = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "agy-companion.mjs");

export function startJob(workspace, kind, request) {
  const job = workspace.createJob(kind, request);
  const dir = workspace.jobDir(job.id);
  const child = spawn(process.execPath, [COMPANION, "_worker", dir], {
    cwd: request.cwd,
    detached: true,
    stdio: "ignore",
    env: process.env
  });
  if (child.pid) fs.writeFileSync(path.join(dir, "worker.pid"), `${child.pid}\n`);
  child.unref();
  return job;
}

export async function waitForJob(workspace, id, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = workspace.readJob(id);
    if (!job || TERMINAL_STATUSES.has(job.status)) return job;
    if (Date.now() >= deadline) return job;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

export function readJobResult(workspace, id) {
  try {
    return fs.readFileSync(path.join(workspace.jobDir(id), "result.md"), "utf8");
  } catch {
    return null;
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal); // the worker is a process-group leader (detached)
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Returns { ok, job, message }. `ok` means the job ended up canceled.
// graceMs: how long agy gets to stop cleanly before the process group is killed.
export async function cancelJob(workspace, id, { graceMs = 15_000 } = {}) {
  const job = workspace.readJob(id);
  if (!job) return { ok: false, message: `No job \`${id}\`.` };
  if (TERMINAL_STATUSES.has(job.status)) return { ok: false, job, message: `Job \`${id}\` already ${job.status}.` };

  const pid = job.pid ?? readWorkerPid(workspace, id);
  const ours = pid && (job.pid ? isWorkerProcess(pid, id) : true);
  if (ours) {
    signalGroup(pid, "SIGTERM");
    await waitForJob(workspace, id, graceMs);
    // agy or its children may ignore SIGTERM; nothing in the group may outlive a cancel.
    if (groupAlive(pid)) signalGroup(pid, "SIGKILL");
  }

  const settled = workspace.readJob(id);
  if (settled?.status === "canceled") return { ok: true, job: settled };
  // reconcile labels a worker we had to SIGKILL as "exited without recording a result";
  // that is our cancel. Any other terminal status means the job really ended first.
  const killedByUs = settled?.status === "failed" && /exited/.test(settled.error ?? "");
  if (settled && TERMINAL_STATUSES.has(settled.status) && !killedByUs) {
    return { ok: false, job: settled, message: `Job \`${id}\` had already ${settled.status} before it could be canceled.` };
  }
  const forced = workspace.updateJob(id, {
    status: "canceled",
    finishedAt: new Date().toISOString(),
    error: "Canceled by user."
  });
  return { ok: true, job: forced };
}

function describeTool(step) {
  const info = step.tool_info ?? {};
  const name = step.tool_name ?? info.name ?? "tool";
  const p = info.parameters ?? {};
  const target = p.CommandLine ?? p.Path ?? p.Query ?? p.Url ?? "";
  const short = typeof target === "string" ? path.basename(target.length > 60 ? target.slice(0, 60) : target) : "";
  return short ? `${name} ${short}` : name;
}

export async function runWorker(jobDir) {
  const id = path.basename(jobDir);

  // Install signal handlers before anything else, so a cancel that arrives
  // during startup is recorded as a cancel rather than killing us silently.
  let canceled = false;
  let child = null;
  const onTerm = () => {
    canceled = true;
    if (child) {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    }
  };
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onTerm);
  process.on("SIGHUP", () => {}); // survive the launching terminal closing

  const request = readJson(path.join(jobDir, "request.json"));
  if (!request) throw new Error(`Missing request for job ${id}`);
  const workspace = new Workspace(request.cwd);
  const startedAt = new Date().toISOString();

  if (canceled) {
    fs.writeFileSync(path.join(jobDir, "result.md"), "**Antigravity run failed:** Canceled by user before agy started.\n");
    workspace.updateJob(id, { status: "canceled", pid: process.pid, finishedAt: startedAt, error: "Canceled by user." });
    return;
  }
  workspace.updateJob(id, { status: "running", pid: process.pid, startedAt });

  const events = fs.createWriteStream(path.join(jobDir, "events.jsonl"), { flags: "a" });
  const stderr = fs.createWriteStream(path.join(jobDir, "stderr.log"), { flags: "a" });

  let progress = { toolCalls: 0, lastActivity: "starting agy", lastActivityAt: startedAt };
  let conversationId = request.conversationId ?? null;
  let lastFlush = 0;
  const flush = (force = false) => {
    if (!force && Date.now() - lastFlush < 1000) return;
    lastFlush = Date.now();
    workspace.updateJob(id, { status: "running", pid: process.pid, progress, conversationId });
  };

  const run = runAgy({
    ...request,
    onEvent(event, line) {
      events.write(`${line}\n`);
      const step = event.step_update;
      if (event.conversation_id || step?.conversation_id) conversationId = event.conversation_id || step.conversation_id;
      if (event.event === "init") {
        progress = { ...progress, lastActivity: "agy started", lastActivityAt: new Date().toISOString() };
        flush(true);
      } else if (step?.step_type === "tool") {
        if (step.state === "DONE") progress.toolCalls += 1;
        progress = { ...progress, lastActivity: describeTool(step), lastActivityAt: new Date().toISOString() };
        flush();
      } else if (step?.step_type === "agent_response") {
        progress = { ...progress, lastActivity: "writing response", lastActivityAt: new Date().toISOString() };
        flush();
      }
    },
    onStderr(chunk) {
      stderr.write(chunk);
    }
  });
  child = run.child;
  if (canceled) onTerm(); // a signal landed while spawning

  const outcome = await run.done;
  await Promise.all([new Promise((r) => events.end(r)), new Promise((r) => stderr.end(r))]);

  const status = outcomeStatus(outcome);
  let error = outcomeError(outcome);
  if (!error && status !== "SUCCESS") error = `agy finished with status ${status}.`;
  if (canceled) error = "Canceled by user.";

  const job = workspace.readJob(id);
  const rendered =
    request.kind === "review"
      ? renderReview(outcome, { root: workspace.root, job, error, target: request.target, title: request.title })
      : renderTaskResult(outcome, { root: workspace.root, job, error, readOnly: Boolean(request.permissionProfile) });
  fs.writeFileSync(path.join(jobDir, "result.md"), rendered, "utf8");
  writeJsonAtomic(path.join(jobDir, "result.json"), {
    status,
    error,
    exitCode: outcome.exitCode,
    conversationId: outcome.conversationId,
    result: outcome.result,
    tools: outcome.tools
  });

  if (outcome.conversationId) {
    workspace.rememberConversation(request.kind, {
      conversationId: outcome.conversationId,
      jobId: id,
      sessionId: request.sessionId ?? null,
      summary: request.summary ?? ""
    });
  }

  workspace.updateJob(id, {
    status: canceled ? "canceled" : error ? "failed" : "completed",
    finishedAt: new Date().toISOString(),
    conversationId: outcome.conversationId,
    error: error ?? null,
    progress: { ...progress, lastActivity: canceled ? "canceled" : error ? "failed" : "done", lastActivityAt: new Date().toISOString() },
    usage: outcome.result?.usage ?? null,
    durationSeconds: outcome.result?.duration_seconds ?? null
  });
}
