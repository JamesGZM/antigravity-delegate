import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ChangedFile, TaskDiffOptions, TaskDiffResult } from "./types.js";

const execFileAsync = promisify(execFile);
const MAX_DIFF_BYTES = 256 * 1024;
const MIN_DIFF_BYTES = 1024;
let patchSeq = 0;

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["-c", "core.quotepath=false", ...args], {
      cwd,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? String(error),
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  const res = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return res.exitCode === 0 && res.stdout.trim() === "true";
}

export async function getGitTopLevel(cwd: string): Promise<string | null> {
  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (res.exitCode !== 0) return null;
  const top = res.stdout.trim();
  return top ? path.resolve(top) : null;
}

export async function createDetachedWorktree(
  parentCwd: string,
  worktreePath: string,
): Promise<{
  baseCommit: string;
  repoRoot: string;
  executionSubpath: string;
  parentDirtyFilesCount: number;
}> {
  const repoRoot = await getGitTopLevel(parentCwd);
  if (!repoRoot || !(await isGitRepo(parentCwd))) {
    throw new Error(`isolation_worktree_requires_git: "${parentCwd}" is not a Git repository.`);
  }
  const headRes = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (headRes.exitCode !== 0) {
    throw new Error(
      `isolation_worktree_no_head: Repository has no HEAD commit yet (${headRes.stderr.trim()}).`,
    );
  }
  const baseCommit = headRes.stdout.trim();
  const realParent = fs.realpathSync(parentCwd);
  const realRoot = fs.realpathSync(repoRoot);
  const rel = path.relative(realRoot, realParent);
  const executionSubpath = rel && !rel.startsWith("..") ? rel : "";
  const parentDirtyFilesCount = await countWorkspaceChangedFiles(repoRoot, baseCommit);

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(worktreePath)) {
    await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }

  const addRes = await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath, baseCommit]);
  if (addRes.exitCode !== 0) {
    throw new Error(`worktree_create_failed: ${addRes.stderr.trim()}`);
  }
  return { baseCommit, repoRoot: realRoot, executionSubpath, parentDirtyFilesCount };
}

function parseNumstatZ(output: string): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const parts = token.split("\t");
    if (parts.length < 3) continue;
    const add = parts[0] === "-" ? 0 : Number.parseInt(parts[0] ?? "0", 10) || 0;
    const del = parts[1] === "-" ? 0 : Number.parseInt(parts[1] ?? "0", 10) || 0;
    const inlinePath = parts.slice(2).join("\t");
    if (inlinePath.length > 0) {
      stats.set(inlinePath, { additions: add, deletions: del });
      continue;
    }
    // Under `-z`, renames/copies have an empty 3rd tab field followed by two NUL tokens: oldPath, newPath.
    const newPath = tokens[i + 2];
    if (newPath) {
      stats.set(newPath, { additions: add, deletions: del });
      i += 2;
    }
  }
  return stats;
}

function parseNameStatusZ(output: string): Map<string, ChangedFile["kind"]> {
  const kinds = new Map<string, ChangedFile["kind"]>();
  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const statusToken = tokens[i];
    if (!statusToken) continue;
    const code = statusToken.charAt(0);
    const kind: ChangedFile["kind"] =
      code === "A"
        ? "add"
        : code === "D"
          ? "delete"
          : code === "R"
            ? "rename"
            : code === "M"
              ? "modify"
              : "unknown";
    if (code === "R" || code === "C") {
      const newPath = tokens[i + 2];
      if (newPath) {
        kinds.set(newPath, kind);
      }
      i += 2;
    } else {
      const filePath = tokens[i + 1];
      if (filePath) {
        kinds.set(filePath, kind);
      }
      i += 1;
    }
  }
  return kinds;
}

function formatUntrackedFileDiff(cwd: string, relPath: string): { diff: string; lines: number } {
  const fullPath = path.join(cwd, relPath);
  if (!fs.existsSync(fullPath)) return { diff: "", lines: 0 };
  const stat = fs.statSync(fullPath);
  if (!stat.isFile() || stat.size > 256 * 1024) {
    return {
      diff: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[binary or large file omitted (${stat.size} bytes)]\n`,
      lines: 0,
    };
  }
  const content = fs.readFileSync(fullPath);
  if (content.includes(0)) {
    return {
      diff: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`,
      lines: 0,
    };
  }
  const text = content.toString("utf8");
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  if (lines.length > 0 && lines.at(-1) === "") {
    lines.pop();
  }
  const body = lines.map((l) => `+${l}`).join("\n");
  const count = lines.length;
  return {
    diff: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${count} @@\n${body}\n`,
    lines: count,
  };
}

function sanitizeRepoPaths(repoRoot: string, paths?: string[]): string[] {
  if (!paths || paths.length === 0) return [];
  const realRoot = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let rel: string;
    if (path.isAbsolute(trimmed)) {
      const resolved = fs.existsSync(trimmed) ? fs.realpathSync(trimmed) : path.resolve(trimmed);
      rel = path.relative(realRoot, resolved);
    } else {
      rel = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
    }
    const posixRel = rel.replace(/\\/g, "/");
    if (!posixRel || posixRel === "." || posixRel.startsWith("..") || path.isAbsolute(posixRel)) {
      continue;
    }
    if (!seen.has(posixRel)) {
      seen.add(posixRel);
      out.push(posixRel);
    }
  }
  return out;
}

export async function computeGitDiff(
  taskId: string,
  targetCwd: string,
  options?: Pick<TaskDiffOptions, "paths" | "maxBytes"> & { baseRef?: string },
): Promise<TaskDiffResult> {
  if (!fs.existsSync(targetCwd) || !(await isGitRepo(targetCwd))) {
    return {
      taskId,
      cwd: targetCwd,
      isGitRepo: false,
      files: [],
      diff: "",
      truncated: false,
    };
  }

  const repoRoot = (await getGitTopLevel(targetCwd)) ?? targetCwd;
  const baseRef = options?.baseRef || "HEAD";
  const maxBytes = Math.max(MIN_DIFF_BYTES, options?.maxBytes ?? MAX_DIFF_BYTES);
  const hasExplicitPaths = Boolean(options?.paths && options.paths.length > 0);
  const safePaths = sanitizeRepoPaths(repoRoot, options?.paths);

  if (hasExplicitPaths && safePaths.length === 0) {
    return {
      taskId,
      cwd: targetCwd,
      repoRoot,
      isGitRepo: true,
      baseRef,
      files: [],
      diff: "",
      truncated: false,
    };
  }

  const pathArgs = safePaths.length > 0 ? ["--", ...safePaths] : [];

  const [numstatRes, nameStatusRes, diffRes, untrackedRes] = await Promise.all([
    runGit(repoRoot, ["diff", baseRef, "--numstat", "-z", ...pathArgs]),
    runGit(repoRoot, ["diff", baseRef, "--name-status", "-z", ...pathArgs]),
    runGit(repoRoot, ["diff", baseRef, "--unified=3", ...pathArgs]),
    runGit(repoRoot, ["ls-files", "-z", "--others", "--exclude-standard", ...pathArgs]),
  ]);

  const stats = parseNumstatZ(numstatRes.stdout);
  const kinds = parseNameStatusZ(nameStatusRes.stdout);
  const files: ChangedFile[] = [];

  for (const [filePath, kind] of kinds.entries()) {
    const st = stats.get(filePath);
    files.push({
      path: filePath,
      kind,
      additions: st?.additions,
      deletions: st?.deletions,
    });
  }

  let combinedDiff = diffRes.stdout;
  const untrackedPaths = untrackedRes.stdout.split("\0").filter((p) => p.length > 0);

  for (const relPath of untrackedPaths) {
    const formatted = formatUntrackedFileDiff(repoRoot, relPath);
    files.push({
      path: relPath,
      kind: "add",
      additions: formatted.lines,
      deletions: 0,
    });
    if (Buffer.byteLength(combinedDiff, "utf8") < maxBytes) {
      combinedDiff += (combinedDiff.endsWith("\n") || combinedDiff.length === 0 ? "" : "\n") + formatted.diff;
    }
  }

  const cut = truncateUtf8Bytes(combinedDiff, maxBytes);
  const truncated = cut.truncated;
  if (truncated) {
    combinedDiff = `${cut.text}\n\n... [diff truncated at ${Math.round(maxBytes / 1024)} KiB]`;
  }

  return {
    taskId,
    cwd: targetCwd,
    repoRoot,
    isGitRepo: true,
    baseRef,
    files,
    diff: combinedDiff,
    truncated,
  };
}

export async function listWorkspaceChangedPaths(
  targetCwd: string,
  baseRef = "HEAD",
): Promise<string[]> {
  if (!fs.existsSync(targetCwd) || !(await isGitRepo(targetCwd))) {
    return [];
  }
  const repoRoot = (await getGitTopLevel(targetCwd)) ?? targetCwd;
  const [trackedRes, untrackedRes] = await Promise.all([
    runGit(repoRoot, ["diff", baseRef, "--name-only", "-z"]),
    runGit(repoRoot, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  const paths = new Set<string>();
  for (const out of [trackedRes.stdout, untrackedRes.stdout]) {
    for (const p of out.split("\0")) {
      if (p) paths.add(p);
    }
  }
  return Array.from(paths);
}

export async function countWorkspaceChangedFiles(
  targetCwd: string,
  baseRef = "HEAD",
): Promise<number> {
  return (await listWorkspaceChangedPaths(targetCwd, baseRef)).length;
}

export async function applyWorktreeChanges(
  parentCwd: string,
  worktreePath: string,
  baseCommit?: string,
): Promise<{ appliedFiles: number }> {
  if (!fs.existsSync(worktreePath)) {
    throw new Error(`worktree_missing: "${worktreePath}" no longer exists.`);
  }

  const parentRepoRoot = (await getGitTopLevel(parentCwd)) ?? parentCwd;
  const baseRef = baseCommit || "HEAD";

  // Stage intent-to-add for untracked files in the isolated worktree so `git diff <baseRef>` captures everything cleanly.
  await runGit(worktreePath, ["add", "-N", "--", "."]);
  const patchRes = await runGit(worktreePath, ["diff", baseRef, "--binary"]);
  if (patchRes.exitCode !== 0) {
    throw new Error(`worktree_diff_failed: ${patchRes.stderr.trim()}`);
  }
  const patch = patchRes.stdout;
  if (!patch.trim()) {
    return { appliedFiles: 0 };
  }

  const statRes = await runGit(worktreePath, ["diff", baseRef, "--name-only", "-z"]);
  const appliedFiles = statRes.stdout.split("\0").filter((p) => p.length > 0).length;

  const tmpPatch = path.join(
    path.dirname(worktreePath),
    `${path.basename(worktreePath)}.${process.pid}.${Date.now()}.${++patchSeq}.patch`,
  );
  fs.writeFileSync(tmpPatch, patch, { mode: 0o600 });
  try {
    const checkRes = await runGit(parentRepoRoot, ["apply", "--check", tmpPatch]);
    if (checkRes.exitCode !== 0) {
      throw new Error(`worktree_apply_conflict: ${checkRes.stderr.trim()}`);
    }
    const applyRes = await runGit(parentRepoRoot, ["apply", tmpPatch]);
    if (applyRes.exitCode !== 0) {
      throw new Error(`worktree_apply_failed: ${applyRes.stderr.trim()}`);
    }
  } finally {
    fs.rmSync(tmpPatch, { force: true });
  }

  return { appliedFiles };
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  if (maxBytes <= 0) {
    return { text: "", truncated: true };
  }
  let end = maxBytes;
  if ((buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
      end--;
    }
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export function sliceUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return text;
  }
  if (maxBytes <= 0) {
    return "";
  }
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

export function formatHeadTailPreview(
  text: string,
  maxBytes: number,
  notice: string,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  const available = Math.max(0, maxBytes - noticeBytes);
  if (available < 64) {
    return { text: truncateUtf8Bytes(text, maxBytes).text, truncated: true };
  }
  const headBudget = Math.floor(available * 0.65);
  const tailBudget = available - headBudget;
  const head = truncateUtf8Bytes(text, headBudget).text;
  const tail = sliceUtf8Tail(text, tailBudget);
  return {
    text: `${head}${notice}${tail}`,
    truncated: true,
  };
}

export async function discardWorktree(parentCwd: string, worktreePath: string): Promise<void> {
  if (fs.existsSync(parentCwd)) {
    const parentRepoRoot = (await getGitTopLevel(parentCwd)) ?? parentCwd;
    await runGit(parentRepoRoot, ["worktree", "remove", "--force", worktreePath]);
    await runGit(parentRepoRoot, ["worktree", "prune"]);
  }
  fs.rmSync(worktreePath, { recursive: true, force: true });
}
