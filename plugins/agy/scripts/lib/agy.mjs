// Thin wrapper around the Antigravity CLI (`agy`) headless mode.
//
// Every run uses `--input-format stream-json --output-format stream-json` so the
// prompt travels over stdin (no argv size limit, no shell quoting) and progress
// arrives as NDJSON events.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function agyBin() {
  return process.env.AGY_BIN || "agy";
}

const AGY_SETTINGS_FILE = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");

// Deny rules win over allow rules in every agy mode, so these hold even when the
// user's own settings are `always-proceed`. Unknown rule kinds are ignored by agy,
// which is why `unsandboxed(*)` (older permission system) is listed too.
const NO_SIDE_EFFECTS = [
  "write_file(*)",
  "command(*)",
  "unsandboxed(*)",
  "mcp(*)",
  "execute_url(*)",
  "download_url(*)"
];

export const PERMISSION_PROFILES = {
  // Review: read workspace files only. No commands, no network, no writes.
  review: [...NO_SIDE_EFFECTS, "read_url(*)"],
  // Read-only task: like review, but web reading falls through to the user's config.
  readOnly: NO_SIDE_EFFECTS
};

// Drops // and /* */ comments and trailing commas outside of strings, so a
// hand-edited JSONC settings file still parses.
export function stripJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i === -1) break;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export class SettingsError extends Error {}

// Fails closed: if the user's settings exist but cannot be read, a restricted
// run would silently lose the user's own deny rules, so refuse instead.
function userPermissionRules() {
  let text;
  try {
    text = fs.readFileSync(AGY_SETTINGS_FILE, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { deny: [], ask: [] };
    throw new SettingsError(`Cannot read ${AGY_SETTINGS_FILE} (${error.code ?? error.message}); refusing to run a restricted agy session that could drop your own deny rules.`);
  }
  let settings;
  try {
    settings = JSON.parse(stripJsonc(text));
  } catch (error) {
    throw new SettingsError(`Cannot parse ${AGY_SETTINGS_FILE} (${error.message}); refusing to run a restricted agy session that could drop your own deny rules. Fix the file and retry.`);
  }
  const perms = settings?.permissions ?? {};
  return {
    deny: Array.isArray(perms.deny) ? perms.deny : [],
    ask: Array.isArray(perms.ask) ? perms.ask : []
  };
}

// `--settings` may replace the user's `permissions` object for the session, so
// the user's own deny/ask rules are carried over: a restricted run must never be
// looser than the user's configuration.
export function restrictedSettings(profile) {
  const rules = PERMISSION_PROFILES[profile];
  if (!rules) throw new Error(`Unknown permission profile: ${profile}`);
  const user = userPermissionRules();
  return {
    permissions: {
      deny: [...new Set([...rules, ...user.deny])],
      ask: [...new Set(user.ask)]
    }
  };
}

export function buildAgyArgs(options = {}) {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
  if (options.model) args.push("--model", options.model);
  if (options.effort) args.push("--effort", options.effort);
  if (options.conversationId) args.push("--conversation", options.conversationId);
  if (options.permissionProfile) args.push("--settings", JSON.stringify(restrictedSettings(options.permissionProfile)));
  if (options.skipPermissions) args.push("--dangerously-skip-permissions");
  if (options.timeoutMs) args.push("--print-timeout", `${Math.max(1, Math.ceil(options.timeoutMs / 1000))}s`);
  if (options.jsonSchemaPath) args.push("--json-schema", options.jsonSchemaPath);
  return args;
}

const WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit"
]);

function toolTarget(info) {
  const p = info?.parameters ?? {};
  return p.CommandLine ?? p.Path ?? p.TargetFile ?? p.AbsolutePath ?? p.FilePath ?? p.File ?? p.Url ?? p.Query ?? null;
}

// Runs one agy turn. Returns { child, done } so callers can cancel the child.
export function runAgy(options) {
  const args = buildAgyArgs(options);
  const outcome = {
    exitCode: null,
    signal: null,
    spawnError: null,
    conversationId: options.conversationId ?? null,
    init: null,
    result: null,
    tools: [],
    text: "",
    stderr: "",
    nonJsonLines: []
  };

  const child = spawn(agyBin(), args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"]
  });

  const done = new Promise((resolve) => {
    let buffer = "";
    const handleLine = (line) => {
      if (!line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        if (outcome.nonJsonLines.length < 20) outcome.nonJsonLines.push(line.slice(0, 500));
        return;
      }
      options.onEvent?.(event, line);
      if (event.event === "init") {
        outcome.init = event.init ?? null;
        outcome.conversationId = event.conversation_id || outcome.conversationId;
      } else if (event.event === "step_update") {
        const step = event.step_update ?? {};
        outcome.conversationId = step.conversation_id || outcome.conversationId;
        if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
          outcome.text += step.text_delta;
        }
        if (step.step_type === "tool" && step.state === "DONE") {
          const info = step.tool_info ?? {};
          const name = step.tool_name ?? info.name ?? "tool";
          outcome.tools.push({
            name,
            target: toolTarget(info),
            writes: WRITE_TOOLS.has(name),
            error: info.error?.message ?? null
          });
        }
      } else if (event.event === "result") {
        outcome.result = event.result ?? null;
        outcome.conversationId = outcome.result?.conversation_id || outcome.conversationId;
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        handleLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (outcome.stderr.length < 64_000) outcome.stderr += chunk;
      options.onStderr?.(chunk);
    });
    child.on("error", (error) => {
      outcome.spawnError = error;
    });
    child.on("close", (code, signal) => {
      if (buffer) handleLine(buffer);
      outcome.exitCode = code;
      outcome.signal = signal;
      resolve(outcome);
    });

    child.stdin.on("error", () => {
      // agy may exit before reading stdin (bad flags, missing auth); the exit code reports it.
    });
    child.stdin.end(`${JSON.stringify({ event: "user", message: { content: options.prompt } })}\n`);
  });

  return { child, done };
}

export function outcomeStatus(outcome) {
  if (outcome.spawnError) return "ERROR";
  return outcome.result?.status ?? (outcome.exitCode === 0 ? "SUCCESS" : "ERROR");
}

export function outcomeError(outcome) {
  if (outcome.spawnError) {
    return outcome.spawnError.code === "ENOENT"
      ? `Could not find the \`${agyBin()}\` executable on PATH. Run /agy:setup.`
      : `Failed to start agy: ${outcome.spawnError.message}`;
  }
  if (outcome.result?.error) return outcome.result.error;
  if (outcome.exitCode !== 0) {
    const stderr = outcome.stderr.trim().split("\n").slice(-8).join("\n");
    return stderr || `agy exited with code ${outcome.exitCode}${outcome.signal ? ` (${outcome.signal})` : ""}.`;
  }
  return null;
}

function runSync(args, timeoutMs) {
  const out = spawnSync(agyBin(), args, { encoding: "utf8", timeout: timeoutMs });
  return {
    ok: out.status === 0 && !out.error,
    status: out.status,
    error: out.error ?? null,
    stdout: out.stdout ?? "",
    stderr: out.stderr ?? ""
  };
}

export function probeAgy() {
  const report = { found: false, path: null, version: null, authenticated: false, models: [], detail: null };
  const which = spawnSync("sh", ["-c", 'command -v -- "$1"', "sh", agyBin()], { encoding: "utf8" });
  report.path = which.status === 0 ? which.stdout.trim() : null;

  const version = runSync(["--version"], 15_000);
  if (!version.ok) {
    report.detail = version.error?.code === "ENOENT" ? "agy is not installed or not on PATH." : (version.stderr || version.stdout).trim();
    return report;
  }
  report.found = true;
  report.version = version.stdout.trim().split("\n")[0];

  // `agy models` needs a signed-in account, so it doubles as a cheap auth check.
  const models = runSync(["models"], 60_000);
  const lines = models.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^fetching/i.test(line));
  if (models.ok && lines.length > 0) {
    report.authenticated = true;
    report.models = lines.map((line) => line.split(/\s+/)[0]);
  } else {
    report.detail = (models.stderr || models.stdout || "agy models returned nothing").trim().split("\n").slice(-5).join("\n");
  }
  return report;
}
