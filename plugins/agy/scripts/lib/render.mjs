// Markdown rendering for companion output.

import path from "node:path";

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return "?";
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function formatTokens(n) {
  if (!Number.isFinite(n)) return "?";
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

function relativeTo(root, abs) {
  const rel = path.relative(root, abs);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : abs;
}

function fileUrlToPath(url) {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url.replace(/^file:\/\//, "");
  }
}

// agy writes links like [m.py](file:///abs/m.py#L10-L20). Claude Code renders
// `path:line` as clickable, so rewrite them into workspace-relative references.
export function rewriteFileLinks(text, root) {
  if (!text) return "";
  return text.replace(/\[([^\]\n]*)\]\((file:\/\/[^)\s]+)\)/g, (_match, label, url) => {
    const [base, hash = ""] = url.split("#");
    const rel = relativeTo(root, fileUrlToPath(base));
    const lines = hash.match(/^L(\d+)(?:-L?(\d+))?$/);
    const ref = lines ? `${rel}:${lines[1]}${lines[2] && lines[2] !== lines[1] ? `-${lines[2]}` : ""}` : rel;
    const plainLabel = label.replace(/`/g, "");
    if (!plainLabel || plainLabel === ref || plainLabel === rel || plainLabel === path.basename(rel)) return `\`${ref}\``;
    return `${label} (\`${ref}\`)`;
  });
}

function metaLine(outcome, job) {
  const r = outcome.result ?? {};
  const parts = [];
  if (outcome.conversationId) parts.push(`conversation \`${outcome.conversationId}\``);
  parts.push(`status ${r.status ?? "UNKNOWN"}`);
  if (Number.isFinite(r.duration_seconds)) parts.push(formatDuration(r.duration_seconds));
  if (r.usage?.total_tokens) parts.push(`${formatTokens(r.usage.total_tokens)} tokens`);
  if (outcome.init?.model) parts.push(`model ${outcome.init.model}`);
  if (job?.id) parts.push(`job \`${job.id}\``);
  return parts.join(" · ");
}

function deniedSection(outcome) {
  const denied = outcome.result?.denied_actions ?? [];
  if (!denied.length) return [];
  const names = denied.map((d) => `\`${d.action}\`${d.display_name ? ` (${d.display_name})` : ""}`).join(", ");
  return [
    "",
    `**Permission-denied actions:** ${names}. Headless agy cannot ask for approval, so these were skipped. ` +
      "Allow them under `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`, or rerun with `--yolo` if you trust the task."
  ];
}

export function renderTaskResult(outcome, { root, job, error, readOnly }) {
  const lines = [];
  const response = rewriteFileLinks((outcome.result?.response || outcome.text || "").trim(), root);

  if (error) {
    lines.push(`**Antigravity run failed:** ${error}`);
    if (response) lines.push("", "Partial response:", "", response);
  } else {
    lines.push(response || "_(agy returned an empty response)_");
  }

  const touched = [...new Set(outcome.tools.filter((t) => t.writes && !t.error && t.target).map((t) => relativeTo(root, t.target)))];
  const commands = outcome.tools.filter((t) => t.name === "run_command" && t.target);

  lines.push("", "---");
  if (touched.length) lines.push(`**Files changed by agy:** ${touched.map((f) => `\`${f}\``).join(", ")}`);
  else if (!readOnly && !error) lines.push("**Files changed by agy:** none");
  if (commands.length) {
    const shown = commands.slice(0, 8).map((c) => {
      const one = c.target.replace(/\s+/g, " ").replace(/`/g, "'").trim();
      return `\`${one.length > 80 ? `${one.slice(0, 77)}...` : one}\``;
    });
    lines.push(`**Commands run:** ${shown.join(", ")}${commands.length > 8 ? ` and ${commands.length - 8} more` : ""}`);
  }
  lines.push(...deniedSection(outcome));
  lines.push(metaLine(outcome, job));
  if (outcome.conversationId) {
    lines.push(`Continue with \`/agy:rescue --resume <follow-up>\`, or open it in agy: \`agy --conversation ${outcome.conversationId}\``);
  }
  return `${lines.join("\n")}\n`;
}

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

export function renderReview(outcome, { root, job, error, target, title = "Antigravity review" }) {
  const lines = [`# ${title}: ${target}`, ""];
  const structured = outcome.result?.structured_output;

  if (error) {
    lines.push(`**Review failed:** ${error}`);
  } else if (!structured || typeof structured !== "object" || !Array.isArray(structured.findings)) {
    lines.push("_agy did not return structured output; raw response follows._", "", rewriteFileLinks(outcome.result?.response || outcome.text || "", root).trim());
  } else {
    const verdict = structured.verdict === "approve" ? "✅ approve" : "⚠️ needs attention";
    lines.push(`**Verdict:** ${verdict}`, "", rewriteFileLinks(structured.summary ?? "", root));
    const findings = [...structured.findings].sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));
    lines.push("", `## Findings (${findings.length})`);
    if (!findings.length) lines.push("", "No material findings.");
    findings.forEach((f, i) => {
      const file = f.file ? relativeTo(root, f.file) : "?";
      const loc = f.line_start ? `${file}:${f.line_start}${f.line_end && f.line_end !== f.line_start ? `-${f.line_end}` : ""}` : file;
      const conf = Number.isFinite(f.confidence) ? ` · confidence ${f.confidence.toFixed(2)}` : "";
      lines.push(
        "",
        `### ${i + 1}. [${(f.severity ?? "?").toUpperCase()}] ${f.title}`,
        `\`${loc}\`${conf}`,
        "",
        rewriteFileLinks(f.body ?? "", root).trim()
      );
      if (f.recommendation) lines.push("", `**Recommendation:** ${rewriteFileLinks(f.recommendation, root).trim()}`);
    });
    if (Array.isArray(structured.next_steps) && structured.next_steps.length) {
      lines.push("", "## Next steps", ...structured.next_steps.map((s) => `- ${rewriteFileLinks(s, root)}`));
    }
  }
  lines.push("", "---", ...deniedSection(outcome), metaLine(outcome, job));
  return `${lines.join("\n")}\n`;
}
