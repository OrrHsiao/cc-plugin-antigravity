// The optional review gate: when Claude ends a turn that changed files, agy
// reviews exactly that turn's changes and can send Claude back to fix them.
//
// UserPromptSubmit records a snapshot of the working tree; Stop takes another.
// Identical snapshots mean the turn changed nothing, so agy is never called.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { restrictedSettings } from "./agy.mjs";
import { collectTurnContext, snapshotTree } from "./git.mjs";
import { readJobResult, startJob, waitForJob } from "./jobs.mjs";
import { readJson, TERMINAL_STATUSES, Workspace } from "./state.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const MAX_BLOCKS_PER_TURN = 2;
// The Stop hook is allowed 15 minutes; leave room to report a timeout.
const GATE_WAIT_MS = Number(process.env.AGY_GATE_WAIT_MS) || 14 * 60_000;

const EMPTY_TURN = { base: null, blocks: 0, lastJob: null, reviewedTree: null };
// UserPromptSubmit is allowed 15 seconds; a slower snapshot is abandoned.
const PROMPT_SNAPSHOT_MS = 10_000;

// Called on UserPromptSubmit, and when the gate is switched on mid-session.
// The previous turn's record is wiped first, so a snapshot that fails or is
// killed by the hook timeout can never let Stop reuse stale state (an old
// base, a used-up block count, an old reviewed tree).
export function recordTurnStart(workspace, sessionId) {
  if (!workspace.config().reviewGate) return null;
  workspace.setGateTurn(sessionId, EMPTY_TURN);
  const base = snapshotTree(workspace.root, { timeoutMs: PROMPT_SNAPSHOT_MS });
  if (base) workspace.setGateTurn(sessionId, { ...EMPTY_TURN, base });
  return base;
}

function message(text) {
  return { systemMessage: `agy review gate: ${text}` };
}

// Returns the Stop hook's JSON output, or null to let Claude stop silently.
export async function runGate(input) {
  const workspace = new Workspace(input.cwd || process.cwd());
  if (!workspace.config().reviewGate) return null;
  const sessionId = input.session_id ?? null;
  const turn = workspace.gateTurn(sessionId);
  if (!turn?.base) return null; // no snapshot for this turn (gate enabled mid-turn, or not a git repo)

  const current = snapshotTree(workspace.root);
  if (!current || current === turn.base) return null; // this turn changed no files

  // Blocked, and Claude answered without touching any file (it explained why a
  // finding does not apply). Re-reviewing the identical diff only burns quota
  // and can flip the verdict; the user has Claude's explanation and decides.
  if (current === turn.reviewedTree) {
    return message(`Claude made no further changes after the review (job ${turn.lastJob}), so it was allowed to stop.`);
  }

  if (turn.blocks >= MAX_BLOCKS_PER_TURN) {
    return message(
      `agy still had concerns after ${MAX_BLOCKS_PER_TURN} rounds, so Claude was allowed to stop. ` +
        `See the last review with /agy:result ${turn.lastJob}.`
    );
  }

  try {
    restrictedSettings("review");
  } catch (error) {
    return message(`skipped: ${error.message}`);
  }

  const context = collectTurnContext(workspace.root, turn.base, current);
  if (!context) return message("could not diff this turn's changes, so the review was skipped.");
  const contextText = context.sections.map((s) => `### ${s.title}\n\`\`\`\n${s.body}\n\`\`\``).join("\n\n");
  const fill = {
    "{{WORKSPACE}}": workspace.root,
    "{{CLAUDE_MESSAGE}}": String(input.last_assistant_message ?? "").trim() || "(not available)",
    "{{TRUNCATION_NOTE}}": context.truncated ? "4. The diff was truncated. Read the changed files listed in the stat section directly." : "",
    "{{CONTEXT}}": contextText
  };
  const template = fs.readFileSync(path.join(PLUGIN_ROOT, "prompts", "review-gate.md"), "utf8");
  const prompt = template.replace(/\{\{[A-Z_]+\}\}/g, (key) => fill[key] ?? key);

  const job = startJob(workspace, "review", {
    kind: "review",
    variant: "gate",
    title: "agy review gate",
    sessionId,
    cwd: workspace.root,
    prompt,
    target: "changes from Claude's last turn",
    summary: "review gate: changes from Claude's last turn",
    permissionProfile: "review",
    jsonSchemaPath: path.join(PLUGIN_ROOT, "schemas", "review-output.schema.json")
  });
  const finished = await waitForJob(workspace, job.id, GATE_WAIT_MS);

  if (!finished || !TERMINAL_STATUSES.has(finished.status)) {
    return message(`review did not finish in time; it keeps running as job ${job.id} (/agy:result ${job.id}).`);
  }
  if (finished.status !== "completed") {
    return message(`review could not run (${finished.error ?? finished.status}); Claude was allowed to stop.`);
  }

  const structured = readJson(path.join(workspace.jobDir(job.id), "result.json"), {})?.result?.structured_output;
  const usable =
    structured && typeof structured === "object" && ["approve", "needs-attention"].includes(structured.verdict) && Array.isArray(structured.findings);
  if (!usable) {
    workspace.setGateTurn(sessionId, { ...turn, lastJob: job.id, reviewedTree: current });
    return message(`agy returned no usable review result, so Claude was allowed to stop. See /agy:result ${job.id}.`);
  }
  const blocking = structured.verdict === "needs-attention" && structured.findings.length > 0;
  if (!blocking) {
    workspace.setGateTurn(sessionId, { ...turn, lastJob: job.id, reviewedTree: current });
    return message(`no blocking issues in this turn's changes (job ${job.id}).`);
  }

  workspace.setGateTurn(sessionId, { ...turn, blocks: turn.blocks + 1, lastJob: job.id, reviewedTree: current });
  return {
    decision: "block",
    reason: [
      `The agy review gate found issues in the changes you made this turn (job ${job.id}, round ${turn.blocks + 1} of ${MAX_BLOCKS_PER_TURN}).`,
      "Fix them, or if a finding is wrong, say briefly why. Then finish your turn.",
      "",
      readJobResult(workspace, job.id) ?? JSON.stringify(structured, null, 2)
    ].join("\n")
  };
}
