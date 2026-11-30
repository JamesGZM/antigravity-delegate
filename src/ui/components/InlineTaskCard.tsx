import { useState } from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  FileCode2,
  GitBranch,
  Globe,
  Layers,
  MessageSquarePlus,
  Paperclip,
  Square,
  Terminal,
} from "lucide-react";
import {
  isTaskActive,
  type ApprovalDecision,
  type TaskDiffResult,
  type TaskSummaryView,
  type TimelineEvent,
  type UserInputAnswers,
} from "../types.js";
import { ApprovalBanner } from "./ApprovalBanner.js";
import { DiffViewer } from "./DiffViewer.js";
import { LiveElapsed, StatusDot } from "./StatusBadge.js";

export function InlineTaskCard({
  task,
  events,
  diffData,
  diffLoading,
  busyApprovalId,
  worktreeBusy,
  canSendMessage,
  canUpdateContext,
  onRespondApproval,
  onCancel,
  onOpenFile,
  onLoadDiff,
  onApplyWorktree,
  onDiscardWorktree,
  onSendToChat,
  onAttachContext,
  onSwitchToPanel,
}: {
  task: TaskSummaryView;
  events: TimelineEvent[];
  diffData: TaskDiffResult | null;
  diffLoading: boolean;
  busyApprovalId: string | null;
  worktreeBusy: boolean;
  canSendMessage: boolean;
  canUpdateContext: boolean;
  onRespondApproval: (
    approvalId: string,
    decision: ApprovalDecision,
    answers?: UserInputAnswers,
  ) => void;
  onCancel: () => void;
  onOpenFile: (absPath: string) => void;
  onLoadDiff: (scope?: "task" | "workspace") => void;
  onApplyWorktree: () => void;
  onDiscardWorktree: () => void;
  onSendToChat: () => void;
  onAttachContext: () => void;
  onSwitchToPanel: () => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [showDiff, setShowDiff] = useState(false);

  const active = isTaskActive(task.status);
  const displayEvents = expanded ? events.slice(-10) : events.slice(-2);

  return (
    <div className="card-shell">
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "10px 12px",
          borderBottom: "1px solid var(--color-border-secondary, rgba(128,128,128,0.18))",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <StatusDot status={task.status} />
          <span
            style={{
              fontWeight: 600,
              fontSize: 13,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {task.title}
          </span>
          <span className="pill">{task.role}</span>
          {(task.executedModel || task.model) && (
            <span className="pill mono">
              {task.executedModel || task.model}
              {task.reasoningEffort ? ` · ${task.reasoningEffort}` : ""}
            </span>
          )}
          {task.modelOptions?.serviceTier && task.modelOptions.serviceTier !== "standard" && (
            <span className="pill">
              {task.modelOptions.serviceTier === "priority"
                ? "Fast"
                : String(task.modelOptions.serviceTier)}
            </span>
          )}
          {task.runtimeMode === "full-access" && (
            <span
              className="pill"
              title="Running without filesystem/network sandbox"
              style={{
                borderColor: "var(--color-border-warning, rgba(217, 119, 6, 0.5))",
                background: "var(--color-background-warning, rgba(217, 119, 6, 0.12))",
                color: "var(--color-text-warning, #b45309)",
              }}
            >
              full-access
            </span>
          )}
          {task.isolation === "worktree" && (
            <span className="pill">
              <GitBranch size={10} />
              worktree
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <LiveElapsed status={task.status} startedAt={task.startedAt} completedAt={task.completedAt} />
          <button
            type="button"
            className="btn"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? "Collapse activity" : "Expand activity"}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            {task.status}
          </button>
        </div>
      </div>

      {/* Inline approval requests */}
      <ApprovalBanner
        approvals={task.pendingApprovals}
        busyId={busyApprovalId}
        onDecision={onRespondApproval}
      />

      {/* Activity & Result */}
      <div style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
        {task.error && (
          <div
            style={{
              padding: "8px 10px",
              borderRadius: 6,
              fontSize: 12,
              background: "var(--color-background-danger, rgba(220,38,38,0.1))",
              color: "var(--color-text-danger, #dc2626)",
            }}
          >
            {task.error}
          </div>
        )}

        {task.worktreeParentDirtyWarning && (
          <div
            style={{
              padding: "6px 10px",
              borderRadius: 6,
              fontSize: 11.5,
              border: "1px solid var(--color-border-warning, rgba(217, 119, 6, 0.4))",
              background: "var(--color-background-warning, rgba(217, 119, 6, 0.08))",
              color: "var(--color-text-warning, #b45309)",
            }}
          >
            {task.worktreeParentDirtyWarning}
          </div>
        )}

        {displayEvents.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            {displayEvents.map((ev) => (
              <div key={ev.id} className="timeline-item">
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 500 }}>
                  {ev.kind === "command" && <Terminal size={12} />}
                  {ev.kind === "file_change" && <FileCode2 size={12} />}
                  {ev.kind === "subagent" && <Bot size={12} />}
                  {ev.kind === "web_search" && <Globe size={12} />}
                  {ev.kind === "compaction" && <Layers size={12} />}
                  <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {ev.title}
                  </span>
                  {ev.status && (
                    <span style={{ fontSize: 11, color: "var(--color-text-secondary, #71717a)" }}>
                      {ev.status}
                    </span>
                  )}
                </div>
                {expanded && ev.detail && (ev.kind !== "message" || !task.summary) && (
                  <pre
                    className="mono pre-wrap"
                    style={{
                      margin: "4px 0 0",
                      fontSize: 11,
                      color: "var(--color-text-secondary, #71717a)",
                      maxHeight: 110,
                      overflowY: "auto",
                    }}
                  >
                    {ev.detail}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}

        {task.summary && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div
              className="pre-wrap"
              style={{
                padding: "8px 10px",
                borderRadius: 7,
                border: "1px solid var(--color-border-secondary, rgba(128,128,128,0.18))",
                background: "var(--color-background-primary, transparent)",
                fontSize: 12.5,
                maxHeight: expanded ? 240 : 90,
                overflowY: "auto",
              }}
            >
              {task.summary}
            </div>
            {task.fullSummaryPath && (
              <div>
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: 11, padding: "3px 8px" }}
                  onClick={() => onOpenFile(task.fullSummaryPath!)}
                >
                  <FileCode2 size={11} />
                  Open full summary
                </button>
              </div>
            )}
          </div>
        )}

        {showDiff && (
          <DiffViewer
            task={task}
            diffData={diffData}
            loading={diffLoading}
            worktreeBusy={worktreeBusy}
            onOpenFile={onOpenFile}
            onApplyWorktree={onApplyWorktree}
            onDiscardWorktree={onDiscardWorktree}
            onToggleScope={(scope) => onLoadDiff(scope)}
          />
        )}

        {/* Footer actions */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            paddingTop: 4,
          }}
        >
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            <button
              type="button"
              className="btn"
              onClick={() => {
                const next = !showDiff;
                setShowDiff(next);
                if (next) onLoadDiff();
              }}
            >
              <FileCode2 size={12} />
              {showDiff ? "Hide Diff" : `Diff (${task.changedFilesCount})`}
            </button>
            <button type="button" className="btn" onClick={onSwitchToPanel}>
              Lineage Panel
            </button>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {active && (
              <button type="button" className="btn btn-danger" onClick={onCancel}>
                <Square size={11} />
                Stop
              </button>
            )}
            {canUpdateContext && (
              <button type="button" className="btn" onClick={onAttachContext}>
                <Paperclip size={12} />
                Attach Context
              </button>
            )}
            {canSendMessage && (
              <button type="button" className="btn btn-primary" onClick={onSendToChat}>
                <MessageSquarePlus size={12} />
                Send to Chat
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
