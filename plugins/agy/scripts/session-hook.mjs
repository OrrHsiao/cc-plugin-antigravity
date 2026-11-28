#!/usr/bin/env node
// Claude Code session hooks for the agy plugin.
//
//   start  (SessionStart): export AGY_COMPANION_SESSION_ID so every Bash command
//          in the session tags its jobs and resume history with the session.
//   end    (SessionEnd):   cancel the session's unfinished agy jobs, so closing
//          Claude Code does not leave agy running, and spending quota, unattended.

import fs from "node:fs";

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

async function onEnd(input) {
  if (!input.session_id || KEEP_JOBS_ON_REASONS.has(input.reason)) return;
  const cancels = [];
  for (const stateDir of allStateDirs()) {
    const workspace = new Workspace(undefined, { stateDir });
    for (const job of workspace.listJobs()) {
      if (job.sessionId === input.session_id && !TERMINAL_STATUSES.has(job.status)) {
        cancels.push(cancelJob(workspace, job.id, { graceMs: 5_000 }));
      }
    }
  }
  await Promise.allSettled(cancels);
}

const mode = process.argv[2];
const input = readInput();
try {
  if (mode === "start") onStart(input);
  else if (mode === "end") await onEnd(input);
} catch (error) {
  // A hook failure must never break the user's session; report and move on.
  process.stderr.write(`agy session hook (${mode}) failed: ${error?.message ?? error}\n`);
}
