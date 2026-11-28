#!/usr/bin/env node
// Stand-in for the `agy` CLI used by the tests. It speaks the same stream-json
// protocol and records each invocation to $FAKE_AGY_LOG (one JSON line per run).
//
// Behaviour is keyed off words in the prompt:
//   SLEEP_FOREVER  -> run until SIGTERM, then emit an "interrupted" result
//   SLEEP_2S       -> take two seconds, then succeed
//   WRITE          -> report a write_file and a run_command tool step
//   DENIED         -> report a soft-denied command action
//   GATE_APPROVE   -> with --json-schema, approve with no findings
//   GATE_GARBAGE   -> with --json-schema, return no structured output
// and off flags: `--model bad-model` fails like an unknown model.

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("9.9.9-fake\n");
  process.exit(0);
}
if (args[0] === "models") {
  if (process.env.FAKE_AGY_UNAUTHENTICATED) {
    process.stderr.write("error: authentication required\n");
    process.exit(1);
  }
  process.stdout.write("Fetching available models...\nfake-model-high\tFake Model (High)\nfake-model-low\tFake Model (Low)\n");
  process.exit(0);
}

const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", main);

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function result(conversationId, extra = {}) {
  return {
    event: "result",
    result: {
      conversation_id: conversationId,
      status: "SUCCESS",
      response: "",
      duration_seconds: 1.5,
      num_turns: 1,
      usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 1200 },
      ...extra
    }
  };
}

async function main() {
  const message = JSON.parse(stdin.trim().split("\n")[0]);
  const prompt = message.message.content;
  if (process.env.FAKE_AGY_LOG) {
    fs.appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ args, prompt, cwd: process.cwd() })}\n`);
  }

  if (flag("--model") === "bad-model") {
    const msg = 'invalid model selection (--model "bad-model"): model bad-model is not recognized';
    emit({ event: "result", result: { conversation_id: "", status: "ERROR", response: "", error: msg, finished_reason: "error" } });
    process.stderr.write(`error: ${msg}\n`);
    process.exit(1);
  }

  const conversationId = flag("--conversation") ?? "11111111-2222-4333-8444-555555555555";
  emit({ event: "init", conversation_id: conversationId, init: { cwd: process.cwd(), tools: [], permission_mode: "request-review" } });
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 0, state: "DONE", step_type: "user_input" } });

  if (prompt.includes("SLEEP_FOREVER")) {
    process.on("SIGTERM", () => {
      emit({ event: "result", result: { conversation_id: conversationId, status: "ERROR", response: "", error: "interrupted", finished_reason: "interrupted" } });
      process.exit(1);
    });
    emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "sleep 999" } } } });
    setInterval(() => {}, 1000);
    return;
  }
  if (prompt.includes("SLEEP_2S")) await new Promise((r) => setTimeout(r, 2000));

  const cwd = process.cwd();
  let step = 1;
  const tool = (name, parameters) =>
    emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: step++, state: "DONE", step_type: "tool", tool_name: name, tool_info: { name, parameters, output: "" } } });

  if (prompt.includes("WRITE")) {
    tool("read_file", { Path: path.join(cwd, "src/a.js") });
    tool("edit_file", { Path: path.join(cwd, "src/a.js") });
    tool("run_command", { CommandLine: "npm test\n  --silent" });
  }

  if (args.includes("--json-schema") && prompt.includes("GATE_GARBAGE")) {
    emit(result(conversationId, { response: "I could not produce JSON this time." }));
    return;
  }
  if (args.includes("--json-schema") && prompt.includes("GATE_APPROVE")) {
    const structured = { verdict: "approve", summary: "Looks fine.", findings: [], next_steps: [] };
    emit(result(conversationId, { response: JSON.stringify(structured), structured_output: structured }));
    return;
  }
  if (args.includes("--json-schema")) {
    const structured = {
      verdict: "needs-attention",
      summary: `See [a.js](file://${path.join(cwd, "a.js")}#L3). Do not ship.`,
      findings: [
        { severity: "low", title: "Minor thing", body: "Low body.", file: "a.js", line_start: 1, line_end: 1, confidence: 0.4, recommendation: "Tweak it." },
        { severity: "high", title: "Off by one", body: "Loop skips the last element.", file: path.join(cwd, "a.js"), line_start: 3, line_end: 4, confidence: 0.9, recommendation: "Use <=." }
      ],
      next_steps: ["Fix the loop."]
    };
    emit(result(conversationId, { response: JSON.stringify(structured), structured_output: structured }));
    return;
  }

  const extra = prompt.includes("DENIED") ? { denied_actions: [{ action: "command", display_name: "Bash" }] } : {};
  const text = `Handled: ${prompt.split("\n")[0].slice(0, 60)} in [a.js](file://${path.join(cwd, "src/a.js")}#L10-L12)\n`;
  emit({ event: "step_update", step_update: { conversation_id: conversationId, step_index: step++, state: "DONE", step_type: "agent_response", text_delta: text } });
  emit(result(conversationId, { response: text, ...extra }));
}
