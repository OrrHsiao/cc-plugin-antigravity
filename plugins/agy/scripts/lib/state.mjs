// Per-workspace state: the last resumable conversations and the job store.

import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STATE_VERSION = 1;
const MAX_JOBS = 30;
export const TERMINAL_STATUSES = new Set(["completed", "failed", "canceled"]);

export function resolveWorkspaceRoot(cwd = process.cwd()) {
  const out = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  const root = out.status === 0 ? out.stdout.trim() : cwd;
  try {
    return fs.realpathSync.native(root);
  } catch {
    return root;
  }
}

// One fixed location. CLAUDE_PLUGIN_DATA is deliberately not used: hooks see
// this plugin's value, but Bash commands may see another plugin's (their
// SessionStart hooks export it), and the SessionEnd hook must find the same
// jobs the commands created.
export function stateBaseDir() {
  return process.env.AGY_COMPANION_HOME || path.join(os.homedir(), ".cache", "cc-plugin-antigravity");
}

// Set by the SessionStart hook (via CLAUDE_ENV_FILE) for every Bash command in
// the Claude Code session; absent when the companion runs outside a session.
export function currentSessionId() {
  return process.env.AGY_COMPANION_SESSION_ID || null;
}

// Every workspace state directory under the base, for session-wide cleanup.
export function allStateDirs() {
  const base = stateBaseDir();
  try {
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(base, entry.name));
  } catch {
    return [];
  }
}

export function resolveStateDir(workspaceRoot) {
  const slug = (path.basename(workspaceRoot) || "workspace").replace(/[^a-zA-Z0-9._-]+/g, "-") || "workspace";
  const hash = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 12);
  return path.join(stateBaseDir(), `${slug}-${hash}`);
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export class Workspace {
  constructor(cwd = process.cwd(), { stateDir } = {}) {
    this.root = stateDir ? readJson(path.join(stateDir, "workspace.json"), {}).root ?? null : resolveWorkspaceRoot(cwd);
    this.stateDir = stateDir ?? resolveStateDir(this.root);
    this.stateFile = path.join(this.stateDir, "state.json");
    this.jobsDir = path.join(this.stateDir, "jobs");
  }

  loadState() {
    const state = readJson(this.stateFile, null);
    if (!state || state.version !== STATE_VERSION) return { version: STATE_VERSION, history: [] };
    if (!Array.isArray(state.history)) state.history = [];
    return state;
  }

  // kind: "task" | "review". Newest first; each entry carries the Claude session
  // that created it so resume can stay within the current session.
  rememberConversation(kind, entry) {
    const state = this.loadState();
    state.history = [
      { kind, ...entry, updatedAt: new Date().toISOString() },
      ...state.history.filter((h) => !(h.kind === kind && h.conversationId === entry.conversationId))
    ].slice(0, 50);
    writeJsonAtomic(this.stateFile, state);
  }

  // Settings and gate bookkeeping live in their own files, not state.json:
  // detached workers rewrite state.json (history) whenever a job finishes, and
  // an unlocked read-modify-write there could silently drop them.
  config() {
    return { reviewGate: false, ...readJson(path.join(this.stateDir, "config.json"), {}) };
  }

  setConfig(patch) {
    const next = { ...readJson(path.join(this.stateDir, "config.json"), {}), ...patch };
    writeJsonAtomic(path.join(this.stateDir, "config.json"), next);
    return next;
  }

  // Review-gate bookkeeping, one file per Claude session so concurrent sessions
  // never overwrite each other: the snapshot taken when the user's prompt
  // arrived, the last reviewed snapshot, and how often this turn was blocked.
  gateTurnFile(sessionId) {
    const key = createHash("sha256").update(String(sessionId ?? "-")).digest("hex").slice(0, 16);
    return path.join(this.stateDir, "gate", `${key}.json`);
  }

  gateTurn(sessionId) {
    return readJson(this.gateTurnFile(sessionId), null);
  }

  setGateTurn(sessionId, turn) {
    writeJsonAtomic(this.gateTurnFile(sessionId), { ...turn, updatedAt: new Date().toISOString() });
    this.pruneGateTurns();
  }

  clearGateTurns() {
    fs.rmSync(path.join(this.stateDir, "gate"), { recursive: true, force: true });
  }

  pruneGateTurns(keep = 20) {
    const dir = path.join(this.stateDir, "gate");
    let files = [];
    try {
      files = fs.readdirSync(dir).map((name) => ({ file: path.join(dir, name), mtime: fs.statSync(path.join(dir, name)).mtimeMs }));
    } catch {
      return;
    }
    files.sort((a, b) => b.mtime - a.mtime);
    for (const { file } of files.slice(keep)) fs.rmSync(file, { force: true });
  }

  // With a session id, only that session's conversations count; without one
  // (companion used outside Claude Code, or hooks disabled) the newest wins.
  lastConversation(kind, sessionId = null) {
    return this.loadState().history.find((h) => h.kind === kind && (!sessionId || h.sessionId === sessionId)) ?? null;
  }

  jobDir(id) {
    if (!/^[a-z]+-[0-9a-z-]+$/.test(id)) throw new Error(`Invalid job id: ${id}`);
    return path.join(this.jobsDir, id);
  }

  createJob(kind, request) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const id = `${kind}-${stamp.slice(0, 8)}-${stamp.slice(8)}-${randomBytes(2).toString("hex")}`;
    const dir = this.jobDir(id);
    fs.mkdirSync(dir, { recursive: true });
    // Lets session cleanup map a state directory back to its workspace.
    if (!fs.existsSync(path.join(this.stateDir, "workspace.json"))) {
      writeJsonAtomic(path.join(this.stateDir, "workspace.json"), { root: this.root });
    }
    writeJsonAtomic(path.join(dir, "request.json"), request);
    const job = {
      id,
      kind,
      status: "queued",
      workspaceRoot: this.root,
      summary: request.summary ?? "",
      createdAt: new Date().toISOString(),
      pid: null,
      sessionId: request.sessionId ?? null,
      conversationId: request.conversationId ?? null,
      progress: { toolCalls: 0, lastActivity: "starting", lastActivityAt: null }
    };
    this.saveJob(job);
    this.pruneJobs();
    return job;
  }

  saveJob(job) {
    writeJsonAtomic(path.join(this.jobDir(job.id), "job.json"), job);
  }

  updateJob(id, patch) {
    const job = this.readJob(id);
    if (!job) return null;
    const next = { ...job, ...(typeof patch === "function" ? patch(job) : patch) };
    this.saveJob(next);
    return next;
  }

  readJob(id) {
    const job = readJson(path.join(this.jobDir(id), "job.json"), null);
    return job ? reconcileJob(this, job) : null;
  }

  listJobs() {
    let names = [];
    try {
      names = fs.readdirSync(this.jobsDir);
    } catch {
      return [];
    }
    const jobs = [];
    for (const name of names) {
      try {
        const job = this.readJob(name);
        if (job) jobs.push(job);
      } catch {
        // Skip unreadable or foreign entries.
      }
    }
    return jobs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  pruneJobs() {
    const jobs = this.listJobs();
    for (const job of jobs.slice(MAX_JOBS)) {
      if (!TERMINAL_STATUSES.has(job.status)) continue;
      fs.rmSync(this.jobDir(job.id), { recursive: true, force: true });
    }
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: gone. EPERM: alive but owned by another user, so not our worker.
    return false;
  }
}

// PIDs get reused. Before treating a stored pid as our worker (or signaling it),
// check that the process is still `agy-companion.mjs _worker <this job's dir>`.
export function isWorkerProcess(pid, jobId) {
  if (!isProcessAlive(pid)) return false;
  const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  if (ps.status !== 0 || ps.error) return true; // ps unavailable: fall back to liveness
  const command = ps.stdout.trim();
  return command.includes("agy-companion.mjs") && command.includes("_worker") && command.includes(jobId);
}

export function readWorkerPid(workspace, id) {
  try {
    const pid = Number(fs.readFileSync(path.join(workspace.jobDir(id), "worker.pid"), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// A worker that died without recording a terminal status (crash, reboot, kill -9)
// would otherwise show as "running" forever.
function reconcileJob(workspace, job) {
  if (TERMINAL_STATUSES.has(job.status)) return job;
  const fail = (error) => {
    const fixed = { ...job, status: "failed", finishedAt: new Date().toISOString(), error };
    workspace.saveJob(fixed);
    return fixed;
  };
  if (job.status === "running" && job.pid && !isWorkerProcess(job.pid, job.id)) {
    return fail("The background worker exited without recording a result.");
  }
  if (job.status === "queued") {
    const workerPid = readWorkerPid(workspace, job.id);
    // Between fork and exec the child's command line is still the parent's, so a
    // queued worker is only judged by liveness, not by its command line.
    if (workerPid && !isProcessAlive(workerPid)) return fail("The background worker exited before it started agy.");
    if (Date.now() - Date.parse(job.createdAt) > 60_000) return fail("The worker never started.");
  }
  return job;
}
