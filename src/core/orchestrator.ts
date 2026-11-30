import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AdapterTaskEvent, ProviderAdapter } from "./adapter.js";
import type { LocalEventBus } from "./eventBus.js";
import {
  defaultModesForRole,
  deriveTaskTitle,
  formatTaskPrompt,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
  truncateCodePoints,
} from "./runtimeModes.js";
import {
  resolveEffectiveDefaults,
  SettingsStore,
  validateAndNormalizeModelOptions,
} from "./settings.js";
import { mergeFileLists, type TaskStore } from "./store.js";
import {
  isActiveStatus,
  isTerminalStatus,
  type ApprovalDecision,
  type DelegateSettings,
  type DelegateTaskInput,
  type FollowupDeliveryMode,
  type InteractionMode,
  type ModelOptionValues,
  type ProviderCapability,
  type ReasoningEffort,
  type ResolvedProviderDefault,
  type RuntimeMode,
  type TaskDiffOptions,
  type TaskDiffResult,
  type TaskReadModelItem,
  type TaskReadModelOptions,
  type TaskReadView,
  type TaskRecord,
  type TaskRole,
  type TaskStatus,
  type TaskSummaryView,
  type TimelineEventKind,
  type UserInputAnswers,
} from "./types.js";
import {
  applyWorktreeChanges,
  computeGitDiff,
  countWorkspaceChangedFiles,
  createDetachedWorktree,
  discardWorktree,
  formatHeadTailPreview,
  getGitTopLevel,
  isGitRepo,
  listWorkspaceChangedPaths,
  truncateUtf8Bytes,
} from "./worktree.js";

const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 45_000;

export function quoteWatchArg(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") {
    return JSON.stringify(value);
  }
  // Windows argv quoting without escaping normal path backslashes or \\.\pipe\ prefixes.
  const escaped = value
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

export const RUNNING_TASK_NEXT =
  "Completion wakes the watcher. Do not poll task_status in a loop. Run the provided watchCommand in the background (or continue independent work) and let completion/approval wake you.";

export interface OrchestratorOptions {
  store: TaskStore;
  settingsStore?: SettingsStore;
  eventBus?: LocalEventBus;
  waitScriptPath?: string;
  ceilingRuntimeMode?: RuntimeMode;
  ceilingInteractionMode?: InteractionMode;
}

export class Orchestrator {
  private readonly adapters = new Map<string, ProviderAdapter>();
  readonly store: TaskStore;
  readonly settingsStore: SettingsStore;
  private readonly eventBus?: LocalEventBus;
  private readonly waitScriptPath?: string;
  private readonly fixedCeilingRuntimeMode?: RuntimeMode;
  private readonly ceilingInteractionMode: InteractionMode;
  private readonly inFlightFollowups = new Set<string>();
  private readonly pendingFinalizations = new Set<Promise<void>>();

  constructor(options: OrchestratorOptions) {
    this.store = options.store;
    this.settingsStore = options.settingsStore ?? new SettingsStore(options.store.dataDir);
    this.eventBus = options.eventBus;
    this.waitScriptPath = options.waitScriptPath;
    this.fixedCeilingRuntimeMode = options.ceilingRuntimeMode;
    this.ceilingInteractionMode = options.ceilingInteractionMode ?? "default";

    this.store.reconcileStaleTasks();
    this.store.onChange((task) => {
      this.eventBus?.publishTaskUpdate(task);
    });
  }

  async waitForPendingFinalizations(timeoutMs = 1_500): Promise<void> {
    if (this.pendingFinalizations.size === 0) return;
    const pending = Promise.allSettled(Array.from(this.pendingFinalizations));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private getEffectiveRuntimeCeiling(): RuntimeMode {
    return this.fixedCeilingRuntimeMode ?? this.settingsStore.get().runtimeModeCeiling;
  }

  registerAdapter(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  getAdapter(providerId: string): ProviderAdapter {
    const adapter = this.adapters.get(providerId);
    if (!adapter) {
      throw new Error(
        `unknown_provider: Provider "${providerId}" is not registered. Available: ${Array.from(this.adapters.keys()).join(", ") || "none"}`,
      );
    }
    return adapter;
  }

  getSettings(): DelegateSettings {
    return this.settingsStore.get();
  }

  private buildResolvedDefaults(capabilities: ProviderCapability[]): {
    defaultProvider: string;
    providers: Record<string, ResolvedProviderDefault>;
  } {
    const settings = this.settingsStore.get();
    const providers: Record<string, ResolvedProviderDefault> = {};
    for (const cap of capabilities) {
      providers[cap.provider] = resolveEffectiveDefaults(settings, cap);
    }
    const defaultProvider = this.adapters.has(settings.defaultProvider)
      ? settings.defaultProvider
      : capabilities[0]?.provider ?? settings.defaultProvider;
    return { defaultProvider, providers };
  }

  async updateSettings(patch: {
    defaultProvider?: string;
    runtimeModeCeiling?: RuntimeMode;
    provider?: string;
    model?: string | null;
    options?: ModelOptionValues;
  }): Promise<{
    settings: DelegateSettings;
    defaults: { defaultProvider: string; providers: Record<string, ResolvedProviderDefault> };
  }> {
    if (patch.defaultProvider !== undefined && this.adapters.size > 0) {
      this.getAdapter(patch.defaultProvider);
    }
    const targetProvider =
      patch.provider ??
      (patch.model !== undefined || patch.options !== undefined
        ? patch.defaultProvider ?? this.settingsStore.get().defaultProvider
        : undefined);

    let validatedOptions = patch.options;
    if (targetProvider && this.adapters.has(targetProvider)) {
      const adapter = this.getAdapter(targetProvider);
      let cap: ProviderCapability | undefined;
      try {
        cap = await adapter.probeCapabilities();
      } catch {
        // Non-fatal: allow saving settings even if CLI probe is offline
      }
      if (cap && cap.available && cap.models.length > 0 && patch.options !== undefined) {
        const chosenModel =
          patch.model ??
          this.settingsStore.getProviderDefaults(targetProvider)?.model ??
          cap.models[0]?.id ??
          null;
        const modelInfo = cap.models.find((m) => m.id === chosenModel);
        if (modelInfo) {
          validatedOptions = validateAndNormalizeModelOptions(modelInfo, patch.options);
        }
      }
    } else if (targetProvider && this.adapters.size > 0) {
      this.getAdapter(targetProvider);
    }

    const settings = this.settingsStore.update({
      ...patch,
      ...(validatedOptions !== undefined ? { options: validatedOptions } : {}),
    });

    const fullCaps = await Promise.all(
      Array.from(this.adapters.values()).map((adapter) => adapter.probeCapabilities()),
    );
    return {
      settings,
      defaults: this.buildResolvedDefaults(fullCaps),
    };
  }

  async getCapabilities(options?: {
    provider?: string;
    search?: string;
    refresh?: boolean;
  }): Promise<{
    providers: ProviderCapability[];
    settings: DelegateSettings;
    defaults: { defaultProvider: string; providers: Record<string, ResolvedProviderDefault> };
  }> {
    const targetAdapters = options?.provider
      ? [this.getAdapter(options.provider)]
      : Array.from(this.adapters.values());

    const fullCapabilities = await Promise.all(
      targetAdapters.map((adapter) => adapter.probeCapabilities({ refresh: options?.refresh })),
    );

    const providers = options?.search?.trim()
      ? fullCapabilities.map((cap) => {
          const q = options.search!.toLowerCase();
          return {
            ...cap,
            models: cap.models.filter(
              (m) =>
                m.id.toLowerCase().includes(q) ||
                m.displayName.toLowerCase().includes(q) ||
                m.description.toLowerCase().includes(q),
            ),
          };
        })
      : fullCapabilities;

    return {
      providers,
      settings: this.settingsStore.get(),
      defaults: this.buildResolvedDefaults(fullCapabilities),
    };
  }

  private buildWatchCommand(taskId: string, minTurn?: number): string | undefined {
    if (!this.waitScriptPath) return undefined;
    const nodeBin =
      process.platform === "win32" && !/\s/.test(process.execPath) ? process.execPath : "node";
    const sockFlag = this.eventBus?.socketPath
      ? ` --socket ${quoteWatchArg(this.eventBus.socketPath)}`
      : "";
    const turnFlag = minTurn && minTurn > 0 ? ` --min-turn ${minTurn}` : "";
    return `${nodeBin} ${quoteWatchArg(this.waitScriptPath)} --data-dir ${quoteWatchArg(this.store.dataDir)} --task-id ${quoteWatchArg(taskId)}${turnFlag}${sockFlag}`;
  }

  private summarize(task: TaskRecord, recentLimit = 8): TaskSummaryView {
    const isRunning = isActiveStatus(task.status);
    return this.store.toSummaryView(task, {
      recentLimit,
      next: isRunning ? RUNNING_TASK_NEXT : undefined,
      watchCommand: isRunning ? this.buildWatchCommand(task.taskId, task.turnCount) : undefined,
    });
  }

  async delegateTask(input: DelegateTaskInput): Promise<TaskSummaryView> {
    if (input.clientRequestId) {
      const existing = this.store.findByClientRequestId(input.clientRequestId);
      if (existing) {
        return this.summarize(existing);
      }
    }

    const cwd = path.resolve(input.cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`invalid_cwd: Working directory "${cwd}" does not exist.`);
    }

    const settings = this.settingsStore.get();
    const fallbackProvider = this.adapters.has(settings.defaultProvider)
      ? settings.defaultProvider
      : Array.from(this.adapters.keys())[0] ?? "codex";
    const providerId = input.provider ?? fallbackProvider;
    const adapter = this.getAdapter(providerId);
    const role: TaskRole = input.role ?? "general";
    const roleDefaults = defaultModesForRole(role);

    const runtimeMode = resolveRuntimeMode(
      this.getEffectiveRuntimeCeiling(),
      input.runtimeMode ?? roleDefaults.runtimeMode,
      ["approval-required", "auto-accept-edits", "auto", "full-access"],
    );
    const interactionMode = resolveInteractionMode(
      this.ceilingInteractionMode,
      input.interactionMode ?? roleDefaults.interactionMode,
    );

    const taskId = `task_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const isolation = input.isolation ?? "shared";
    let executionCwd = cwd;
    let worktreeInfo: TaskRecord["worktree"];

    const now = new Date().toISOString();
    const record: TaskRecord = {
      taskId,
      clientRequestId: input.clientRequestId,
      parentTaskId: input.parentTaskId,
      provider: providerId,
      providerThreadId: null,
      providerTurnId: null,
      title: deriveTaskTitle(input.task, input.title),
      role,
      prompt: formatTaskPrompt(input.task, role),
      cwd,
      executionCwd,
      isolation,
      model: input.model ?? null,
      executedModel: null,
      reasoningEffort: input.reasoningEffort ?? null,
      modelOptions: input.modelOptions,
      runtimeMode,
      interactionMode,
      status: "starting",
      workState: "working",
      summary: null,
      error: null,
      createdAt: now,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      turnCount: 1,
      touchedFiles: [],
      changedFiles: [],
      pendingApprovals: [],
      timeline: [
        {
          id: `status-start-${Date.now()}`,
          seq: 1,
          timestamp: now,
          kind: "status",
          title: `Delegated to ${providerId} (${role}, ${isolation})`,
          detail: truncateCodePoints(input.task, 500),
          status: "in_progress",
        },
      ],
    };

    // Persist immediately so concurrent cancellation or UI lookup finds the task while probing capabilities.
    this.store.create(record);

    let resolvedModel = input.model ?? null;
    let resolvedEffort = input.reasoningEffort ?? null;
    let resolvedOptions: ModelOptionValues | undefined = input.modelOptions;

    try {
      const selection = await this.resolveModelSelection(providerId, adapter, {
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        modelOptions: input.modelOptions,
      });
      resolvedModel = selection.model;
      resolvedEffort = selection.reasoningEffort;
      resolvedOptions = selection.modelOptions;

      if (this.store.get(taskId)?.status === "cancelled") {
        return this.summarize(this.store.get(taskId)!);
      }

      if (isolation === "worktree") {
        const worktreePath = path.join(this.store.dataDir, "worktrees", taskId);
        const { baseCommit, executionSubpath, parentDirtyFilesCount } =
          await createDetachedWorktree(cwd, worktreePath);
        executionCwd = executionSubpath ? path.join(worktreePath, executionSubpath) : worktreePath;
        worktreeInfo = {
          enabled: true,
          parentCwd: cwd,
          worktreePath,
          baseCommit,
          ...(parentDirtyFilesCount > 0 ? { parentDirtyFilesCount } : {}),
        };
      }

      let repoRoot: string | undefined;
      if (worktreeInfo?.enabled) {
        repoRoot = worktreeInfo.worktreePath;
      } else {
        try {
          repoRoot = (await getGitTopLevel(cwd)) ?? undefined;
        } catch {
          repoRoot = undefined;
        }
      }

      let baselineDirtyFiles: string[] | undefined;
      if (isolation === "shared" && interactionMode !== "plan") {
        try {
          baselineDirtyFiles = await listWorkspaceChangedPaths(cwd);
        } catch {
          baselineDirtyFiles = [];
        }
      }

      this.store.update(taskId, (t) => {
        t.model = resolvedModel;
        t.reasoningEffort = resolvedEffort;
        t.modelOptions = resolvedOptions;
        t.executionCwd = executionCwd;
        if (repoRoot) {
          t.repoRoot = repoRoot;
        }
        if (worktreeInfo) {
          t.worktree = worktreeInfo;
        }
        if (baselineDirtyFiles !== undefined) {
          t.baselineDirtyFiles = baselineDirtyFiles;
        }
      });

      if (worktreeInfo?.parentDirtyFilesCount && worktreeInfo.parentDirtyFilesCount > 0) {
        this.store.upsertTimelineEvent(taskId, {
          id: `worktree-dirty-${Date.now()}`,
          timestamp: new Date().toISOString(),
          kind: "warning",
          title: "Parent workspace has uncommitted edits",
          detail: `Parent repository has ${worktreeInfo.parentDirtyFilesCount} uncommitted file(s) not included in this HEAD-based worktree.`,
          status: "completed",
        });
      }
    } catch (setupError) {
      if (worktreeInfo?.enabled) {
        try {
          await discardWorktree(worktreeInfo.parentCwd, worktreeInfo.worktreePath);
        } catch {
          // Best-effort cleanup
        }
      }
      this.store.remove(taskId);
      throw setupError;
    }

    if (this.store.get(taskId)?.status === "cancelled") {
      if (worktreeInfo?.enabled) {
        try {
          await discardWorktree(worktreeInfo.parentCwd, worktreeInfo.worktreePath);
          this.store.update(taskId, (t) => {
            if (t.worktree) {
              t.worktree.discardedAt = new Date().toISOString();
            }
          });
        } catch {
          // Best-effort cleanup
        }
      }
      return this.summarize(this.store.get(taskId)!);
    }

    try {
      const { providerThreadId, providerTurnId } = await adapter.startTurn(
        {
          taskId,
          title: record.title,
          cwd: executionCwd,
          prompt: record.prompt,
          model: resolvedModel,
          reasoningEffort: resolvedEffort,
          modelOptions: resolvedOptions,
          runtimeMode,
          interactionMode,
        },
        (event) => this.handleAdapterEvent(taskId, event, 1),
      );

      this.store.update(taskId, (t) => {
        t.providerThreadId = providerThreadId || null;
        if (providerTurnId) {
          t.providerTurnId = providerTurnId;
        }
        if (t.status === "starting") {
          t.status = "running";
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let discarded = false;
      if (worktreeInfo?.enabled) {
        try {
          await discardWorktree(worktreeInfo.parentCwd, worktreeInfo.worktreePath);
          discarded = true;
        } catch {
          // Best-effort cleanup
        }
      }
      if (this.store.get(taskId)?.status === "cancelled") {
        if (discarded) {
          this.store.update(taskId, (t) => {
            if (t.worktree) {
              t.worktree.discardedAt = new Date().toISOString();
            }
          });
        }
      } else {
        const settledAt = new Date().toISOString();
        this.store.update(taskId, (t) => {
          t.status = "failed";
          t.error = message;
          t.completedAt = settledAt;
          this.settleInProgressEvents(t, "failed");
          this.settlePendingApprovals(t, settledAt);
          if (discarded && t.worktree) {
            t.worktree.discardedAt = settledAt;
          }
        });
        this.store.upsertTimelineEvent(taskId, {
          id: `error-start-${Date.now()}`,
          timestamp: settledAt,
          kind: "error",
          title: "Failed to start delegated turn",
          detail: message,
          status: "failed",
        });
      }
    }

    if (input.mode === "wait") {
      const timeoutMs = Math.min(
        Math.max(1_000, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        MAX_WAIT_TIMEOUT_MS,
      );
      await this.waitUntilSettledOrApproval(taskId, timeoutMs);
    }

    const latest = this.store.get(taskId) ?? record;
    return this.summarize(latest);
  }

  private async waitUntilSettledOrApproval(taskId: string, timeoutMs: number): Promise<void> {
    const checkDone = (task: TaskRecord | undefined): boolean => {
      if (!task) return true;
      if (isTerminalStatus(task.status)) return true;
      return task.pendingApprovals.some((a) => !a.resolvedDecision);
    };

    if (checkDone(this.store.get(taskId))) return;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe();
        resolve();
      }, timeoutMs);

      const unsubscribe = this.store.onChange((updated) => {
        if (updated.taskId !== taskId) return;
        if (checkDone(updated)) {
          clearTimeout(timer);
          unsubscribe();
          resolve();
        }
      });
    });
  }

  private async resolveModelSelection(
    providerId: string,
    adapter: ProviderAdapter,
    requested: {
      model?: string | null;
      reasoningEffort?: ReasoningEffort | null;
      modelOptions?: ModelOptionValues;
    },
    inherited?: {
      model?: string | null;
      reasoningEffort?: ReasoningEffort | null;
      options?: ModelOptionValues;
    },
  ): Promise<{
    model: string | null;
    reasoningEffort: ReasoningEffort | null;
    modelOptions: ModelOptionValues | undefined;
  }> {
    let cap: ProviderCapability | undefined;
    try {
      cap = await adapter.probeCapabilities();
    } catch {
      // Offline / mock without capability probe
    }

    const settings = this.settingsStore.get();
    const effective =
      cap && cap.available && cap.models.length > 0
        ? resolveEffectiveDefaults(settings, cap)
        : undefined;

    const requestedModel =
      typeof requested.model === "string" && requested.model.trim().length > 0
        ? requested.model.trim()
        : null;

    if (
      requestedModel &&
      cap &&
      cap.available &&
      cap.models.length > 0 &&
      !cap.models.some((m) => m.id === requestedModel)
    ) {
      throw new Error(
        `invalid_model: Provider "${providerId}" does not advertise model "${requestedModel}". Available: ${cap.models.map((m) => m.id).join(", ")}.`,
      );
    }

    const inheritedModel =
      typeof inherited?.model === "string" && inherited.model.trim().length > 0
        ? inherited.model.trim()
        : null;
    const inheritedModelValid =
      inheritedModel !== null &&
      (!cap ||
        !cap.available ||
        cap.models.length === 0 ||
        cap.models.some((m) => m.id === inheritedModel));

    const model =
      requestedModel ??
      (inheritedModelValid ? inheritedModel : null) ??
      effective?.model ??
      settings.providers[providerId]?.model ??
      null;

    const modelChangedFromInherited = Boolean(inheritedModel && model && model !== inheritedModel);
    const effectiveRequestedEffort =
      requested.reasoningEffort ??
      (modelChangedFromInherited ? undefined : inherited?.reasoningEffort);

    const modelInfo = cap?.models.find((m) => m.id === model);
    let defaultOptions: ModelOptionValues = {};
    if (inherited?.options && !modelChangedFromInherited) {
      defaultOptions = { ...inherited.options };
    } else if (effective && effective.model === model) {
      defaultOptions = { ...effective.options };
    } else if (modelInfo && cap) {
      defaultOptions = resolveEffectiveDefaults(
        { version: 1, defaultProvider: providerId, runtimeModeCeiling: "auto", providers: {} },
        { ...cap, models: [modelInfo] },
      ).options;
    } else if (settings.providers[providerId]?.options) {
      defaultOptions = { ...settings.providers[providerId]!.options };
    }

    const requestedMap: ModelOptionValues = {
      ...(requested.modelOptions ?? {}),
      ...(effectiveRequestedEffort !== undefined && effectiveRequestedEffort !== null
        ? { reasoningEffort: effectiveRequestedEffort }
        : {}),
    };

    const validatedOverrides = validateAndNormalizeModelOptions(modelInfo, requestedMap);
    const mergedOptions: ModelOptionValues = {
      ...defaultOptions,
      ...validatedOverrides,
    };

    // Reconcile stale inherited option keys when switching models
    const finalOptions =
      modelInfo && modelInfo.options.length > 0
        ? Object.fromEntries(
            Object.entries(mergedOptions).filter(([key]) =>
              modelInfo.options.some((d) => d.id === key),
            ),
          )
        : mergedOptions;

    const reasoningEffort =
      effectiveRequestedEffort ??
      (typeof finalOptions.reasoningEffort === "string"
        ? finalOptions.reasoningEffort
        : null);

    return {
      model,
      reasoningEffort,
      modelOptions: Object.keys(finalOptions).length > 0 ? finalOptions : undefined,
    };
  }

  private handleAdapterEvent(
    taskId: string,
    event: AdapterTaskEvent,
    expectedTurnCount?: number,
  ): void {
    if (expectedTurnCount !== undefined) {
      const current = this.store.get(taskId);
      if (!current || current.turnCount !== expectedTurnCount) {
        return;
      }
    }
    switch (event.type) {
      case "thread.ready": {
        this.store.update(taskId, (t) => {
          t.providerThreadId = event.providerThreadId;
          if (event.executedModel !== undefined) {
            t.executedModel = event.executedModel;
          }
          if (event.reasoningEffort !== undefined && !t.reasoningEffort) {
            t.reasoningEffort = event.reasoningEffort;
          }
          if (event.modelOptions !== undefined && !t.modelOptions) {
            t.modelOptions = event.modelOptions;
          }
        });
        break;
      }
      case "turn.started": {
        this.store.update(taskId, (t) => {
          t.providerTurnId = event.providerTurnId;
          if (!isTerminalStatus(t.status)) {
            t.status = t.pendingApprovals.some((a) => !a.resolvedDecision) ? "waiting" : "running";
          }
        });
        break;
      }
      case "timeline.upsert": {
        this.store.upsertTimelineEvent(taskId, event.event, { isDelta: event.isDelta });
        break;
      }
      case "files.changed": {
        this.store.addTouchedFiles(
          taskId,
          event.files.map((f) => f.path),
        );
        const current = this.store.get(taskId);
        const normalizedFiles = current
          ? event.files.map((f) => {
              if (!path.isAbsolute(f.path)) return f;
              const baseRoot = current.repoRoot ?? current.executionCwd;
              let rel = path.relative(baseRoot, f.path).replace(/\\/g, "/");
              if (!rel || rel.startsWith("..")) {
                const realRoot = fs.existsSync(baseRoot) ? fs.realpathSync(baseRoot) : baseRoot;
                const realPath = fs.existsSync(f.path) ? fs.realpathSync(f.path) : f.path;
                rel = path.relative(realRoot, realPath).replace(/\\/g, "/");
              }
              return rel && !rel.startsWith("..") ? { ...f, path: rel } : f;
            })
          : event.files;
        this.store.mergeChangedFiles(taskId, normalizedFiles);
        break;
      }
      case "approval.requested": {
        this.store.update(taskId, (t) => {
          if (!t.pendingApprovals.some((a) => a.approvalId === event.approval.approvalId)) {
            t.pendingApprovals.push(event.approval);
          }
          if (!isTerminalStatus(t.status)) {
            t.status = "waiting";
          }
        });
        this.store.upsertTimelineEvent(taskId, {
          id: `approval-${event.approval.approvalId}`,
          timestamp: event.approval.createdAt,
          kind: "approval",
          title: event.approval.title,
          detail: event.approval.command ?? event.approval.reason ?? event.approval.grantRoot,
          cwd: event.approval.cwd,
          status: "in_progress",
          approvalId: event.approval.approvalId,
        });
        break;
      }
      case "approval.resolved": {
        this.store.update(taskId, (t) => {
          const item = t.pendingApprovals.find((a) => a.approvalId === event.approvalId);
          if (item) {
            item.resolvedDecision = event.decision;
            item.resolvedAt = new Date().toISOString();
          }
          if (!isTerminalStatus(t.status)) {
            const stillWaiting = t.pendingApprovals.some((a) => !a.resolvedDecision);
            t.status = stillWaiting ? "waiting" : "running";
          }
        });
        const accepted =
          event.decision === "accept" || event.decision === "acceptForSession";
        this.store.upsertTimelineEvent(taskId, {
          id: `approval-${event.approvalId}`,
          timestamp: new Date().toISOString(),
          kind: "approval",
          title: `Approval ${accepted ? "granted" : "declined"} (${event.decision})`,
          status: accepted ? "completed" : "declined",
          approvalId: event.approvalId,
        });
        break;
      }
      case "token_usage.updated": {
        this.store.update(taskId, (t) => {
          t.tokenUsage = event.usage;
        });
        break;
      }
      case "turn.finished": {
        const p = this.finalizeTurn(taskId, event, expectedTurnCount).finally(() => {
          this.pendingFinalizations.delete(p);
        });
        this.pendingFinalizations.add(p);
        break;
      }
    }
  }

  private normalizePathsToRepoRelative(
    paths: string[],
    executionCwd: string,
    repoRoot?: string,
  ): Set<string> {
    const normalized = new Set<string>();
    const root = repoRoot ?? executionCwd;
    const resolvedRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
    for (const raw of paths) {
      const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      if (!cleaned) continue;
      normalized.add(cleaned);
      if (path.isAbsolute(raw)) {
        const rel = path.relative(root, raw).replace(/\\/g, "/");
        if (rel && !rel.startsWith("..")) normalized.add(rel);
        const resolvedRaw = fs.existsSync(raw) ? fs.realpathSync(raw) : raw;
        const realRel = path.relative(resolvedRoot, resolvedRaw).replace(/\\/g, "/");
        if (realRel && !realRel.startsWith("..")) normalized.add(realRel);
      } else {
        const absFromCwd = path.resolve(executionCwd, raw);
        const rel = path.relative(root, absFromCwd).replace(/\\/g, "/");
        if (rel && !rel.startsWith("..")) normalized.add(rel);
      }
    }
    return normalized;
  }

  private matchTouchedPaths(
    diffFiles: import("./types.js").ChangedFile[],
    touchedFiles: string[],
    executionCwd: string,
    repoRoot?: string,
  ): import("./types.js").ChangedFile[] {
    if (touchedFiles.length === 0) return diffFiles;
    const normalizedTouched = this.normalizePathsToRepoRelative(
      touchedFiles,
      executionCwd,
      repoRoot,
    );
    return diffFiles.filter((f) => normalizedTouched.has(f.path.replace(/\\/g, "/")));
  }

  private settleInProgressEvents(
    task: TaskRecord,
    settledStatus: "completed" | "failed" | "declined",
  ): void {
    const orphanToolStatus: "failed" | "declined" =
      settledStatus === "failed" ? "failed" : "declined";
    for (const ev of task.timeline) {
      if (ev.status !== "in_progress") continue;
      ev.status = ev.kind === "status" ? settledStatus : orphanToolStatus;
    }
  }

  private settlePendingApprovals(task: TaskRecord, now: string): void {
    for (const approval of task.pendingApprovals) {
      if (!approval.resolvedDecision) {
        approval.resolvedDecision = "cancel";
        approval.resolvedAt = now;
      }
    }
  }

  private async finalizeTurn(
    taskId: string,
    event: Extract<AdapterTaskEvent, { type: "turn.finished" }>,
    expectedTurnCountArg?: number,
  ): Promise<void> {
    const task = this.store.get(taskId);
    if (!task) return;
    const expectedTurnCount = expectedTurnCountArg ?? task.turnCount;
    const expectedTurnId = task.providerTurnId;

    let diffFiles: import("./types.js").ChangedFile[] = [];
    if (task.worktree?.enabled || task.interactionMode !== "plan") {
      try {
        const diff = await computeGitDiff(taskId, task.executionCwd, {
          baseRef: task.worktree?.enabled ? task.worktree.baseCommit : undefined,
        });
        if (diff.isGitRepo) {
          const touched = task.touchedFiles ?? [];
          if (task.isolation === "shared") {
            if (touched.length > 0) {
              diffFiles = this.matchTouchedPaths(
                diff.files,
                touched,
                task.executionCwd,
                diff.repoRoot,
              );
            } else if (task.baselineDirtyFiles !== undefined) {
              const baseline = new Set(task.baselineDirtyFiles.map((p) => p.replace(/\\/g, "/")));
              diffFiles = diff.files.filter((f) => !baseline.has(f.path.replace(/\\/g, "/")));
            } else {
              diffFiles = diff.files;
            }
          } else {
            diffFiles = diff.files;
          }
        }
      } catch {
        // Non-fatal: non-git directories or deleted workspaces still finalize cleanly
      }
    }

    this.store.update(taskId, (t) => {
      if (
        t.turnCount !== expectedTurnCount ||
        (expectedTurnId && t.providerTurnId && t.providerTurnId !== expectedTurnId)
      ) {
        return;
      }
      if (diffFiles.length > 0) {
        mergeFileLists(t.changedFiles, diffFiles);
      }
      // Preserve explicit cancellation even if a terminal turn/completed notification raced in.
      const finalStatus = t.status === "cancelled" ? "cancelled" : event.status;
      const settledAt = new Date().toISOString();
      t.status = finalStatus;
      t.completedAt = settledAt;
      const settledStatus =
        finalStatus === "completed" ? "completed" : finalStatus === "cancelled" ? "declined" : "failed";
      this.settleInProgressEvents(t, settledStatus);
      this.settlePendingApprovals(t, settledAt);
      if (event.summary) {
        t.summary = event.summary;
      }
      if (event.error) {
        t.error = event.error;
      }
    });
  }

  getTaskStatus(taskId: string): TaskSummaryView {
    const task = this.store.get(taskId);
    if (!task) {
      throw new Error(`task_not_found: No delegated task found for "${taskId}".`);
    }
    return this.summarize(task);
  }

  readTask(
    taskId: string,
    options?: {
      offset?: number;
      limit?: number;
      maxDetailBytesPerEvent?: number;
      maxTotalTimelineBytes?: number;
    },
  ): {
    task: TaskSummaryView;
    timeline: import("./types.js").TimelineEvent[];
    totalEvents: number;
    hasMore: boolean;
  } {
    const task = this.store.get(taskId);
    if (!task) {
      throw new Error(`task_not_found: No delegated task found for "${taskId}".`);
    }
    const limit = Math.min(Math.max(1, options?.limit ?? 60), 200);
    const offset = Math.max(0, options?.offset ?? Math.max(0, task.timeline.length - limit));
    const slice = task.timeline.slice(offset, offset + limit);
    const maxDetailBytes = Math.max(1_024, options?.maxDetailBytesPerEvent ?? 16_384);
    const maxTotalBytes = Math.max(8_192, options?.maxTotalTimelineBytes ?? 320_000);

    const budgetedReversed: import("./types.js").TimelineEvent[] = [];
    let totalBytes = 0;
    for (let i = slice.length - 1; i >= 0; i--) {
      const ev = slice[i]!;
      let normalizedEv = ev;
      if (ev.detail && Buffer.byteLength(ev.detail, "utf8") > maxDetailBytes) {
        const preview = formatHeadTailPreview(
          ev.detail,
          maxDetailBytes,
          "\n\n...[truncated for UI; open full summary or use task_read]...\n\n",
        );
        normalizedEv = { ...ev, detail: preview.text };
      }
      const eventBytes = Buffer.byteLength(JSON.stringify(normalizedEv), "utf8");
      if (budgetedReversed.length > 0 && totalBytes + eventBytes > maxTotalBytes) {
        break;
      }
      totalBytes += eventBytes;
      budgetedReversed.push(normalizedEv);
    }
    const timeline = budgetedReversed.reverse();
    return {
      task: this.summarize(task, 0),
      timeline,
      totalEvents: task.timeline.length,
      hasMore:
        offset > 0 || offset + slice.length < task.timeline.length || timeline.length < slice.length,
    };
  }

  readTaskForModel(
    taskId: string,
    options?: TaskReadModelOptions,
  ): {
    taskId: string;
    view: TaskReadView;
    status: TaskStatus;
    turnCount: number;
    fullSummaryPath?: string;
    items: TaskReadModelItem[];
    offset: number;
    earlierOffset: number | null;
    returnedCount: number;
    totalEvents: number;
    hasMore: boolean;
  } {
    const task = this.store.get(taskId);
    if (!task) {
      throw new Error(`task_not_found: No delegated task found for "${taskId}".`);
    }
    const view: TaskReadView = options?.view ?? "messages";
    const maxBytes = Math.min(Math.max(2_048, options?.maxBytes ?? 20_000), 60_000);
    const maxChars = Math.min(
      Math.max(100, options?.maxCharsPerItem ?? (options?.itemId ? 4_000 : 500)),
      8_000,
    );

    const formatEvent = (
      ev: import("./types.js").TimelineEvent,
      textOffset: number,
      charBudget: number,
      byteLimit?: number,
    ): TaskReadModelItem => {
      const rawText = ev.detail ?? ev.command ?? "";
      let start = Math.min(Math.max(0, textOffset), rawText.length);
      if (start > 0 && start < rawText.length) {
        const code = rawText.charCodeAt(start);
        if (code >= 0xdc00 && code <= 0xdfff) {
          start += 1;
        }
      }
      let slice = truncateCodePoints(rawText.slice(start), charBudget);
      if (byteLimit !== undefined && Buffer.byteLength(slice, "utf8") > byteLimit) {
        slice = truncateUtf8Bytes(slice, byteLimit).text;
      }
      const nextPos = start + slice.length;
      const textTruncated = nextPos < rawText.length;
      return {
        id: ev.id,
        seq: ev.seq,
        timestamp: ev.timestamp,
        kind: ev.kind,
        title: truncateCodePoints(ev.title, 200),
        ...(ev.status ? { status: ev.status } : {}),
        text: slice,
        textTruncated,
        nextTextOffset: textTruncated ? nextPos : null,
        ...(ev.command ? { command: truncateCodePoints(ev.command, 200) } : {}),
        ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
        ...(ev.files && ev.files.length > 0 ? { filesCount: ev.files.length } : {}),
      };
    };

    if (options?.itemId) {
      const idx = task.timeline.findIndex((ev) => ev.id === options.itemId);
      if (idx < 0) {
        throw new Error(`item_not_found: Timeline item "${options.itemId}" not found on "${taskId}".`);
      }
      const ev = task.timeline[idx]!;
      const textOffset = Math.max(0, options.textOffset ?? 0);
      const envelopeBytes = Buffer.byteLength(
        JSON.stringify({ taskId, view, status: task.status, turnCount: task.turnCount, items: [] }),
        "utf8",
      );
      const itemByteBudget = Math.max(512, maxBytes - envelopeBytes - 256);
      const item = formatEvent(ev, textOffset, maxChars, itemByteBudget);
      return {
        taskId: task.taskId,
        view,
        status: task.status,
        turnCount: task.turnCount,
        ...(task.fullSummaryPath ? { fullSummaryPath: task.fullSummaryPath } : {}),
        items: [item],
        offset: idx,
        earlierOffset: idx > 0 ? Math.max(0, idx - 1) : null,
        returnedCount: 1,
        totalEvents: task.timeline.length,
        hasMore: idx + 1 < task.timeline.length,
      };
    }

    const messageKinds = new Set<TimelineEventKind>([
      "message",
      "status",
      "error",
      "warning",
      "plan",
      "approval",
    ]);
    const filtered =
      view === "messages"
        ? task.timeline.filter((ev) => messageKinds.has(ev.kind))
        : task.timeline;

    const newestFirst = options?.offset === undefined;
    const limit = Math.min(Math.max(1, options?.limit ?? 15), 100);
    const offset = Math.max(0, options?.offset ?? Math.max(0, filtered.length - limit));
    const slice = filtered.slice(offset, offset + limit);

    const envelopeBytes = Buffer.byteLength(
      JSON.stringify({
        taskId: task.taskId,
        view,
        status: task.status,
        turnCount: task.turnCount,
        ...(task.fullSummaryPath ? { fullSummaryPath: task.fullSummaryPath } : {}),
        items: [],
        offset,
        earlierOffset: null,
        returnedCount: 0,
        totalEvents: filtered.length,
        hasMore: false,
      }),
      "utf8",
    );
    const budget = Math.max(Math.floor(maxBytes / 2), maxBytes - envelopeBytes);

    const items: TaskReadModelItem[] = [];
    let usedBytes = 0;
    if (newestFirst) {
      for (let i = slice.length - 1; i >= 0; i--) {
        const ev = slice[i]!;
        const formatted = formatEvent(ev, 0, maxChars);
        const itemBytes = Buffer.byteLength(JSON.stringify(formatted), "utf8") + (items.length ? 1 : 0);
        if (usedBytes + itemBytes <= budget) {
          items.push(formatted);
          usedBytes += itemBytes;
          continue;
        }
        if (items.length === 0) {
          items.push(formatEvent(ev, 0, maxChars, Math.max(256, budget - 256)));
        }
        break;
      }
      items.reverse();
    } else {
      for (const ev of slice) {
        const formatted = formatEvent(ev, 0, maxChars);
        const itemBytes = Buffer.byteLength(JSON.stringify(formatted), "utf8") + (items.length ? 1 : 0);
        if (usedBytes + itemBytes <= budget) {
          items.push(formatted);
          usedBytes += itemBytes;
          continue;
        }
        if (items.length === 0) {
          items.push(formatEvent(ev, 0, maxChars, Math.max(256, budget - 256)));
        }
        break;
      }
    }

    const actualOffset = newestFirst ? offset + (slice.length - items.length) : offset;
    return {
      taskId: task.taskId,
      view,
      status: task.status,
      turnCount: task.turnCount,
      ...(task.fullSummaryPath ? { fullSummaryPath: task.fullSummaryPath } : {}),
      items,
      offset: actualOffset,
      earlierOffset: actualOffset > 0 ? Math.max(0, actualOffset - limit) : null,
      returnedCount: items.length,
      totalEvents: filtered.length,
      hasMore: actualOffset + items.length < filtered.length,
    };
  }

  async followupTask(
    taskId: string,
    prompt: string,
    overrides?: {
      model?: string;
      reasoningEffort?: ReasoningEffort;
      modelOptions?: ModelOptionValues;
      delivery?: FollowupDeliveryMode;
      mode?: "async" | "wait";
      timeoutMs?: number;
    },
  ): Promise<TaskSummaryView> {
    const task = this.store.get(taskId);
    if (!task) {
      throw new Error(`task_not_found: No delegated task found for "${taskId}".`);
    }

    if (this.inFlightFollowups.has(taskId)) {
      throw new Error(
        `task_followup_in_progress: A follow-up or steer request is already in progress for task "${taskId}".`,
      );
    }
    this.inFlightFollowups.add(taskId);

    try {
      const adapter = this.getAdapter(task.provider);
      const delivery: FollowupDeliveryMode = overrides?.delivery ?? "auto";

      if (isActiveStatus(task.status)) {
        const hasPendingApproval =
          task.status === "waiting" || task.pendingApprovals.some((a) => !a.resolvedDecision);
        if (delivery === "steer" || (delivery === "auto" && adapter.steerTurn && !hasPendingApproval)) {
          if (hasPendingApproval) {
            throw new Error(
              `task_waiting_approval: Task "${taskId}" is waiting for user approval and cannot be steered until resolved.`,
            );
          }
          if (!adapter.steerTurn) {
            throw new Error(
              `steer_unsupported: Provider "${task.provider}" does not support steering an active turn.`,
            );
          }
          await adapter.steerTurn({
            taskId,
            providerThreadId: task.providerThreadId,
            providerTurnId: task.providerTurnId,
            prompt,
            modelOptions: overrides?.modelOptions,
          });
          if (typeof overrides?.modelOptions?.serviceTier === "string") {
            const nextTier = overrides.modelOptions.serviceTier;
            this.store.update(taskId, (t) => {
              t.modelOptions = {
                ...(t.modelOptions ?? {}),
                serviceTier: nextTier,
              };
            });
          }
          this.store.upsertTimelineEvent(taskId, {
            id: `steer-${Date.now()}`,
            timestamp: new Date().toISOString(),
            kind: "status",
            title: "Steered active turn",
            detail: truncateCodePoints(prompt, 500),
            status: "completed",
          });
          if (overrides?.mode === "wait") {
            const timeoutMs = Math.min(
              Math.max(1_000, overrides.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
              MAX_WAIT_TIMEOUT_MS,
            );
            await this.waitUntilSettledOrApproval(taskId, timeoutMs);
          }
          return this.summarize(this.store.get(taskId)!, 3);
        }
        throw new Error(
          `task_active: Task "${taskId}" is currently ${task.status}; wait, steer (delivery:'steer'), or cancel first.`,
        );
      }

    if (delivery === "steer") {
      throw new Error(
        `task_not_active: Task "${taskId}" is ${task.status}; use delivery:'turn' or 'auto' to start a new follow-up turn.`,
      );
    }
    if (!task.providerThreadId) {
      throw new Error(`thread_missing: Task "${taskId}" does not have a resumable provider thread.`);
    }
    if (task.worktree?.discardedAt) {
      throw new Error(`worktree_discarded: Worktree for "${taskId}" has already been discarded.`);
    }

    const selection = await this.resolveModelSelection(
      task.provider,
      adapter,
      {
        model: overrides?.model,
        reasoningEffort: overrides?.reasoningEffort,
        modelOptions: overrides?.modelOptions,
      },
      {
        model: task.model,
        reasoningEffort: task.reasoningEffort,
        options: task.modelOptions,
      },
    );

    const nextModel = selection.model;
    const nextEffort = selection.reasoningEffort;
    const nextOptions = selection.modelOptions;

    const ceiling = this.getEffectiveRuntimeCeiling();
    const steppedDownMode = runtimeModeRank(task.runtimeMode) > runtimeModeRank(ceiling);
    const effectiveRuntimeMode = steppedDownMode ? ceiling : task.runtimeMode;

    let refreshedBaseline: string[] | undefined;
    if (task.isolation === "shared" && task.interactionMode !== "plan") {
      try {
        const [repoRoot, workspacePaths] = await Promise.all([
          getGitTopLevel(task.executionCwd),
          listWorkspaceChangedPaths(task.executionCwd),
        ]);
        const taskOwned = this.normalizePathsToRepoRelative(
          [...task.changedFiles.map((f) => f.path), ...(task.touchedFiles ?? [])],
          task.executionCwd,
          repoRoot ?? undefined,
        );
        refreshedBaseline = workspacePaths.filter((p) => !taskOwned.has(p.replace(/\\/g, "/")));
      } catch {
        // Keep existing baseline if git check fails
      }
    }

    this.store.update(taskId, (t) => {
      t.ownerPid = process.pid;
      t.providerTurnId = null;
      t.status = "starting";
      t.completedAt = null;
      t.summary = null;
      t.error = null;
      t.runtimeMode = effectiveRuntimeMode;
      t.model = nextModel;
      t.reasoningEffort = nextEffort;
      t.modelOptions = nextOptions;
      t.turnCount += 1;
      if (refreshedBaseline !== undefined) {
        t.baselineDirtyFiles = refreshedBaseline;
      }
    });

    if (steppedDownMode) {
      this.store.upsertTimelineEvent(taskId, {
        id: `ceiling-stepdown-${Date.now()}`,
        timestamp: new Date().toISOString(),
        kind: "warning",
        title: `Runtime mode stepped down to ${effectiveRuntimeMode}`,
        detail: `Access Ceiling was lowered to "${ceiling}" since the previous turn; continuing with "${effectiveRuntimeMode}".`,
        status: "completed",
      });
    }

    const nextTurnCount = this.store.get(taskId)!.turnCount;

    this.store.upsertTimelineEvent(taskId, {
      id: `followup-${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: "status",
      title: `Follow-up turn #${nextTurnCount}`,
      detail: truncateCodePoints(prompt, 500),
      status: "in_progress",
    });

    try {
      const { providerThreadId, providerTurnId } = await adapter.startTurn(
        {
          taskId,
          title: task.title,
          cwd: task.executionCwd,
          prompt,
          model: nextModel,
          reasoningEffort: nextEffort,
          modelOptions: nextOptions,
          runtimeMode: effectiveRuntimeMode,
          interactionMode: task.interactionMode,
          providerThreadId: task.providerThreadId,
        },
        (event) => this.handleAdapterEvent(taskId, event, nextTurnCount),
      );
      this.store.update(taskId, (t) => {
        t.providerThreadId = providerThreadId;
        if (providerTurnId) t.providerTurnId = providerTurnId;
        if (t.status === "starting") t.status = "running";
      });
    } catch (error) {
      if (this.store.get(taskId)?.status !== "cancelled") {
        const message = error instanceof Error ? error.message : String(error);
        const settledAt = new Date().toISOString();
        this.store.update(taskId, (t) => {
          t.status = "failed";
          t.error = message;
          t.completedAt = settledAt;
          this.settleInProgressEvents(t, "failed");
          this.settlePendingApprovals(t, settledAt);
        });
        this.store.upsertTimelineEvent(taskId, {
          id: `error-followup-${Date.now()}`,
          timestamp: settledAt,
          kind: "error",
          title: "Failed to start follow-up turn",
          detail: message,
          status: "failed",
        });
      }
    }

      if (overrides?.mode === "wait") {
        const timeoutMs = Math.min(
          Math.max(1_000, overrides.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
          MAX_WAIT_TIMEOUT_MS,
        );
        await this.waitUntilSettledOrApproval(taskId, timeoutMs);
      }

      return this.summarize(this.store.get(taskId)!, 3);
    } finally {
      this.inFlightFollowups.delete(taskId);
    }
  }

  async cancelTask(taskId: string): Promise<TaskSummaryView> {
    const task = this.store.get(taskId);
    if (!task) {
      throw new Error(`task_not_found: No delegated task found for "${taskId}".`);
    }
    if (isTerminalStatus(task.status)) {
      return this.summarize(task);
    }

    const adapter = this.getAdapter(task.provider);
    await adapter.interruptTurn({
      taskId,
      providerThreadId: task.providerThreadId,
      providerTurnId: task.providerTurnId,
    });

    const cancelledAt = new Date().toISOString();
    this.store.update(taskId, (t) => {
      t.status = "cancelled";
      t.completedAt = cancelledAt;
      this.settleInProgressEvents(t, "declined");
      this.settlePendingApprovals(t, cancelledAt);
    });
    this.store.upsertTimelineEvent(taskId, {
      id: `cancel-${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: "status",
      title: "Task cancelled",
      status: "declined",
    });

    return this.summarize(this.store.get(taskId)!);
  }

  async respondApproval(
    taskId: string,
    approvalId: string,
    decision: ApprovalDecision,
    answers?: UserInputAnswers,
  ): Promise<TaskSummaryView> {
    const task = this.store.get(taskId);
    if (!task) {
      throw new Error(`task_not_found: No delegated task found for "${taskId}".`);
    }
    const pending = task.pendingApprovals.find((a) => a.approvalId === approvalId);
    if (!pending) {
      throw new Error(`approval_not_found: No approval "${approvalId}" on task "${taskId}".`);
    }
    if (pending.resolvedDecision) {
      return this.summarize(task);
    }

    const adapter = this.getAdapter(task.provider);
    const delivered = await adapter.respondApproval({ taskId, approvalId, decision, answers });
    if (!delivered) {
      throw new Error(
        `approval_expired: Approval "${approvalId}" is no longer active in provider runtime.`,
      );
    }

    this.handleAdapterEvent(taskId, {
      type: "approval.resolved",
      approvalId,
      decision,
    });

    return this.summarize(this.store.get(taskId)!);
  }

  listTasks(filter?: { status?: TaskStatus; limit?: number }): TaskSummaryView[] {
    return this.store.list(filter).map((task) => this.summarize(task, 4));
  }

  private resolveTouchedPathsForDiff(touchedFiles: string[], executionCwd: string): string[] {
    const out: string[] = [];
    for (const raw of touchedFiles) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (path.isAbsolute(trimmed)) {
        out.push(trimmed);
        continue;
      }
      const underCwd = path.resolve(executionCwd, trimmed);
      if (fs.existsSync(underCwd)) {
        out.push(underCwd);
      } else {
        out.push(trimmed);
      }
    }
    return out;
  }

  async getTaskDiff(taskId: string, options?: TaskDiffOptions): Promise<TaskDiffResult> {
    const task = this.store.get(taskId);
    if (!task) {
      throw new Error(`task_not_found: No delegated task found for "${taskId}".`);
    }

    if (task.worktree?.enabled) {
      const result = await computeGitDiff(taskId, task.executionCwd, {
        baseRef: task.worktree.baseCommit,
        paths: options?.paths,
        maxBytes: options?.maxBytes,
      });
      if (!options?.paths?.length && result.files.length > 0) {
        this.store.mergeChangedFiles(taskId, result.files);
      }
      return {
        ...result,
        scope: "task",
      };
    }

    const touched = task.touchedFiles ?? [];
    const requestedScope = options?.scope ?? "task";

    if (options?.paths?.length) {
      const result = await computeGitDiff(taskId, task.executionCwd, {
        paths: options.paths,
        maxBytes: options.maxBytes,
      });
      return {
        ...result,
        scope: "task",
      };
    }

    if (requestedScope === "task" && touched.length > 0) {
      const resolvedTouched = this.resolveTouchedPathsForDiff(touched, task.executionCwd);
      const [scoped, workspaceChangedFilesCount] = await Promise.all([
        computeGitDiff(taskId, task.executionCwd, {
          paths: resolvedTouched,
          maxBytes: options?.maxBytes,
        }),
        countWorkspaceChangedFiles(task.executionCwd),
      ]);
      if (scoped.files.length > 0) {
        this.store.mergeChangedFiles(taskId, scoped.files);
      }
      return {
        ...scoped,
        scope: "task",
        workspaceChangedFilesCount,
      };
    }

    if (requestedScope === "task" && touched.length === 0 && task.interactionMode === "plan") {
      const isRepo = await isGitRepo(task.executionCwd);
      const [repoRoot, workspaceChangedFilesCount] = isRepo
        ? await Promise.all([
            getGitTopLevel(task.executionCwd),
            countWorkspaceChangedFiles(task.executionCwd),
          ])
        : [null, 0];
      return {
        taskId,
        cwd: task.executionCwd,
        ...(repoRoot ? { repoRoot } : {}),
        isGitRepo: isRepo,
        baseRef: "HEAD",
        files: [],
        diff: "",
        truncated: false,
        scope: "task",
        workspaceChangedFilesCount,
      };
    }

    if (
      requestedScope === "task" &&
      touched.length === 0 &&
      task.interactionMode !== "plan" &&
      task.baselineDirtyFiles !== undefined
    ) {
      const isRepo = await isGitRepo(task.executionCwd);
      if (!isRepo) {
        return {
          taskId,
          cwd: task.executionCwd,
          isGitRepo: false,
          baseRef: "HEAD",
          files: [],
          diff: "",
          truncated: false,
          scope: "task",
          workspaceChangedFilesCount: 0,
        };
      }
      const [repoRoot, workspacePaths] = await Promise.all([
        getGitTopLevel(task.executionCwd),
        listWorkspaceChangedPaths(task.executionCwd),
      ]);
      const baseline = new Set(task.baselineDirtyFiles.map((p) => p.replace(/\\/g, "/")));
      const newPaths = workspacePaths.filter((p) => !baseline.has(p.replace(/\\/g, "/")));
      if (newPaths.length === 0) {
        return {
          taskId,
          cwd: task.executionCwd,
          ...(repoRoot ? { repoRoot } : {}),
          isGitRepo: true,
          baseRef: "HEAD",
          files: [],
          diff: "",
          truncated: false,
          scope: "task",
          workspaceChangedFilesCount: workspacePaths.length,
        };
      }
      const resolvedNewPaths = this.resolveTouchedPathsForDiff(
        newPaths,
        repoRoot ?? task.executionCwd,
      );
      const scoped = await computeGitDiff(taskId, task.executionCwd, {
        paths: resolvedNewPaths,
        maxBytes: options?.maxBytes,
      });
      if (scoped.files.length > 0) {
        this.store.mergeChangedFiles(taskId, scoped.files);
      }
      return {
        ...scoped,
        scope: "task",
        workspaceChangedFilesCount: workspacePaths.length,
      };
    }

    const fullResult = await computeGitDiff(taskId, task.executionCwd, {
      maxBytes: options?.maxBytes,
    });
    if (
      requestedScope === "task" &&
      task.interactionMode !== "plan" &&
      touched.length === 0 &&
      task.baselineDirtyFiles === undefined &&
      fullResult.files.length > 0
    ) {
      this.store.mergeChangedFiles(taskId, fullResult.files);
    }
    return {
      ...fullResult,
      scope: "workspace",
      workspaceChangedFilesCount: fullResult.files.length,
    };
  }

  async applyWorktree(taskId: string): Promise<{ task: TaskSummaryView; appliedFiles: number }> {
    const task = this.store.get(taskId);
    if (!task) {
      throw new Error(`task_not_found: No delegated task found for "${taskId}".`);
    }
    if (!task.worktree?.enabled) {
      throw new Error(`not_worktree_task: Task "${taskId}" ran in shared mode, not worktree.`);
    }
    if (task.worktree.discardedAt) {
      throw new Error(`worktree_discarded: Worktree for "${taskId}" was discarded.`);
    }
    if (isActiveStatus(task.status)) {
      throw new Error(
        `task_active: Task "${taskId}" is currently ${task.status}; wait for it to finish or cancel before applying worktree changes.`,
      );
    }
    const { appliedFiles } = await applyWorktreeChanges(
      task.worktree.parentCwd,
      task.worktree.worktreePath,
      task.worktree.baseCommit,
    );
    this.store.update(taskId, (t) => {
      if (t.worktree) {
        t.worktree.appliedAt = new Date().toISOString();
      }
    });
    this.store.upsertTimelineEvent(taskId, {
      id: `worktree-apply-${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: "status",
      title: `Applied ${appliedFiles} changed file(s) from worktree to workspace`,
      status: "completed",
    });
    return { task: this.summarize(this.store.get(taskId)!), appliedFiles };
  }

  async discardWorktree(taskId: string): Promise<TaskSummaryView> {
    const task = this.store.get(taskId);
    if (!task) {
      throw new Error(`task_not_found: No delegated task found for "${taskId}".`);
    }
    if (!task.worktree?.enabled) {
      throw new Error(`not_worktree_task: Task "${taskId}" ran in shared mode, not worktree.`);
    }
    if (isActiveStatus(task.status)) {
      await this.cancelTask(taskId);
    }
    if (task.providerThreadId) {
      const adapter = this.adapters.get(task.provider);
      await adapter?.unloadThread?.(task.providerThreadId);
    }
    await discardWorktree(task.worktree.parentCwd, task.worktree.worktreePath);
    this.store.update(taskId, (t) => {
      if (t.worktree) {
        t.worktree.discardedAt = new Date().toISOString();
      }
    });
    this.store.upsertTimelineEvent(taskId, {
      id: `worktree-discard-${Date.now()}`,
      timestamp: new Date().toISOString(),
      kind: "status",
      title: "Discarded isolated worktree",
      status: "completed",
    });
    return this.summarize(this.store.get(taskId)!);
  }
}
