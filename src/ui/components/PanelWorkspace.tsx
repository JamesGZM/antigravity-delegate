import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Bot,
  FileCode2,
  GitBranch,
  Globe,
  Layers,
  MessageSquarePlus,
  Paperclip,
  RefreshCw,
  Send,
  Square,
  Terminal,
} from "lucide-react";
import {
  isTaskActive,
  type ApprovalDecision,
  type CapabilitiesResponse,
  type ModelOptionValues,
  type RuntimeMode,
  type TaskDiffResult,
  type TaskStatus,
  type TaskSummaryView,
  type TimelineEvent,
  type UserInputAnswers,
} from "../types.js";
import { ApprovalBanner } from "./ApprovalBanner.js";
import { DiffViewer } from "./DiffViewer.js";
import { ExecutorConfigBar } from "./ExecutorConfigBar.js";
import { LiveElapsed, StatusDot } from "./StatusBadge.js";

type DetailTab = "timeline" | "diff" | "summary";

export function PanelWorkspace({
  tasks,
  selectedTask,
  timeline,
  diffData,
  diffLoading,
  busyApprovalId,
  worktreeBusy,
  canSendMessage,
  canUpdateContext,
  capabilities,
  capabilitiesLoading,
  savingSettings,
  inlineEmbedded,
  onBackToCard,
  onRefreshCapabilities,
  onUpdateSettings,
  onSelectTask,
  onRefresh,
  onRespondApproval,
  onCancel,
  onFollowup,
  onLoadDiff,
  onOpenFile,
  onApplyWorktree,
  onDiscardWorktree,
  onSendToChat,
  onAttachContext,
}: {
  tasks: TaskSummaryView[];
  selectedTask: TaskSummaryView | null;
  timeline: TimelineEvent[];
  diffData: TaskDiffResult | null;
  diffLoading: boolean;
  busyApprovalId: string | null;
  worktreeBusy: boolean;
  canSendMessage: boolean;
  canUpdateContext: boolean;
  capabilities: CapabilitiesResponse | null;
  capabilitiesLoading: boolean;
  savingSettings: boolean;
  inlineEmbedded?: boolean;
  onBackToCard?: () => void;
  onRefreshCapabilities: () => void;
  onUpdateSettings: (patch: {
    defaultProvider?: string;
    runtimeModeCeiling?: RuntimeMode;
    provider?: string;
    model?: string | null;
    options?: ModelOptionValues;
  }) => void;
  onSelectTask: (taskId: string) => void;
  onRefresh: () => void;
  onRespondApproval: (
    taskId: string,
    approvalId: string,
    decision: ApprovalDecision,
    answers?: UserInputAnswers,
  ) => void;
  onCancel: (taskId: string) => void;
  onFollowup: (
    taskId: string,
    prompt: string,
    overrides?: {
      model?: string;
      reasoningEffort?: string;
      modelOptions?: ModelOptionValues;
      delivery?: "auto" | "turn" | "steer";
    },
  ) => Promise<boolean>;
  onLoadDiff: (taskId: string, scope?: "task" | "workspace") => void;
  onOpenFile: (absPath: string) => void;
  onApplyWorktree: (taskId: string) => void;
  onDiscardWorktree: (taskId: string) => void;
  onSendToChat: (task: TaskSummaryView) => void;
  onAttachContext: (task: TaskSummaryView) => void;
}) {
  const [filter, setFilter] = useState<"all" | "active" | "waiting" | "done">("all");
  const [tab, setTab] = useState<DetailTab>("timeline");
  const [followupText, setFollowupText] = useState("");
  const [sendingFollowup, setSendingFollowup] = useState(false);
  const [overrideModel, setOverrideModel] = useState<string>("");
  const [overrideOptions, setOverrideOptions] = useState<ModelOptionValues>({});
  const lastAutoDiffKeyRef = useRef<string | null>(null);

  const selectedModelOptionsKey = JSON.stringify(selectedTask?.modelOptions ?? null);

  useEffect(() => {
    if (!selectedTask) {
      setOverrideModel("");
      setOverrideOptions({});
      return;
    }
    const baseModel = selectedTask.model ?? selectedTask.executedModel ?? "";
    setOverrideModel(baseModel);
    setOverrideOptions({
      ...(selectedTask.modelOptions ?? {}),
      ...(selectedTask.reasoningEffort
        ? { reasoningEffort: selectedTask.reasoningEffort }
        : {}),
    });
  }, [
    selectedTask?.taskId,
    selectedTask?.turnCount,
    selectedTask?.model,
    selectedTask?.executedModel,
    selectedTask?.reasoningEffort,
    selectedModelOptionsKey,
  ]);

  const filteredTasks = tasks.filter((t) => {
    if (filter === "active") return isTaskActive(t.status);
    if (filter === "waiting") return t.status === "waiting" || t.pendingApprovals.length > 0;
    if (filter === "done") return !isTaskActive(t.status);
    return true;
  });

  const taskProviderCap = selectedTask
    ? capabilities?.providers.find((p) => p.provider === selectedTask.provider) ?? null
    : null;
  const overrideModels = taskProviderCap?.models ?? [];
  const effectiveOverrideModel = overrideModel || overrideModels[0]?.id || "";
  const overrideModelInfo =
    overrideModels.find((m) => m.id === effectiveOverrideModel) ?? overrideModels[0] ?? null;

  useEffect(() => {
    if (tab !== "diff") {
      lastAutoDiffKeyRef.current = null;
      return;
    }
    if (!selectedTask || diffData || diffLoading) return;
    const key = `${selectedTask.taskId}:${selectedTask.turnCount}`;
    if (lastAutoDiffKeyRef.current === key) return;
    lastAutoDiffKeyRef.current = key;
    onLoadDiff(selectedTask.taskId);
  }, [tab, selectedTask?.taskId, selectedTask?.turnCount, diffData, diffLoading, onLoadDiff]);

  const hasPendingApproval = selectedTask
    ? selectedTask.status === "waiting" ||
      selectedTask.pendingApprovals.some((a) => !a.resolvedDecision)
    : false;
  const canSteer = Boolean(
    selectedTask &&
      selectedTask.status === "running" &&
      !hasPendingApproval &&
      !selectedTask.worktreeDiscarded,
  );
  const notResumable = Boolean(
    selectedTask && !isTaskActive(selectedTask.status) && selectedTask.resumable === false,
  );
  const inputBlocked = Boolean(
    !selectedTask ||
      selectedTask.worktreeDiscarded ||
      notResumable ||
      sendingFollowup ||
      (isTaskActive(selectedTask.status) && !canSteer),
  );

  const handleFollowupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTask || !followupText.trim() || inputBlocked) return;
    setSendingFollowup(true);
    try {
      let ok = false;
      if (canSteer) {
        const steerTier =
          typeof overrideOptions.serviceTier === "string"
            ? overrideOptions.serviceTier
            : undefined;
        ok = await onFollowup(selectedTask.taskId, followupText.trim(), {
          delivery: "steer",
          ...(steerTier ? { modelOptions: { serviceTier: steerTier } } : {}),
        });
      } else {
        const effortVal =
          typeof overrideOptions.reasoningEffort === "string"
            ? overrideOptions.reasoningEffort
            : undefined;
        ok = await onFollowup(selectedTask.taskId, followupText.trim(), {
          ...(effectiveOverrideModel ? { model: effectiveOverrideModel } : {}),
          ...(effortVal ? { reasoningEffort: effortVal } : {}),
          ...(Object.keys(overrideOptions).length > 0
            ? { modelOptions: overrideOptions }
            : {}),
          delivery: "turn",
        });
      }
      if (ok) {
        setFollowupText("");
      }
    } finally {
      setSendingFollowup(false);
    }
  };

  return (
    <div className={`panel-root${inlineEmbedded ? " inline-panel" : ""}`}>
      <ExecutorConfigBar
        capabilities={capabilities}
        loading={capabilitiesLoading}
        saving={savingSettings}
        onRefresh={onRefreshCapabilities}
        onUpdateSettings={onUpdateSettings}
      />

      <div className="panel-shell">
        {/* Lineage Sidebar */}
        <aside className="sidebar">
          <div
            style={{
              padding: "10px 12px",
              borderBottom: "1px solid var(--color-border-primary, rgba(128,128,128,0.2))",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
            }}
          >
            <span style={{ fontWeight: 600, fontSize: 13 }}>Delegate Lineage</span>
            <div style={{ display: "flex", gap: 4 }}>
              {onBackToCard && (
                <button
                  type="button"
                  className="btn"
                  style={{ padding: "3px 7px", fontSize: 11 }}
                  onClick={onBackToCard}
                  title="Return to compact inline card"
                >
                  <ArrowLeft size={11} />
                  Card
                </button>
              )}
              <button
                type="button"
                className="btn"
                onClick={() => {
                  lastAutoDiffKeyRef.current = null;
                  onRefresh();
                }}
                title="Refresh"
              >
                <RefreshCw size={12} />
              </button>
            </div>
          </div>

          <div style={{ display: "flex", gap: 4, padding: "6px 8px", flexWrap: "wrap" }}>
            {(["all", "active", "waiting", "done"] as const).map((f) => (
              <button
                key={f}
                type="button"
                className={`btn ${filter === f ? "btn-primary" : ""}`}
                style={{ padding: "3px 8px", fontSize: 11 }}
                onClick={() => setFilter(f)}
              >
                {f}
              </button>
            ))}
          </div>

          <div className="sidebar-list">
            {filteredTasks.length === 0 ? (
              <div style={{ padding: 12, fontSize: 12, color: "var(--color-text-secondary, #71717a)" }}>
                No delegated tasks yet.
              </div>
            ) : (
              filteredTasks.map((t) => (
                <button
                  key={t.taskId}
                  type="button"
                  className={`sidebar-item ${selectedTask?.taskId === t.taskId ? "active" : ""}`}
                  onClick={() => {
                    onSelectTask(t.taskId);
                    if (tab === "diff") onLoadDiff(t.taskId);
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <StatusDot status={t.status as TaskStatus} />
                    <span
                      style={{
                        flex: 1,
                        fontWeight: 500,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {t.title}
                    </span>
                    <LiveElapsed status={t.status} startedAt={t.startedAt} completedAt={t.completedAt} />
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, opacity: 0.75 }}>
                    <span>{t.role}</span>
                    <span>·</span>
                    <span>{t.isolation}</span>
                    {t.changedFilesCount > 0 && (
                      <>
                        <span>·</span>
                        <span>{t.changedFilesCount} files</span>
                      </>
                    )}
                  </div>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* Main Side-Thread Detail */}
        <main style={{ display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
          {!selectedTask ? (
            <div style={{ padding: 24, color: "var(--color-text-secondary, #71717a)" }}>
              Select a delegated task from the lineage sidebar to inspect its timeline, diff, or approvals.
            </div>
          ) : (
            <>
              <header
                style={{
                  padding: "12px 14px",
                  borderBottom: "1px solid var(--color-border-primary, rgba(128,128,128,0.2))",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: 10,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <StatusDot status={selectedTask.status} />
                    <h2 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>{selectedTask.title}</h2>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                    <span className="pill">{selectedTask.provider}</span>
                    <span className="pill">{selectedTask.role}</span>
                    {(selectedTask.executedModel || selectedTask.model) && (
                      <span className="pill mono">
                        {selectedTask.executedModel || selectedTask.model}
                        {selectedTask.reasoningEffort ? ` · ${selectedTask.reasoningEffort}` : ""}
                      </span>
                    )}
                    {selectedTask.modelOptions?.serviceTier &&
                      selectedTask.modelOptions.serviceTier !== "standard" && (
                        <span className="pill">
                          {selectedTask.modelOptions.serviceTier === "priority"
                            ? "Fast"
                            : String(selectedTask.modelOptions.serviceTier)}
                        </span>
                      )}
                    <span
                      className="pill"
                      title={
                        selectedTask.runtimeMode === "full-access"
                          ? "Running without filesystem/network sandbox"
                          : undefined
                      }
                      style={
                        selectedTask.runtimeMode === "full-access"
                          ? {
                              borderColor: "var(--color-border-warning, rgba(217, 119, 6, 0.5))",
                              background: "var(--color-background-warning, rgba(217, 119, 6, 0.12))",
                              color: "var(--color-text-warning, #b45309)",
                            }
                          : undefined
                      }
                    >
                      {selectedTask.runtimeMode}
                    </span>
                    {selectedTask.isolation === "worktree" && (
                      <span className="pill">
                        <GitBranch size={10} />
                        worktree
                      </span>
                    )}
                    <LiveElapsed
                      status={selectedTask.status}
                      startedAt={selectedTask.startedAt}
                      completedAt={selectedTask.completedAt}
                    />
                  </div>
                </div>

                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  {isTaskActive(selectedTask.status) && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => onCancel(selectedTask.taskId)}
                    >
                      <Square size={11} />
                      Stop
                    </button>
                  )}
                  {canUpdateContext && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => onAttachContext(selectedTask)}
                    >
                      <Paperclip size={12} />
                      Attach
                    </button>
                  )}
                  {canSendMessage && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => onSendToChat(selectedTask)}
                    >
                      <MessageSquarePlus size={12} />
                      Send to Chat
                    </button>
                  )}
                </div>
              </header>

              <ApprovalBanner
                approvals={selectedTask.pendingApprovals}
                busyId={busyApprovalId}
                onDecision={(approvalId, decision, answers) =>
                  onRespondApproval(selectedTask.taskId, approvalId, decision, answers)
                }
              />

              {selectedTask.worktreeParentDirtyWarning && (
                <div
                  style={{
                    margin: "8px 14px 0",
                    padding: "6px 10px",
                    borderRadius: 6,
                    fontSize: 11.5,
                    border: "1px solid var(--color-border-warning, rgba(217, 119, 6, 0.4))",
                    background: "var(--color-background-warning, rgba(217, 119, 6, 0.08))",
                    color: "var(--color-text-warning, #b45309)",
                  }}
                >
                  {selectedTask.worktreeParentDirtyWarning}
                </div>
              )}

              <div className="tab-bar">
                {(["timeline", "diff", "summary"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    className={`tab-btn ${tab === t ? "active" : ""}`}
                    onClick={() => {
                      setTab(t);
                      if (t === "diff") onLoadDiff(selectedTask.taskId);
                    }}
                  >
                    {t === "timeline"
                      ? `Timeline (${timeline.length})`
                      : t === "diff"
                        ? `Diff (${selectedTask.changedFilesCount})`
                        : "Summary"}
                  </button>
                ))}
              </div>

              <div style={{ flex: 1, overflowY: "auto", padding: 14 }}>
                {tab === "timeline" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {timeline.map((ev) => (
                      <div
                        key={ev.id}
                        className="timeline-item"
                        style={
                          ev.kind === "error"
                            ? { borderLeft: "3px solid var(--color-border-danger, #dc2626)" }
                            : ev.kind === "warning"
                              ? { borderLeft: "3px solid var(--color-border-warning, #d97706)" }
                              : undefined
                        }
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 500, fontSize: 12 }}>
                          {ev.kind === "command" && <Terminal size={12} />}
                          {ev.kind === "file_change" && <FileCode2 size={12} />}
                          {ev.kind === "subagent" && <Bot size={12} />}
                          {ev.kind === "web_search" && <Globe size={12} />}
                          {ev.kind === "compaction" && <Layers size={12} />}
                          <span style={{ flex: 1 }}>{ev.title}</span>
                          <span style={{ fontSize: 11, opacity: 0.65 }}>{ev.kind}</span>
                        </div>
                        {ev.detail && (
                          <pre
                            className="mono pre-wrap"
                            style={{
                              margin: "6px 0 0",
                              fontSize: 11.5,
                              color: "var(--color-text-secondary, #71717a)",
                            }}
                          >
                            {ev.detail}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {tab === "diff" && (
                  <DiffViewer
                    task={selectedTask}
                    diffData={diffData}
                    loading={diffLoading}
                    worktreeBusy={worktreeBusy}
                    onOpenFile={onOpenFile}
                    onApplyWorktree={() => onApplyWorktree(selectedTask.taskId)}
                    onDiscardWorktree={() => onDiscardWorktree(selectedTask.taskId)}
                    onToggleScope={(scope) => onLoadDiff(selectedTask.taskId, scope)}
                  />
                )}

                {tab === "summary" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {selectedTask.error && (
                      <div
                        style={{
                          padding: 10,
                          borderRadius: 6,
                          background: "var(--color-background-danger, rgba(220,38,38,0.1))",
                          color: "var(--color-text-danger, #dc2626)",
                        }}
                      >
                        {selectedTask.error}
                      </div>
                    )}
                    <div className="pre-wrap" style={{ fontSize: 13 }}>
                      {selectedTask.summary || "No final summary yet."}
                    </div>
                    {selectedTask.fullSummaryPath && (
                      <div>
                        <button
                          type="button"
                          className="btn"
                          style={{ fontSize: 11.5 }}
                          onClick={() => onOpenFile(selectedTask.fullSummaryPath!)}
                        >
                          Open full summary
                        </button>
                      </div>
                    )}
                    {selectedTask.tokenUsage && (
                      <div style={{ fontSize: 11.5, color: "var(--color-text-secondary, #71717a)" }}>
                        {selectedTask.tokenUsage.contextUsedTokens !== undefined &&
                        selectedTask.tokenUsage.contextWindowTokens
                          ? `Context: ${selectedTask.tokenUsage.contextUsedTokens.toLocaleString()} / ${selectedTask.tokenUsage.contextWindowTokens.toLocaleString()} (${Math.min(100, Math.round((selectedTask.tokenUsage.contextUsedTokens / selectedTask.tokenUsage.contextWindowTokens) * 100))}%) · `
                          : ""}
                        Total tokens: {selectedTask.tokenUsage.totalTokens.toLocaleString()} (in{" "}
                        {selectedTask.tokenUsage.inputTokens.toLocaleString()} / out{" "}
                        {selectedTask.tokenUsage.outputTokens.toLocaleString()})
                      </div>
                    )}
                  </div>
                )}
              </div>

              <form onSubmit={handleFollowupSubmit} className="followup-bar">
                {!isTaskActive(selectedTask.status) &&
                  !selectedTask.worktreeDiscarded &&
                  overrideModels.length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                      <select
                        className="select-sm mono"
                        value={effectiveOverrideModel}
                        disabled={sendingFollowup}
                        onChange={(e) => {
                          const nextModelId = e.target.value;
                          const nextModel = overrideModels.find((m) => m.id === nextModelId);
                          const nextOpts: ModelOptionValues = {};
                          for (const d of nextModel?.options ?? []) {
                            const prev = overrideOptions[d.id];
                            if (
                              d.type === "select" &&
                              typeof prev === "string" &&
                              d.options?.some((c) => c.id === prev)
                            ) {
                              nextOpts[d.id] = prev;
                            } else if (d.defaultValue !== undefined && d.defaultValue !== null) {
                              nextOpts[d.id] = d.defaultValue;
                            } else if (d.options?.[0]) {
                              nextOpts[d.id] = d.options[0].id;
                            }
                          }
                          setOverrideModel(nextModelId);
                          setOverrideOptions(nextOpts);
                        }}
                        title="Override model for next follow-up turn"
                      >
                        {overrideModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName || m.id}
                          </option>
                        ))}
                      </select>

                      {(overrideModelInfo?.options ?? []).map((descriptor) => {
                        if (descriptor.type !== "select" || !descriptor.options?.length) {
                          return null;
                        }
                        const val =
                          typeof overrideOptions[descriptor.id] === "string"
                            ? String(overrideOptions[descriptor.id])
                            : String(descriptor.defaultValue ?? descriptor.options[0]!.id);
                        return (
                          <select
                            key={descriptor.id}
                            className="select-sm"
                            value={val}
                            disabled={sendingFollowup}
                            title={`Override ${descriptor.label} for next follow-up turn`}
                            onChange={(e) =>
                              setOverrideOptions((prev) => ({
                                ...prev,
                                [descriptor.id]: e.target.value,
                              }))
                            }
                          >
                            {descriptor.options.map((choice) => (
                              <option key={choice.id} value={choice.id} title={choice.description}>
                                {choice.label}
                              </option>
                            ))}
                          </select>
                        );
                      })}
                    </div>
                  )}

                {canSteer &&
                  overrideModelInfo?.options?.some((d) => d.id === "serviceTier") &&
                  (() => {
                    const tierDesc = overrideModelInfo.options.find((d) => d.id === "serviceTier");
                    if (!tierDesc || tierDesc.type !== "select" || !tierDesc.options?.length) {
                      return null;
                    }
                    const tierVal =
                      typeof overrideOptions.serviceTier === "string"
                        ? String(overrideOptions.serviceTier)
                        : String(tierDesc.defaultValue ?? tierDesc.options[0]!.id);
                    return (
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <span style={{ fontSize: 11, color: "var(--color-text-secondary, #71717a)" }}>
                          Steer speed:
                        </span>
                        <select
                          className="select-sm"
                          value={tierVal}
                          disabled={sendingFollowup}
                          title="Apply Fast/Standard speed together with live Steer"
                          onChange={(e) =>
                            setOverrideOptions((prev) => ({
                              ...prev,
                              serviceTier: e.target.value,
                            }))
                          }
                        >
                          {tierDesc.options.map((choice) => (
                            <option key={choice.id} value={choice.id}>
                              {choice.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  })()}

                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    type="text"
                    value={followupText}
                    onChange={(e) => setFollowupText(e.target.value)}
                    placeholder={
                      selectedTask.worktreeDiscarded
                        ? "Worktree discarded — start a new delegated task."
                        : notResumable
                          ? "Task did not establish a resumable thread — start a new delegated task."
                          : hasPendingApproval
                            ? "Resolve pending approval above before continuing..."
                            : canSteer
                              ? "Steer active Codex turn mid-flight..."
                              : isTaskActive(selectedTask.status)
                                ? "Task is starting..."
                                : "Send a follow-up turn to this delegated Codex thread..."
                    }
                    disabled={inputBlocked}
                    style={{
                      flex: 1,
                      padding: "7px 10px",
                      borderRadius: 6,
                      border: "1px solid var(--color-border-primary, rgba(128,128,128,0.28))",
                      background: "var(--color-background-primary, transparent)",
                      color: "inherit",
                      fontSize: 12.5,
                    }}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={!followupText.trim() || inputBlocked}
                  >
                    <Send size={12} />
                    {canSteer ? "Steer" : "Follow up"}
                  </button>
                </div>
              </form>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
