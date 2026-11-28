#!/usr/bin/env node
// Claude Code session hooks for the agy plugin.
//
//   start  (SessionStart): export AGY_COMPANION_SESSION_ID so every Bash command
//          in the session tags its jobs and resume history with the session.
//   end    (SessionEnd):   cancel the session's unfinished agy jobs, so closing
//          Claude Code does not leave agy running, and spending quota, unattended.
//   prompt (UserPromptSubmit): when the review gate is on, snapshot the working
//          tree at the start of the turn. Prints nothing (stdout would be added
//          to Claude's context).
//   stop   (Stop): when the review gate is on and the turn changed files, have
//          agy review that turn's changes and block the stop on real problems.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { recordTurnStart, runGate } from "./lib/gate.mjs";
import { cancelJob } from "./lib/jobs.mjs";
import { allStateDirs, TERMINAL_STATUSES, Workspace } from "./lib/state.mjs";

// `/clear` ends the session but the user is still at the keyboard: background
// jobs keep running and stay reachable through /agy:status and /agy:result.
const KEEP_JOBS_ON_REASONS = new Set(["clear"]);

function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function onStart(input) {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (!envFile || !input.session_id) return;
  fs.appendFileSync(envFile, `export AGY_COMPANION_SESSION_ID=${shellQuote(input.session_id)}\n`, "utf8");
}

// Claude Code does not wait for SessionEnd hooks while it exits, so the hook
// only signals and hands the rest (grace period, SIGKILL, status) to a
// detached reaper that outlives the session.
function onEnd(input) {
  if (!input.session_id || KEEP_JOBS_ON_REASONS.has(input.reason)) return;
  const targets = [];
  for (const stateDir of allStateDirs()) {
    const workspace = new Workspace(undefined, { stateDir });
    for (const job of workspace.listJobs()) {
      if (job.sessionId !== input.session_id || TERMINAL_STATUSES.has(job.status)) continue;
      targets.push({ stateDir, id: job.id });
      if (job.pid) {
        try {
          process.kill(-job.pid, "SIGTERM"); // first signal now, in case the reaper never starts
        } catch {
          // already gone
        }
      }
    }
  }
  if (!targets.length) return;
  spawn(process.execPath, [fileURLToPath(import.meta.url), "reap", JSON.stringify(targets)], {
    detached: true,
    stdio: "ignore"
  }).unref();
}

async function reap(targets) {
  await Promise.allSettled(
    targets.map(({ stateDir, id }) => cancelJob(new Workspace(undefined, { stateDir }), id, { graceMs: 5_000 }))
  );
}

const mode = process.argv[2];
try {
  if (mode === "reap") await reap(JSON.parse(process.argv[3] ?? "[]"));
  else if (mode === "start") onStart(readInput());
  else if (mode === "end") onEnd(readInput());
  else if (mode === "prompt") {
    const input = readInput();
    recordTurnStart(new Workspace(input.cwd || process.cwd()), input.session_id ?? null);
  } else if (mode === "stop") {
    const decision = await runGate(readInput());
    if (decision) process.stdout.write(`${JSON.stringify(decision)}\n`);
  }
} catch (error) {
  // A hook failure must never break the user's session; report and move on.
  process.stderr.write(`agy session hook (${mode}) failed: ${error?.message ?? error}\n`);
}
