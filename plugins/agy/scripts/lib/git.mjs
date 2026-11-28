// Collects the git context a review is based on.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DIFF_BUDGET = 400_000; // characters of diff embedded in the prompt
const UNTRACKED_BUDGET = 150_000; // characters of untracked file content
const UNTRACKED_FILE_MAX = 40_000;

export function git(cwd, args) {
  const out = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return { ok: out.status === 0, stdout: out.stdout ?? "", stderr: (out.stderr ?? "").trim() };
}

export function isGitRepo(cwd) {
  return git(cwd, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true";
}

function hasHead(cwd) {
  return git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]).ok;
}

function refExists(cwd, ref) {
  return git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).ok;
}

export function detectDefaultBase(cwd) {
  const originHead = git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead.ok && originHead.stdout.trim()) return originHead.stdout.trim();
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    if (refExists(cwd, candidate)) return candidate;
  }
  return null;
}

function currentBranch(cwd) {
  const out = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return out.ok ? out.stdout.trim() : "HEAD";
}

function truncate(text, budget) {
  if (text.length <= budget) return { text, truncated: false };
  return {
    text: `${text.slice(0, budget)}\n\n[... diff truncated after ${budget} characters; read the remaining files directly ...]\n`,
    truncated: true
  };
}

function isProbablyBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

function untrackedFiles(cwd) {
  const out = git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return out.stdout.split("\0").filter(Boolean);
}

function renderUntracked(cwd, files) {
  let used = 0;
  const blocks = [];
  const skipped = [];
  for (const file of files) {
    const abs = path.join(cwd, file);
    let buffer;
    try {
      // lstat: never follow a symlink out of the repository (it could point at credentials).
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        skipped.push(`${file} (symlink, not inlined)`);
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size > UNTRACKED_FILE_MAX || used + stat.size > UNTRACKED_BUDGET) {
        skipped.push(`${file} (${stat.size} bytes, read it directly)`);
        continue;
      }
      buffer = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (isProbablyBinary(buffer)) {
      skipped.push(`${file} (binary)`);
      continue;
    }
    used += buffer.length;
    blocks.push(`--- new file: ${file}\n${buffer.toString("utf8")}`);
  }
  return { text: blocks.join("\n\n"), skipped };
}

// scope: "auto" | "working-tree" | "branch"
export function collectReviewContext(cwd, { scope = "auto", base = null } = {}) {
  if (!isGitRepo(cwd)) {
    return { empty: true, reason: "This directory is not a git repository, so there is nothing to diff." };
  }
  const status = git(cwd, ["status", "--short", "--untracked-files=all"]).stdout.trimEnd();
  const dirty = status.length > 0;

  let mode = scope;
  if (scope === "auto") mode = base ? "branch" : dirty ? "working-tree" : "branch";

  if (mode === "working-tree") {
    if (!dirty) return { empty: true, reason: "The working tree is clean. Use --base <ref> to review a branch." };
    const headExists = hasHead(cwd);
    const diff = headExists
      ? git(cwd, ["diff", "HEAD", "--no-color", "--no-ext-diff"]).stdout
      : git(cwd, ["diff", "--cached", "--no-color", "--no-ext-diff"]).stdout;
    const untracked = renderUntracked(cwd, untrackedFiles(cwd));
    const cut = truncate(diff, DIFF_BUDGET);
    return {
      empty: false,
      mode,
      label: headExists ? `uncommitted changes on ${currentBranch(cwd)}` : "uncommitted changes (no commits yet)",
      truncated: cut.truncated,
      sections: [
        { title: "git status --short", body: status },
        { title: headExists ? "git diff HEAD" : "git diff --cached", body: cut.text || "(no tracked-file changes)" },
        ...(untracked.text ? [{ title: "Untracked files", body: untracked.text }] : []),
        ...(untracked.skipped.length ? [{ title: "Untracked files not inlined", body: untracked.skipped.join("\n") }] : [])
      ]
    };
  }

  const baseRef = base ?? detectDefaultBase(cwd);
  if (!baseRef) {
    return { empty: true, reason: "Could not find a base branch (origin/HEAD, main or master). Pass --base <ref>." };
  }
  if (!refExists(cwd, baseRef)) return { empty: true, reason: `Base ref \`${baseRef}\` does not exist.` };
  const range = `${baseRef}...HEAD`;
  const diff = git(cwd, ["diff", range, "--no-color", "--no-ext-diff"]).stdout;
  if (!diff.trim()) {
    return {
      empty: true,
      reason: `No changes between ${baseRef} and HEAD.${dirty ? " There are uncommitted changes; use --scope working-tree." : ""}`
    };
  }
  const log = git(cwd, ["log", "--oneline", "--no-decorate", `${baseRef}..HEAD`]).stdout.trimEnd();
  const stat = git(cwd, ["diff", "--stat", range]).stdout.trimEnd();
  const cut = truncate(diff, DIFF_BUDGET);
  return {
    empty: false,
    mode: "branch",
    label: `${currentBranch(cwd)} vs ${baseRef}`,
    truncated: cut.truncated,
    sections: [
      { title: `git log ${baseRef}..HEAD`, body: log || "(no commits)" },
      { title: `git diff --stat ${range}`, body: stat },
      { title: `git diff ${range}`, body: cut.text }
    ]
  };
}
