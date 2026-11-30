import { useCallback, useEffect, useRef, useState } from "react";
import { DelegateHostBridge } from "./hostBridge.js";
import { InlineTaskCard } from "./components/InlineTaskCard.js";
import { PanelWorkspace } from "./components/PanelWorkspace.js";
import {
  isTaskActive,
  type ApprovalDecision,
  type CapabilitiesResponse,
  type ModelOptionValues,
  type RuntimeMode,
  type TaskDiffResult,
  type TaskSummaryView,
  type TimelineEvent,
  type UserInputAnswers,
} from "./types.js";

export function App() {
  const [viewMode, setViewMode] = useState<"inline" | "panel">("panel");
  const [tasks, setTasks] = useState<TaskSummaryView[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedTask, setSelectedTask] = useState<TaskSummaryView | null>(null);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [diffData, setDiffData] = useState<TaskDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const [worktreeBusy, setWorktreeBusy] = useState(false);
  const [canSendMessage, setCanSendMessage] = useState(false);
  const [canUpdateContext, setCanUpdateContext] = useState(false);
  const [uiNotice, setUiNotice] = useState<string | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(null);
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [canReturnToInline, setCanReturnToInline] = useState(false);

  const bridgeRef = useRef<DelegateHostBridge | null>(null);
  const pollBusyRef = useRef(false);
  const selectedTaskIdRef = useRef<string | null>(null);
  const selectedReqSeqRef = useRef(0);
  const diffReqSeqRef = useRef(0);
  const capsRequestedRef = useRef(false);
  const prevTaskTurnRef = useRef<{ taskId: string; turnCount: number } | null>(null);
  const explicitViewModeRef = useRef<"inline" | "panel" | null>(null);
  const sawInlineInputRef = useRef(false);

  useEffect(() => {
    selectedTaskIdRef.current = selectedTaskId;
  }, [selectedTaskId]);

  useEffect(() => {
    if (!selectedTask) return;
    const prev = prevTaskTurnRef.current;
    if (
      prev &&
      (prev.taskId !== selectedTask.taskId || prev.turnCount !== selectedTask.turnCount)
    ) {
      setDiffData(null);
    }
    prevTaskTurnRef.current = { taskId: selectedTask.taskId, turnCount: selectedTask.turnCount };
  }, [selectedTask?.taskId, selectedTask?.turnCount]);

  const applyToolResult = useCallback((sc: Record<string, unknown> | undefined) => {
    if (!sc) return;
    setToolError(null);
    if (sc.viewMode === "inline") {
      explicitViewModeRef.current = "inline";
      setViewMode("inline");
    } else if (sc.viewMode === "panel") {
      explicitViewModeRef.current = "panel";
      setViewMode("panel");
    }
    if (Array.isArray(sc.tasks)) {
      setTasks(sc.tasks as TaskSummaryView[]);
    }
    if (sc.task && typeof sc.task === "object") {
      const t = sc.task as TaskSummaryView;
      selectedTaskIdRef.current = t.taskId;
      setSelectedTask(t);
      setSelectedTaskId(t.taskId);
      setTimeline(t.recentEvents ?? []);
    }
  }, []);

  const refreshSelected = useCallback(
    async (taskId: string, options?: { force?: boolean }) => {
      const bridge = bridgeRef.current;
      const force = Boolean(options?.force);
      if (!bridge || (!force && pollBusyRef.current)) return;
      const reqSeq = ++selectedReqSeqRef.current;
      if (!force) {
        pollBusyRef.current = true;
      }
      try {
        const detail = await bridge.callTool<{
          task: TaskSummaryView;
          timeline: TimelineEvent[];
        }>("app_get_task", { taskId, limit: 150 });
        if (selectedTaskIdRef.current !== taskId || selectedReqSeqRef.current !== reqSeq) return;
        setSelectedTask(detail.task);
        setTimeline(detail.timeline);
        setTasks((prev) => {
          const idx = prev.findIndex((p) => p.taskId === detail.task.taskId);
          if (idx === -1) return [detail.task, ...prev];
          const copy = prev.slice();
          copy[idx] = detail.task;
          return copy;
        });
      } catch {
        // Ignore transient poll error
      } finally {
        if (!force) {
          pollBusyRef.current = false;
        }
      }
    },
    [],
  );

  const loadCapabilities = useCallback(async (refresh = false) => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    capsRequestedRef.current = true;
    setCapabilitiesLoading(true);
    try {
      const caps = await bridge.callTool<CapabilitiesResponse>("app_get_capabilities", {
        ...(refresh ? { refresh: true } : {}),
      });
      setCapabilities(caps);
    } catch (err) {
      capsRequestedRef.current = false;
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setCapabilitiesLoading(false);
    }
  }, []);

  const handleUpdateSettings = useCallback(
    async (patch: {
      defaultProvider?: string;
      runtimeModeCeiling?: RuntimeMode;
      provider?: string;
      model?: string | null;
      options?: ModelOptionValues;
    }) => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      setSavingSettings(true);
      setActionError(null);
      try {
        const res = await bridge.callTool<{
          settings: CapabilitiesResponse["settings"];
          defaults: CapabilitiesResponse["defaults"];
        }>("app_update_settings", patch);
        setCapabilities((prev) =>
          prev
            ? {
                ...prev,
                settings: res.settings,
                defaults: res.defaults,
              }
            : prev,
        );
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setSavingSettings(false);
      }
    },
    [],
  );

  const refreshList = useCallback(async () => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    try {
      const res = await bridge.callTool<{ tasks: TaskSummaryView[] }>("app_list_tasks", {
        limit: 50,
      });
      const list = res.tasks ?? [];
      setTasks(list);
      if (!selectedTaskIdRef.current && list[0]) {
        selectedTaskIdRef.current = list[0].taskId;
        setSelectedTaskId(list[0].taskId);
      }
    } catch {
      // Ignore
    }
  }, []);

  const pollPanel = useCallback(async () => {
    const bridge = bridgeRef.current;
    if (!bridge || pollBusyRef.current) return;
    pollBusyRef.current = true;
    try {
      const listRes = await bridge.callTool<{ tasks: TaskSummaryView[] }>("app_list_tasks", {
        limit: 50,
      });
      const list = listRes.tasks ?? [];
      setTasks(list);
      let targetId = selectedTaskIdRef.current;
      if (!targetId && list[0]) {
        targetId = list[0].taskId;
        selectedTaskIdRef.current = targetId;
        setSelectedTaskId(targetId);
      }
      if (targetId) {
        const reqSeq = ++selectedReqSeqRef.current;
        const detail = await bridge.callTool<{
          task: TaskSummaryView;
          timeline: TimelineEvent[];
        }>("app_get_task", { taskId: targetId, limit: 150 });
        if (selectedTaskIdRef.current === targetId && selectedReqSeqRef.current === reqSeq) {
          setSelectedTask(detail.task);
          setTimeline(detail.timeline);
        }
      }
    } catch {
      // Ignore transient poll error
    } finally {
      pollBusyRef.current = false;
    }
  }, []);

  useEffect(() => {
    const bridge = new DelegateHostBridge({
      onToolInput: (args) => {
        setToolError(null);
        if (args && typeof args.task === "string") {
          sawInlineInputRef.current = true;
          if (!explicitViewModeRef.current) setViewMode("inline");
          setUiNotice(
            typeof args.title === "string" ? `Delegating: ${args.title}` : "Delegating task...",
          );
        } else if (args && typeof args.prompt === "string") {
          sawInlineInputRef.current = true;
          if (!explicitViewModeRef.current) setViewMode("inline");
          setUiNotice("Sending follow-up to Codex...");
        } else if (args && typeof args.taskId === "string") {
          setUiNotice(`Loading task ${args.taskId}...`);
        }
      },
      onToolResult: (sc, isError, errorText) => {
        setUiNotice(null);
        if (isError) {
          setToolError(errorText ?? "Delegated tool failed");
          return;
        }
        applyToolResult(sc);
      },
      onToolCancelled: (reason) => {
        setUiNotice(reason ?? "Cancelled");
      },
    });
    bridgeRef.current = bridge;

    void bridge.connect().then(async ({ capabilities, context }) => {
      setCanSendMessage(Boolean(capabilities?.message));
      setCanUpdateContext(Boolean(capabilities?.updateModelContext));
      const explicitMode = explicitViewModeRef.current;
      if (explicitMode === "inline") {
        setViewMode("inline");
        return;
      }
      if (explicitMode === "panel") {
        setViewMode("panel");
        await Promise.all([refreshList(), loadCapabilities(false)]);
        return;
      }
      const toolName = context?.toolInfo?.tool?.name;
      if (toolName === "open_delegate_panel" || (!toolName && !sawInlineInputRef.current)) {
        setViewMode("panel");
        await Promise.all([refreshList(), loadCapabilities(false)]);
      } else {
        setViewMode("inline");
      }
    });
  }, [applyToolResult, loadCapabilities, refreshList]);

  useEffect(() => {
    if (!selectedTaskId) return;
    void refreshSelected(selectedTaskId, { force: true });
  }, [selectedTaskId, refreshSelected]);

  useEffect(() => {
    const hasAnyActive =
      (selectedTask ? isTaskActive(selectedTask.status) : false) ||
      tasks.some((t) => isTaskActive(t.status));
    if (!hasAnyActive && viewMode !== "panel") return;

    const interval = setInterval(() => {
      if (viewMode === "panel") {
        void pollPanel();
      } else if (selectedTaskIdRef.current && hasAnyActive) {
        void refreshSelected(selectedTaskIdRef.current);
      }
    }, hasAnyActive ? 1_400 : 4_000);
    return () => clearInterval(interval);
  }, [selectedTask, tasks, viewMode, refreshSelected, pollPanel]);

  useEffect(() => {
    if (viewMode === "panel" && !capabilities && !capabilitiesLoading && !capsRequestedRef.current && bridgeRef.current) {
      void loadCapabilities(false);
    }
  }, [viewMode, capabilities, capabilitiesLoading, loadCapabilities]);

  const handleLoadDiff = useCallback(
    async (taskId: string, scope?: "task" | "workspace") => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const reqSeq = ++diffReqSeqRef.current;
      setDiffLoading(true);
      setActionError(null);
      try {
        const res = await bridge.callTool<TaskDiffResult>("app_get_diff", {
          taskId,
          ...(scope ? { scope } : {}),
        });
        if (diffReqSeqRef.current !== reqSeq || selectedTaskIdRef.current !== taskId) {
          return;
        }
        setDiffData(res);
      } catch (err) {
        if (diffReqSeqRef.current === reqSeq && selectedTaskIdRef.current === taskId) {
          setActionError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (diffReqSeqRef.current === reqSeq) {
          setDiffLoading(false);
        }
      }
    },
    [],
  );

  const handleRespondApproval = useCallback(
    async (
      taskId: string,
      approvalId: string,
      decision: ApprovalDecision,
      answers?: UserInputAnswers,
    ) => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      setBusyApprovalId(approvalId);
      setActionError(null);
      try {
        const res = await bridge.callTool<{ task: TaskSummaryView }>("app_respond_approval", {
          taskId,
          approvalId,
          decision,
          ...(answers ? { answers } : {}),
        });
        setSelectedTask(res.task);
        await refreshSelected(taskId, { force: true });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyApprovalId(null);
      }
    },
    [refreshSelected],
  );

  const handleCancel = useCallback(
    async (taskId: string) => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      setActionError(null);
      try {
        const res = await bridge.callTool<{ task: TaskSummaryView }>("app_cancel_task", { taskId });
        setSelectedTask(res.task);
        await refreshSelected(taskId, { force: true });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    },
    [refreshSelected],
  );

  const handleFollowup = useCallback(
    async (
      taskId: string,
      prompt: string,
      overrides?: {
        model?: string;
        reasoningEffort?: string;
        modelOptions?: ModelOptionValues;
        delivery?: "auto" | "turn" | "steer";
      },
    ): Promise<boolean> => {
      const bridge = bridgeRef.current;
      if (!bridge) return false;
      setActionError(null);
      try {
        const res = await bridge.callTool<{ task: TaskSummaryView }>("app_followup_task", {
          taskId,
          prompt,
          ...(overrides?.model ? { model: overrides.model } : {}),
          ...(overrides?.reasoningEffort ? { reasoningEffort: overrides.reasoningEffort } : {}),
          ...(overrides?.modelOptions ? { modelOptions: overrides.modelOptions } : {}),
          ...(overrides?.delivery ? { delivery: overrides.delivery } : {}),
        });
        setSelectedTask(res.task);
        setDiffData(null);
        await refreshSelected(taskId, { force: true });
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [refreshSelected],
  );

  const handleApplyWorktree = useCallback(
    async (taskId: string) => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      setWorktreeBusy(true);
      setActionError(null);
      try {
        const res = await bridge.callTool<{ task: TaskSummaryView }>("app_apply_worktree", {
          taskId,
        });
        setSelectedTask(res.task);
        await handleLoadDiff(taskId);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setWorktreeBusy(false);
      }
    },
    [handleLoadDiff],
  );

  const handleDiscardWorktree = useCallback(
    async (taskId: string) => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      setWorktreeBusy(true);
      setActionError(null);
      try {
        const res = await bridge.callTool<{ task: TaskSummaryView }>("app_discard_worktree", {
          taskId,
        });
        setSelectedTask(res.task);
        await refreshList();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setWorktreeBusy(false);
      }
    },
    [refreshList],
  );

  const formatChatHandoff = (task: TaskSummaryView) => {
    const files = task.changedFiles.map((f) => `- ${f.kind}: ${f.path}`).join("\n");
    const modelTag = task.executedModel || task.model;
    const modelLine = modelTag
      ? `Model: ${modelTag}${task.reasoningEffort ? ` (${task.reasoningEffort})` : ""}`
      : "";
    return [
      `Delegated Codex task "${task.title}" (${task.taskId}) status: ${task.status}.`,
      modelLine,
      task.summary ? `Summary:\n${task.summary}` : "",
      files ? `Changed files:\n${files}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  };

  const renderErrorBanner = (message: string | null, onDismiss: () => void) =>
    message ? (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexShrink: 0,
          padding: "8px 12px",
          margin: "6px 10px 0",
          borderRadius: 6,
          fontSize: 12,
          border: "1px solid var(--color-border-danger, rgba(220,38,38,0.4))",
          background: "var(--color-background-danger, rgba(220,38,38,0.1))",
          color: "var(--color-text-danger, #dc2626)",
        }}
      >
        <span className="pre-wrap">{message}</span>
        <button type="button" className="btn" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    ) : null;

  const errorBanner = renderErrorBanner(actionError, () => setActionError(null));

  if (viewMode === "inline" && selectedTask) {
    return (
      <>
        {errorBanner}
        <InlineTaskCard
          task={selectedTask}
          events={timeline}
          diffData={diffData}
          diffLoading={diffLoading}
          busyApprovalId={busyApprovalId}
          worktreeBusy={worktreeBusy}
          canSendMessage={canSendMessage}
          canUpdateContext={canUpdateContext}
          onRespondApproval={(approvalId, decision, answers) =>
            void handleRespondApproval(selectedTask.taskId, approvalId, decision, answers)
          }
          onCancel={() => void handleCancel(selectedTask.taskId)}
          onOpenFile={(absPath) => void bridgeRef.current?.openFileInSidePane(absPath)}
          onLoadDiff={(scope) => void handleLoadDiff(selectedTask.taskId, scope)}
          onApplyWorktree={() => void handleApplyWorktree(selectedTask.taskId)}
          onDiscardWorktree={() => void handleDiscardWorktree(selectedTask.taskId)}
          onSendToChat={() => void bridgeRef.current?.sendToChat(formatChatHandoff(selectedTask))}
          onAttachContext={() =>
            void bridgeRef.current?.attachContext(formatChatHandoff(selectedTask))
          }
          onSwitchToPanel={() => {
            setCanReturnToInline(true);
            explicitViewModeRef.current = "panel";
            setViewMode("panel");
            void Promise.all([refreshList(), loadCapabilities(false)]);
          }}
        />
      </>
    );
  }

  if (viewMode === "inline" && toolError) {
    return (
      <div
        className="card-shell pre-wrap"
        style={{
          padding: 12,
          fontSize: 12.5,
          borderColor: "var(--color-border-danger, rgba(220,38,38,0.4))",
          color: "var(--color-text-danger, #dc2626)",
        }}
      >
        {toolError}
      </div>
    );
  }

  if (viewMode === "inline") {
    return (
      <div className="card-shell" style={{ padding: 12, fontSize: 12.5 }}>
        {uiNotice ?? "Loading delegated task..."}
      </div>
    );
  }

  return (
    <div className={`panel-viewport${canReturnToInline ? " inline-viewport" : ""}`}>
      {errorBanner}
      {renderErrorBanner(toolError, () => setToolError(null))}
      <PanelWorkspace
      tasks={tasks}
      selectedTask={selectedTask}
      timeline={timeline}
      diffData={diffData}
      diffLoading={diffLoading}
      busyApprovalId={busyApprovalId}
      worktreeBusy={worktreeBusy}
      canSendMessage={canSendMessage}
      canUpdateContext={canUpdateContext}
      capabilities={capabilities}
      capabilitiesLoading={capabilitiesLoading}
      savingSettings={savingSettings}
      inlineEmbedded={canReturnToInline}
      onBackToCard={
        canReturnToInline
          ? () => {
              explicitViewModeRef.current = "inline";
              setViewMode("inline");
            }
          : undefined
      }
      onRefreshCapabilities={() => void loadCapabilities(true)}
      onUpdateSettings={(patch) => void handleUpdateSettings(patch)}
      onSelectTask={(id) => {
        selectedTaskIdRef.current = id;
        setSelectedTaskId(id);
        setDiffData(null);
        const known = tasks.find((t) => t.taskId === id);
        if (known) {
          setSelectedTask(known);
          setTimeline(known.recentEvents ?? []);
        }
      }}
      onRefresh={() => void refreshList()}
      onRespondApproval={(taskId, approvalId, decision, answers) =>
        void handleRespondApproval(taskId, approvalId, decision, answers)
      }
      onCancel={(taskId) => void handleCancel(taskId)}
      onFollowup={handleFollowup}
      onLoadDiff={(taskId, scope) => void handleLoadDiff(taskId, scope)}
      onOpenFile={(absPath) => void bridgeRef.current?.openFileInSidePane(absPath)}
      onApplyWorktree={(taskId) => void handleApplyWorktree(taskId)}
      onDiscardWorktree={(taskId) => void handleDiscardWorktree(taskId)}
      onSendToChat={(task) => void bridgeRef.current?.sendToChat(formatChatHandoff(task))}
      onAttachContext={(task) => void bridgeRef.current?.attachContext(formatChatHandoff(task))}
    />
    </div>
  );
}
