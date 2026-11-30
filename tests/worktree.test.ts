import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Orchestrator } from "../src/core/orchestrator.js";
import { TaskStore } from "../src/core/store.js";
import {
  applyWorktreeChanges,
  computeGitDiff,
  countWorkspaceChangedFiles,
  createDetachedWorktree,
  discardWorktree,
  truncateUtf8Bytes,
} from "../src/core/worktree.js";

function git(cwd: string, args: string[]) {
  const out = execFileSync("git", args, { cwd, encoding: "utf8" });
  if (args[0] === "init") {
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd, encoding: "utf8" });
  }
  return out;
}

describe("Git worktree isolation and diff/apply", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes dirty parent edits from worktree, computes diff, applies cleanly, and discards", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ag-wt-"));
    tmpDirs.push(root);

    const repoDir = path.join(root, "repo");
    const wtDir = path.join(root, "wt", "task_1");
    fs.mkdirSync(repoDir, { recursive: true });

    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.name", "Test User"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "app.txt"), "line1\n");
    git(repoDir, ["add", "app.txt"]);
    git(repoDir, ["commit", "-m", "initial"]);

    // Uncommitted edit in parent repo must NOT appear in worktree
    fs.writeFileSync(path.join(repoDir, "dirty.txt"), "parent dirty\n");

    const { baseCommit, parentDirtyFilesCount } = await createDetachedWorktree(repoDir, wtDir);
    expect(baseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(parentDirtyFilesCount).toBe(1);
    expect(fs.existsSync(path.join(wtDir, "dirty.txt"))).toBe(false);

    // Child modifies existing file and adds a new file inside isolated worktree
    fs.writeFileSync(path.join(wtDir, "app.txt"), "line1\nline2\n");
    fs.writeFileSync(path.join(wtDir, "added.txt"), "new file\n");

    const diff = await computeGitDiff("task_1", wtDir);
    expect(diff.isGitRepo).toBe(true);
    expect(diff.files.map((f) => f.path).sort()).toEqual(["added.txt", "app.txt"]);
    expect(diff.diff).toContain("+line2");
    expect(diff.diff).toContain("+new file");

    // Parent still untouched before apply
    expect(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8")).toBe("line1\n");
    expect(fs.existsSync(path.join(repoDir, "added.txt"))).toBe(false);

    const applied = await applyWorktreeChanges(repoDir, wtDir);
    expect(applied.appliedFiles).toBe(2);
    expect(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8")).toBe("line1\nline2\n");
    expect(fs.readFileSync(path.join(repoDir, "added.txt"), "utf8")).toBe("new file\n");

    await discardWorktree(repoDir, wtDir);
    expect(fs.existsSync(wtDir)).toBe(false);
  });

  it("preserves subdirectory executionCwd and applies diff cleanly to parent repo root", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ag-wt-sub-"));
    tmpDirs.push(root);

    const repoDir = path.join(root, "repo");
    const subDir = path.join(repoDir, "packages", "sub");
    const wtDir = path.join(root, "wt", "task_sub");
    fs.mkdirSync(subDir, { recursive: true });

    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.name", "Test User"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(subDir, "mod.ts"), "export const x = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init sub"]);

    const { executionSubpath, repoRoot } = await createDetachedWorktree(subDir, wtDir);
    expect(executionSubpath).toBe(path.join("packages", "sub"));
    expect(repoRoot).toBe(fs.realpathSync(repoDir));

    const wtSubDir = path.join(wtDir, executionSubpath);
    fs.writeFileSync(path.join(wtSubDir, "mod.ts"), "export const x = 2;\n");

    const diff = await computeGitDiff("task_sub", wtSubDir);
    expect(diff.isGitRepo).toBe(true);
    expect(diff.repoRoot).toBe(fs.realpathSync(wtDir));
    expect(diff.files.map((f) => f.path)).toEqual(["packages/sub/mod.ts"]);

    const applied = await applyWorktreeChanges(subDir, wtDir);
    expect(applied.appliedFiles).toBe(1);
    expect(fs.readFileSync(path.join(subDir, "mod.ts"), "utf8")).toBe("export const x = 2;\n");

    await discardWorktree(subDir, wtDir);
    expect(fs.existsSync(wtDir)).toBe(false);
  });

  it("uses baseCommit for worktree diff/apply when child commits inside worktree, and supports path/maxBytes filters", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ag-wt-commit-"));
    tmpDirs.push(root);

    const repoDir = path.join(root, "repo");
    const wtDir = path.join(root, "wt", "task_commit");
    fs.mkdirSync(repoDir, { recursive: true });

    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.name", "Test User"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "a.txt"), "base-a\n");
    fs.writeFileSync(path.join(repoDir, "b.txt"), "base-b\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "initial"]);

    const { baseCommit } = await createDetachedWorktree(repoDir, wtDir);

    // Child commits inside worktree AND leaves another file uncommitted
    fs.writeFileSync(path.join(wtDir, "a.txt"), "committed-a\n");
    git(wtDir, ["add", "a.txt"]);
    git(wtDir, ["commit", "-m", "child commit"]);
    fs.writeFileSync(path.join(wtDir, "b.txt"), "uncommitted-b\n");

    const full = await computeGitDiff("task_commit", wtDir, { baseRef: baseCommit });
    expect(full.files.map((f) => f.path).sort()).toEqual(["a.txt", "b.txt"]);
    expect(full.diff).toContain("+committed-a");
    expect(full.diff).toContain("+uncommitted-b");

    const filtered = await computeGitDiff("task_commit", wtDir, {
      baseRef: baseCommit,
      paths: ["a.txt"],
    });
    expect(filtered.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(filtered.diff).toContain("+committed-a");
    expect(filtered.diff).not.toContain("+uncommitted-b");

    const applied = await applyWorktreeChanges(repoDir, wtDir, baseCommit);
    expect(applied.appliedFiles).toBe(2);
    expect(fs.readFileSync(path.join(repoDir, "a.txt"), "utf8")).toBe("committed-a\n");
    expect(fs.readFileSync(path.join(repoDir, "b.txt"), "utf8")).toBe("uncommitted-b\n");

    await discardWorktree(repoDir, wtDir);
  });

  it("scopes shared-mode subdirectory touchedFiles accurately and counts total workspace changes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ag-shared-sub-"));
    tmpDirs.push(root);

    const repoDir = path.join(root, "repo");
    const subDir = path.join(repoDir, "packages", "sub");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(subDir, { recursive: true });

    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.name", "Test User"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "other.txt"), "orig\n");
    fs.writeFileSync(path.join(subDir, "mod.ts"), "export const x = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    // Pre-existing dirty edit at repo root + task edit inside subdirectory
    fs.writeFileSync(path.join(repoDir, "other.txt"), "dirty-unrelated\n");
    fs.writeFileSync(path.join(subDir, "mod.ts"), "export const x = 2;\n");

    expect(await countWorkspaceChangedFiles(subDir)).toBe(2);

    const store = new TaskStore(dataDir);
    const orchestrator = new Orchestrator({ store });
    const now = new Date().toISOString();
    store.create({
      taskId: "task_sub_shared",
      provider: "codex",
      providerThreadId: "thr_sub",
      providerTurnId: null,
      title: "Subdir shared task",
      role: "implementation",
      prompt: "edit mod.ts",
      cwd: subDir,
      executionCwd: subDir,
      isolation: "shared",
      model: "gpt-5.4",
      executedModel: "gpt-5.4",
      reasoningEffort: "medium",
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      status: "completed",
      workState: "result_available",
      summary: "Done",
      error: null,
      createdAt: now,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      turnCount: 1,
      touchedFiles: ["mod.ts"],
      changedFiles: [{ path: "mod.ts", kind: "modify" }],
      pendingApprovals: [],
      timeline: [],
    });

    const scoped = await orchestrator.getTaskDiff("task_sub_shared");
    expect(scoped.scope).toBe("task");
    expect(scoped.workspaceChangedFilesCount).toBe(2);
    expect(scoped.files.map((f) => f.path)).toEqual(["packages/sub/mod.ts"]);
    expect(scoped.diff).toContain("+export const x = 2;");
    expect(scoped.diff).not.toContain("dirty-unrelated");
  });

  it("truncates UTF-8 strings on valid multi-byte boundaries (Chinese & emoji)", () => {
    const sample = "中文😀測試"; // 3+3+4+3+3 = 16 bytes
    const cutAt7 = truncateUtf8Bytes(sample, 7);
    expect(cutAt7.truncated).toBe(true);
    expect(cutAt7.text).toBe("中文");
    const cutAt10 = truncateUtf8Bytes(sample, 10);
    expect(cutAt10.text).toBe("中文😀");
    expect(cutAt10.text).not.toContain("\uFFFD");
  });

  it("handles non-ASCII Chinese paths and renamed files with numstat line counts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ag-wt-cjk-"));
    tmpDirs.push(root);

    const repoDir = path.join(root, "repo");
    const wtDir = path.join(root, "wt", "task_cjk");
    fs.mkdirSync(repoDir, { recursive: true });

    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.name", "Test User"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "舊檔名.txt"), "hello\nworld\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init cjk"]);

    const { baseCommit } = await createDetachedWorktree(repoDir, wtDir);

    // Rename + modify in worktree, and add an untracked Chinese file
    git(wtDir, ["mv", "舊檔名.txt", "新檔名.txt"]);
    fs.writeFileSync(path.join(wtDir, "新檔名.txt"), "hello\nworld\nadded-line\n");
    git(wtDir, ["add", "新檔名.txt"]);
    git(wtDir, ["commit", "-m", "rename cjk"]);
    fs.writeFileSync(path.join(wtDir, "新增筆記.md"), "筆記第一行\n筆記第二行\n");

    const diff = await computeGitDiff("task_cjk", wtDir, { baseRef: baseCommit });
    expect(diff.files.find((f) => f.path === "新檔名.txt")).toEqual({
      path: "新檔名.txt",
      kind: "rename",
      additions: 1,
      deletions: 0,
    });
    expect(diff.files.find((f) => f.path === "新增筆記.md")).toEqual({
      path: "新增筆記.md",
      kind: "add",
      additions: 2,
      deletions: 0,
    });
    expect(diff.diff).toContain("+筆記第一行");

    const applied = await applyWorktreeChanges(repoDir, wtDir, baseCommit);
    expect(applied.appliedFiles).toBe(2);
    expect(fs.existsSync(path.join(repoDir, "新檔名.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, "新增筆記.md"), "utf8")).toBe("筆記第一行\n筆記第二行\n");
  });
});
