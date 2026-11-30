import { FileCode2, GitMerge, Trash2 } from "lucide-react";
import { isTaskActive, type TaskDiffResult, type TaskSummaryView } from "../types.js";

function resolveAbsolutePath(baseCwd: string, filePath: string): string {
  if (filePath.startsWith("/")) return filePath;
  const trimmedBase = baseCwd.endsWith("/") ? baseCwd.slice(0, -1) : baseCwd;
  return `${trimmedBase}/${filePath}`;
}

export function DiffViewer({
  task,
  diffData,
  loading,
  worktreeBusy,
  onOpenFile,
  onApplyWorktree,
  onDiscardWorktree,
  onToggleScope,
}: {
  task: TaskSummaryView;
  diffData: TaskDiffResult | null;
  loading: boolean;
  worktreeBusy: boolean;
  onOpenFile: (absPath: string) => void;
  onApplyWorktree?: () => void;
  onDiscardWorktree?: () => void;
  onToggleScope?: (scope: "task" | "workspace") => void;
}) {
  const taskActive = isTaskActive(task.status);
  const showWorktreeBar =
    task.isolation === "worktree" && !task.worktreeDiscarded;
  const showScopeBar =
    task.isolation === "shared" &&
    Boolean(diffData?.scope) &&
    Boolean(onToggleScope);

  if (loading && !diffData) {
    return (
      <div style={{ padding: 14, color: "var(--color-text-secondary, #71717a)" }}>
        Computing diff...
      </div>
    );
  }

  const files = diffData?.files ?? task.changedFiles;
  const lines = diffData?.diff ? diffData.diff.split("\n") : [];
  const fileBaseCwd = diffData?.repoRoot || task.executionCwd;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {showScopeBar && diffData && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "6px 10px",
            borderRadius: 7,
            border: "1px solid var(--color-border-secondary, rgba(128,128,128,0.18))",
            background: "var(--color-background-secondary, rgba(128,128,128,0.04))",
            fontSize: 11.5,
          }}
        >
          <span style={{ color: "var(--color-text-secondary, #71717a)" }}>
            {diffData.scope === "task"
              ? `Task-touched files (${files.length})`
              : `All workspace uncommitted changes (${files.length})`}
            {diffData.scope === "task" &&
            diffData.workspaceChangedFilesCount !== undefined &&
            diffData.workspaceChangedFilesCount > files.length
              ? ` · ${diffData.workspaceChangedFilesCount} total in workspace`
              : ""}
          </span>
          <button
            type="button"
            className="btn"
            style={{ padding: "3px 8px", fontSize: 11 }}
            disabled={loading}
            onClick={() =>
              onToggleScope?.(diffData.scope === "task" ? "workspace" : "task")
            }
          >
            {diffData.scope === "task" ? "Show all workspace" : "Show task files only"}
          </button>
        </div>
      )}
      {showWorktreeBar && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "8px 10px",
            borderRadius: 8,
            border: "1px solid var(--color-border-primary, rgba(128,128,128,0.22))",
            background: "var(--color-background-secondary, rgba(128,128,128,0.05))",
          }}
        >
          <span style={{ fontSize: 12 }}>
            {task.worktreeApplied
              ? "Worktree changes applied to workspace."
              : taskActive
                ? "Isolated Git worktree task is still running..."
                : "Isolated Git worktree changes ready for review."}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            {!task.worktreeApplied && onApplyWorktree && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={worktreeBusy || taskActive}
                onClick={onApplyWorktree}
              >
                <GitMerge size={13} />
                Apply to Workspace
              </button>
            )}
            {onDiscardWorktree && (
              <button
                type="button"
                className="btn btn-danger"
                disabled={worktreeBusy}
                onClick={onDiscardWorktree}
              >
                <Trash2 size={13} />
                Discard Worktree
              </button>
            )}
          </div>
        </div>
      )}

      {files.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {files.map((f) => (
            <button
              key={f.path}
              type="button"
              className="btn"
              onClick={() => onOpenFile(resolveAbsolutePath(fileBaseCwd, f.path))}
              title="Open file in Antigravity side pane"
            >
              <FileCode2 size={12} />
              <span className="mono">{f.path}</span>
              {(f.additions !== undefined || f.deletions !== undefined) && (
                <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>
                  +{f.additions ?? 0}/-{f.deletions ?? 0}
                </span>
              )}
            </button>
          ))}
        </div>
      )}

      {lines.length > 0 ? (
        <div className="diff-block">
          {lines.map((line, i) => {
            const cls =
              line.startsWith("+") && !line.startsWith("+++")
                ? "add"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "del"
                  : line.startsWith("@@") || line.startsWith("diff --git")
                    ? "hunk"
                    : "";
            return (
              <div key={i} className={`diff-line ${cls}`}>
                {line || " "}
              </div>
            );
          })}
        </div>
      ) : (
        <div style={{ padding: 10, color: "var(--color-text-secondary, #71717a)", fontSize: 12 }}>
          No uncommitted diff detected in {task.executionCwd}.
        </div>
      )}
    </div>
  );
}
