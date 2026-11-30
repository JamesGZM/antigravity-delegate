import crypto from "node:crypto";
import type {
  AdapterStartTurnInput,
  AdapterTaskEvent,
  ProviderAdapter,
} from "../../core/adapter.js";
import { sanitizeLoneSurrogates, truncateCodePoints } from "../../core/runtimeModes.js";
import type {
  ApprovalDecision,
  ChangedFile,
  ModelOptionValues,
  PendingApproval,
  ProviderCapability,
  ProviderModelInfo,
  ProviderOptionChoice,
  ProviderOptionDescriptor,
  ReasoningEffort,
  RuntimeMode,
  UserInputAnswers,
  UserInputQuestion,
} from "../../core/types.js";
import {
  CodexJsonRpcClient,
  CodexRpcError,
  NO_SERVER_RESPONSE,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
} from "./jsonRpcClient.js";
import { checkCodexCli, mapCodexRuntimePolicy } from "./runtimeMapping.js";

const DEFAULT_IDLE_UNSUBSCRIBE_MS = 5 * 60 * 1000;

export interface CodexAdapterOptions {
  binary?: string;
  args?: string[];
  cwd?: string;
  skipDoctor?: boolean;
  idleUnsubscribeMs?: number;
}

interface ActiveRun {
  taskId: string;
  threadId: string;
  turnId: string | null;
  runtimeMode: RuntimeMode;
  onEvent: (event: AdapterTaskEvent) => void;
  agentMessagesByItemId: Map<string, string>;
  agentMessagePhases: Map<string, string>;
  latestAgentItemId: string | null;
  latestFinalAnswerItemId: string | null;
  latestTerminalError: string | null;
  retryEventId: string | null;
  emittedDiffPaths: Set<string>;
  fileChangesByItemId: Map<string, ChangedFile[]>;
  interrupted: boolean;
  pendingInterrupt: boolean;
}

interface PendingApprovalEntry {
  approvalId: string;
  requestId: string | number;
  taskId: string;
  threadId: string;
  runtimeMode: RuntimeMode;
  method: string;
  params: Record<string, unknown>;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

export class CodexAdapter implements ProviderAdapter {
  readonly id = "codex";
  readonly displayName = "OpenAI Codex";

  private readonly binary: string;
  private readonly args?: string[];
  private readonly defaultCwd: string;
  private readonly skipDoctor: boolean;
  private readonly idleUnsubscribeMs: number;

  private client: CodexJsonRpcClient | null = null;
  private connectPromise: Promise<CodexJsonRpcClient> | null = null;
  private cachedCapability: ProviderCapability | null = null;
  private cachedReasoningSummary: string | null = null;
  private probePromise: Promise<ProviderCapability> | null = null;
  private readonly runsByThreadId = new Map<string, ActiveRun>();
  private readonly runsByTaskId = new Map<string, ActiveRun>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly sessionAllowances = new Map<
    string,
    { runtimeMode: RuntimeMode; kinds: Set<"command" | "file_change"> }
  >();
  private readonly threadServiceTierModified = new Set<string>();
  private readonly appliedThreadNames = new Map<string, string>();
  private readonly idleUnsubscribeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly threadClosings = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  private readonly cancelledTaskIds = new Set<string>();

  constructor(options: CodexAdapterOptions = {}) {
    this.binary = options.binary ?? "codex";
    this.args = options.args;
    this.defaultCwd = options.cwd ?? process.cwd();
    this.skipDoctor = options.skipDoctor ?? false;
    this.idleUnsubscribeMs = options.idleUnsubscribeMs ?? DEFAULT_IDLE_UNSUBSCRIBE_MS;
  }

  private async ensureClient(): Promise<CodexJsonRpcClient> {
    if (this.client?.isConnected) {
      return this.client;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      const client = new CodexJsonRpcClient({
        binary: this.binary,
        args: this.args,
        cwd: this.defaultCwd,
        onNotification: (notif) => this.handleNotification(notif),
        onServerRequest: (req) => this.handleServerRequest(req),
        onClose: (info) => this.handleClientClose(info),
      });
      await client.connect();
      this.client = client;
      return client;
    })();

    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private clearIdleUnsubscribe(threadId: string): void {
    const timer = this.idleUnsubscribeTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.idleUnsubscribeTimers.delete(threadId);
    }
  }

  private scheduleIdleUnsubscribe(threadId: string): void {
    if (this.idleUnsubscribeMs <= 0) return;
    this.clearIdleUnsubscribe(threadId);
    const timer = setTimeout(() => {
      this.idleUnsubscribeTimers.delete(threadId);
      void this.unloadThread(threadId);
    }, this.idleUnsubscribeMs);
    timer.unref?.();
    this.idleUnsubscribeTimers.set(threadId, timer);
  }

  private handleClientClose(info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
  }): void {
    this.client = null;
    this.cachedCapability = null;
    this.cachedReasoningSummary = null;
    this.sessionAllowances.clear();
    this.threadServiceTierModified.clear();
    this.appliedThreadNames.clear();
    for (const timer of this.idleUnsubscribeTimers.values()) {
      clearTimeout(timer);
    }
    this.idleUnsubscribeTimers.clear();
    for (const closing of this.threadClosings.values()) {
      closing.resolve();
    }
    this.threadClosings.clear();
    const message =
      `codex app-server disconnected (code=${info.code ?? "null"}, signal=${info.signal ?? "null"})` +
      (info.stderrTail ? `\n${info.stderrTail}` : "");

    for (const [approvalId, entry] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(approvalId);
      cancelPendingApprovalEntry(entry);
    }

    for (const [taskId, run] of this.runsByTaskId.entries()) {
      this.runsByTaskId.delete(taskId);
      this.runsByThreadId.delete(run.threadId);
      run.onEvent({
        type: "turn.finished",
        status: run.interrupted ? "interrupted" : "failed",
        summary: getLatestAgentMessage(run) || null,
        error: run.interrupted ? null : message,
      });
    }
  }

  async probeCapabilities(options?: { search?: string; refresh?: boolean }): Promise<ProviderCapability> {
    if (!options?.refresh && this.cachedCapability && this.cachedCapability.available && this.cachedCapability.authenticated) {
      return filterCapabilitySearch(this.cachedCapability, options?.search);
    }
    if (!options?.refresh && this.probePromise) {
      return filterCapabilitySearch(await this.probePromise, options?.search);
    }

    const pending = this.runProbeCapabilities();
    this.probePromise = pending;
    try {
      return filterCapabilitySearch(await pending, options?.search);
    } finally {
      if (this.probePromise === pending) {
        this.probePromise = null;
      }
    }
  }

  private async runProbeCapabilities(): Promise<ProviderCapability> {

    const cli = this.skipDoctor
      ? { available: true, cliVersion: undefined }
      : await checkCodexCli(this.binary);

    if (!cli.available) {
      return {
        provider: this.id,
        displayName: this.displayName,
        available: false,
        authenticated: false,
        authMessage: cli.errorMessage ?? "Codex CLI not available.",
        cliVersion: cli.cliVersion,
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
        supportedInteractionModes: ["plan", "default"],
        defaultModel: null,
        models: [],
      };
    }

    let models: ProviderModelInfo[] = [];
    let defaultModel: string | null = null;
    let authenticated = true;
    let authMessage = "Authenticated via local Codex CLI";

    try {
      const client = await this.ensureClient();
      try {
        const acctRes = (await client.request("account/read", { refreshToken: false })) as {
          account?: { type?: string; planType?: string } | null;
          requiresOpenaiAuth?: boolean;
        };
        if (acctRes?.requiresOpenaiAuth && !acctRes?.account) {
          authenticated = false;
          authMessage = "Codex CLI is not logged in. Run `codex login` in your terminal.";
        } else if (acctRes?.account) {
          const modeLabel = acctRes.account.type ?? "chatgpt";
          const planSuffix = acctRes.account.planType ? ` (${acctRes.account.planType})` : "";
          authMessage = `Authenticated via ${modeLabel}${planSuffix}`;
        }
      } catch {
        // Older or mock app-server instances may not implement account/read
      }

      try {
        const cfgRes = (await client.request("config/read", {
          cwd: this.defaultCwd,
          includeLayers: false,
        })) as {
          config?: { model_reasoning_summary?: unknown };
        };
        const configuredSummary = cfgRes?.config?.model_reasoning_summary;
        if (typeof configuredSummary === "string" && configuredSummary.trim().length > 0) {
          this.cachedReasoningSummary = configuredSummary.trim();
        }
      } catch {
        // Non-fatal: older or mock app-servers may not implement config/read
      }

      const rawModels: Array<Record<string, unknown>> = [];
      let cursor: string | null | undefined = undefined;
      for (let page = 0; page < 5; page++) {
        const res = (await client.request("model/list", cursor ? { cursor } : {})) as {
          data?: Array<Record<string, unknown>>;
          nextCursor?: string | null;
        };
        if (Array.isArray(res?.data)) {
          rawModels.push(...res.data);
        }
        cursor = res?.nextCursor;
        if (!cursor) break;
      }

      models = rawModels
        .filter((m) => m.hidden !== true)
        .map((m) => {
          const effortChoices: ProviderOptionChoice[] = [];
          if (Array.isArray(m.supportedReasoningEfforts)) {
            for (const e of m.supportedReasoningEfforts) {
              if (typeof e === "string" && e.length > 0) {
                effortChoices.push({ id: e, label: formatOptionLabel(e) });
              } else if (e && typeof e === "object") {
                const obj = e as Record<string, unknown>;
                const id = obj.reasoningEffort ?? obj.effort ?? obj.id;
                if (typeof id === "string" && id.length > 0) {
                  effortChoices.push({
                    id,
                    label: formatOptionLabel(id),
                    ...(typeof obj.description === "string" && obj.description.length > 0
                      ? { description: obj.description }
                      : {}),
                  });
                }
              }
            }
          }
          const efforts = effortChoices.map((c) => c.id);
          const defaultEffort =
            typeof m.defaultReasoningEffort === "string" ? m.defaultReasoningEffort : null;

          const optionDescriptors: ProviderOptionDescriptor[] = [];
          if (effortChoices.length > 0) {
            optionDescriptors.push({
              id: "reasoningEffort",
              label: "Reasoning effort",
              role: "reasoning",
              type: "select",
              options: effortChoices,
              defaultValue: defaultEffort ?? effortChoices[0]!.id,
            });
          }

          if (Array.isArray(m.serviceTiers) && m.serviceTiers.length > 0) {
            const tierChoices: ProviderOptionChoice[] = [
              { id: "standard", label: "Standard", description: "Default speed" },
            ];
            for (const tier of m.serviceTiers) {
              if (!tier || typeof tier !== "object") continue;
              const obj = tier as Record<string, unknown>;
              const tierId = typeof obj.id === "string" ? obj.id : "";
              if (!tierId || tierId === "standard") continue;
              tierChoices.push({
                id: tierId,
                label: typeof obj.name === "string" && obj.name.length > 0 ? obj.name : formatOptionLabel(tierId),
                ...(typeof obj.description === "string" && obj.description.length > 0
                  ? { description: obj.description }
                  : {}),
              });
            }
            if (tierChoices.length > 1) {
              const defaultTier =
                typeof m.defaultServiceTier === "string" && m.defaultServiceTier.length > 0
                  ? m.defaultServiceTier
                  : "standard";
              optionDescriptors.push({
                id: "serviceTier",
                label: "Speed",
                role: "speed",
                type: "select",
                options: tierChoices,
                defaultValue: defaultTier,
              });
            }
          }

          const id = String(m.model ?? m.id ?? "");
          if (m.isDefault === true && !defaultModel) {
            defaultModel = id;
          }
          return {
            id,
            displayName: String(m.displayName ?? id),
            description: String(m.description ?? ""),
            isDefault: Boolean(m.isDefault),
            supportedReasoningEfforts: efforts,
            defaultReasoningEffort: defaultEffort,
            options: optionDescriptors,
          };
        })
        .filter((m) => m.id.length > 0);

      if (!defaultModel && models.length > 0) {
        defaultModel = models[0]!.id;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        provider: this.id,
        displayName: this.displayName,
        available: true,
        authenticated: false,
        authMessage: `Codex app-server probe failed: ${msg}`,
        cliVersion: cli.cliVersion,
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
        supportedInteractionModes: ["plan", "default"],
        defaultModel: null,
        models: [],
      };
    }

    const fullCapability: ProviderCapability = {
      provider: this.id,
      displayName: this.displayName,
      available: true,
      authenticated,
      authMessage,
      cliVersion: cli.cliVersion,
      supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
      supportedInteractionModes: ["plan", "default"],
      defaultModel,
      models,
    };

    if (authenticated && models.length > 0) {
      this.cachedCapability = fullCapability;
    }
    return fullCapability;
  }

  async startTurn(
    input: AdapterStartTurnInput,
    onEvent: (event: AdapterTaskEvent) => void,
  ): Promise<{ providerThreadId: string; providerTurnId: string | null }> {
    this.cancelledTaskIds.delete(input.taskId);
    const client = await this.ensureClient();
    if (this.cancelledTaskIds.has(input.taskId)) {
      this.cancelledTaskIds.delete(input.taskId);
      return { providerThreadId: input.providerThreadId ?? "", providerTurnId: null };
    }
    const policy = mapCodexRuntimePolicy(input.runtimeMode, input.interactionMode, input.cwd);

    const requestedEffort =
      input.reasoningEffort ??
      (typeof input.modelOptions?.reasoningEffort === "string"
        ? input.modelOptions.reasoningEffort
        : null);
    const rawServiceTier =
      typeof input.modelOptions?.serviceTier === "string" ? input.modelOptions.serviceTier : null;
    const serviceTier =
      rawServiceTier && rawServiceTier !== "standard" ? rawServiceTier : undefined;

    let threadId = input.providerThreadId ?? null;
    let resolvedModel: string | null = input.model ?? null;
    let resolvedEffort: string | null = requestedEffort;
    if (!threadId) {
      const threadRes = (await client.request("thread/start", {
        cwd: input.cwd,
        approvalPolicy: policy.approvalPolicy,
        approvalsReviewer: policy.approvalsReviewer,
        sandbox: policy.sandboxMode,
        threadSource: "subagent",
        ...(input.model ? { model: input.model } : {}),
      })) as {
        thread?: { id?: string };
        model?: string;
        reasoningEffort?: ReasoningEffort | null;
      };

      threadId = threadRes?.thread?.id ?? null;
      if (!threadId) {
        throw new Error("codex thread/start returned no thread.id");
      }
      resolvedModel = input.model ?? threadRes.model ?? null;
      resolvedEffort = requestedEffort ?? threadRes.reasoningEffort ?? null;

      onEvent({
        type: "thread.ready",
        providerThreadId: threadId,
        executedModel: threadRes.model ?? input.model ?? null,
        reasoningEffort: resolvedEffort,
        ...(input.modelOptions ? { modelOptions: input.modelOptions } : {}),
      });
    } else {
      this.clearIdleUnsubscribe(threadId);
      let resumeRes: {
        model?: string;
        reasoningEffort?: ReasoningEffort | null;
      };
      try {
        resumeRes = await this.resumeThreadWithRecovery(client, threadId, {
          threadId,
          cwd: input.cwd,
          approvalPolicy: policy.approvalPolicy,
          approvalsReviewer: policy.approvalsReviewer,
          sandbox: policy.sandboxMode,
          excludeTurns: true,
          ...(input.model ? { model: input.model } : {}),
        });
      } catch (error) {
        throw normalizeCodexRpcError(error, threadId);
      }

      resolvedModel = input.model ?? resumeRes?.model ?? null;
      resolvedEffort = requestedEffort ?? resumeRes?.reasoningEffort ?? null;

      onEvent({
        type: "thread.ready",
        providerThreadId: threadId,
        executedModel: resumeRes?.model ?? input.model ?? null,
        reasoningEffort: resolvedEffort,
        ...(input.modelOptions ? { modelOptions: input.modelOptions } : {}),
      });
    }

    if (this.cancelledTaskIds.has(input.taskId)) {
      this.cancelledTaskIds.delete(input.taskId);
      return { providerThreadId: threadId, providerTurnId: null };
    }

    const existingAllowance = this.sessionAllowances.get(threadId);
    if (existingAllowance && existingAllowance.runtimeMode !== input.runtimeMode) {
      this.sessionAllowances.delete(threadId);
    }

    if (
      input.providerThreadId &&
      (rawServiceTier === "standard" || (!serviceTier && this.threadServiceTierModified.has(threadId)))
    ) {
      this.threadServiceTierModified.delete(threadId);
      await client
        .request("thread/settings/update", { threadId, serviceTier: null }, 5_000)
        .catch(() => {});
    }

    const trimmedTitle = input.title?.trim();
    if (trimmedTitle && this.appliedThreadNames.get(threadId) !== trimmedTitle) {
      const cleanTitle = truncateCodePoints(trimmedTitle, 120);
      await client
        .request("thread/name/set", { threadId, name: cleanTitle }, 5_000)
        .then(() => {
          this.appliedThreadNames.set(threadId, trimmedTitle);
        })
        .catch(() => {});
    }

    if (this.cancelledTaskIds.has(input.taskId)) {
      this.cancelledTaskIds.delete(input.taskId);
      return { providerThreadId: threadId, providerTurnId: null };
    }

    const activeRun: ActiveRun = {
      taskId: input.taskId,
      threadId,
      turnId: null,
      runtimeMode: input.runtimeMode,
      onEvent,
      agentMessagesByItemId: new Map(),
      agentMessagePhases: new Map(),
      latestAgentItemId: null,
      latestFinalAnswerItemId: null,
      latestTerminalError: null,
      retryEventId: null,
      emittedDiffPaths: new Set(),
      fileChangesByItemId: new Map(),
      interrupted: false,
      pendingInterrupt: false,
    };
    this.runsByThreadId.set(threadId, activeRun);
    this.runsByTaskId.set(input.taskId, activeRun);

    try {
      const cleanPrompt = sanitizeLoneSurrogates(input.prompt);
      const turnRes = (await client.request("turn/start", {
        threadId,
        input: [{ type: "text", text: cleanPrompt, text_elements: [] }],
        cwd: input.cwd,
        approvalPolicy: policy.approvalPolicy,
        approvalsReviewer: policy.approvalsReviewer,
        sandboxPolicy: policy.sandboxPolicy,
        summary: this.cachedReasoningSummary ?? "auto",
        ...(input.model ? { model: input.model } : {}),
        ...(requestedEffort ? { effort: requestedEffort } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...(resolvedModel
          ? {
              collaborationMode: {
                mode: input.interactionMode,
                settings: {
                  model: resolvedModel,
                  ...(requestedEffort ? { reasoning_effort: requestedEffort } : {}),
                },
              },
            }
          : {}),
      })) as { turn?: { id?: string } };

      const turnId = turnRes?.turn?.id ?? null;
      const stillActive = this.runsByTaskId.get(input.taskId) === activeRun;
      if (stillActive && turnId && !activeRun.turnId) {
        activeRun.turnId = turnId;
        onEvent({ type: "turn.started", providerTurnId: turnId });
      }
      if (stillActive && activeRun.pendingInterrupt && activeRun.turnId) {
        activeRun.pendingInterrupt = false;
        void client
          .request("turn/interrupt", { threadId, turnId: activeRun.turnId }, 8_000)
          .catch(() => {});
      }
      return { providerThreadId: threadId, providerTurnId: activeRun.turnId };
    } catch (error) {
      this.runsByThreadId.delete(threadId);
      this.runsByTaskId.delete(input.taskId);
      throw normalizeCodexRpcError(error, threadId);
    }
  }

  async steerTurn(input: {
    taskId: string;
    providerThreadId: string | null;
    providerTurnId: string | null;
    prompt: string;
    modelOptions?: ModelOptionValues;
  }): Promise<void> {
    if (!this.client?.isConnected) {
      throw new Error("turn_not_steerable: Codex app-server client is not connected.");
    }
    const run = this.runsByTaskId.get(input.taskId);
    const threadId = run?.threadId ?? input.providerThreadId;
    const turnId = run?.turnId ?? input.providerTurnId;
    if (!threadId || !turnId) {
      throw new Error("turn_not_steerable: Active turn does not have a steerable turnId yet.");
    }
    const rawServiceTier =
      typeof input.modelOptions?.serviceTier === "string" ? input.modelOptions.serviceTier : null;
    if (rawServiceTier) {
      if (rawServiceTier !== "standard") {
        this.threadServiceTierModified.add(threadId);
      } else {
        this.threadServiceTierModified.delete(threadId);
      }
      await this.client
        .request(
          "thread/settings/update",
          {
            threadId,
            serviceTier: rawServiceTier === "standard" ? null : rawServiceTier,
          },
          5_000,
        )
        .catch(() => {
          // Best-effort: older app-servers may not implement thread/settings/update
        });
    }
    const cleanPrompt = sanitizeLoneSurrogates(input.prompt);
    try {
      await this.client.request("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        input: [{ type: "text", text: cleanPrompt, text_elements: [] }],
      });
    } catch (error) {
      if (
        error instanceof CodexRpcError &&
        /not active|completed|finished|mismatch|no active turn|already.*settled/i.test(
          error.rpcMessage,
        )
      ) {
        throw new Error(
          `turn_already_settled: Active turn could not be steered (${error.rpcMessage}). Start a new turn with delivery:"turn".`,
        );
      }
      throw normalizeCodexRpcError(error, threadId);
    }
  }

  private async resumeThreadWithRecovery(
    client: CodexJsonRpcClient,
    threadId: string,
    params: Record<string, unknown>,
  ): Promise<{ model?: string; reasoningEffort?: ReasoningEffort | null }> {
    const sendResume = () =>
      client.request("thread/resume", params) as Promise<{
        model?: string;
        reasoningEffort?: ReasoningEffort | null;
      }>;
    try {
      return await sendResume();
    } catch (error) {
      if (error instanceof CodexRpcError) {
        if (/\bsession\s+\S+\s+is\s+archived\b|\bcodex\s+unarchive\b/i.test(error.rpcMessage)) {
          await client.request("thread/unarchive", { threadId }, 8_000);
          return await sendResume();
        }
        if (/\bthread\s+\S+\s+is\s+closing\b/i.test(error.rpcMessage)) {
          const closing = this.threadClosings.get(threadId);
          if (closing) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                closing.promise,
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, 10_000);
                  timer.unref?.();
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
          return await sendResume();
        }
      }
      throw error;
    }
  }

  async unloadThread(providerThreadId: string): Promise<void> {
    this.clearIdleUnsubscribe(providerThreadId);
    this.sessionAllowances.delete(providerThreadId);
    this.threadServiceTierModified.delete(providerThreadId);
    this.appliedThreadNames.delete(providerThreadId);
    if (!this.client?.isConnected || !providerThreadId || this.runsByThreadId.has(providerThreadId)) {
      return;
    }
    const existing = this.threadClosings.get(providerThreadId);
    let resolveClosing!: () => void;
    const closing =
      existing ??
      (() => {
        const promise = new Promise<void>((res) => {
          resolveClosing = res;
        });
        return { promise, resolve: resolveClosing };
      })();
    this.threadClosings.set(providerThreadId, closing);

    try {
      const res = (await this.client.request(
        "thread/unsubscribe",
        { threadId: providerThreadId },
        8_000,
      )) as { status?: string } | undefined;
      if (res?.status === "notLoaded" || (res?.status === "notSubscribed" && !existing)) {
        if (this.threadClosings.get(providerThreadId) === closing) {
          this.threadClosings.delete(providerThreadId);
        }
        closing.resolve();
      }
    } catch {
      if (this.threadClosings.get(providerThreadId) === closing) {
        this.threadClosings.delete(providerThreadId);
      }
      closing.resolve();
    }
  }

  async interruptTurn(input: {
    taskId: string;
    providerThreadId: string | null;
    providerTurnId: string | null;
  }): Promise<void> {
    this.cancelledTaskIds.add(input.taskId);
    const run = this.runsByTaskId.get(input.taskId);
    if (run) {
      run.interrupted = true;
    }

    for (const [approvalId, entry] of this.pendingApprovals.entries()) {
      if (entry.taskId === input.taskId) {
        this.pendingApprovals.delete(approvalId);
        cancelPendingApprovalEntry(entry);
      }
    }

    const threadId = run?.threadId ?? input.providerThreadId;
    const turnId = run ? run.turnId : input.providerTurnId;
    if (!this.client?.isConnected || !threadId) {
      return;
    }
    if (!turnId) {
      if (run) {
        run.pendingInterrupt = true;
      }
      return;
    }

    try {
      await this.client.request("turn/interrupt", { threadId, turnId }, 8_000);
    } catch {
      // Turn may have already completed on server
    }
  }

  async respondApproval(input: {
    taskId: string;
    approvalId: string;
    decision: ApprovalDecision;
    answers?: UserInputAnswers;
  }): Promise<boolean> {
    const entry = this.pendingApprovals.get(input.approvalId);
    if (!entry || entry.taskId !== input.taskId) {
      return false;
    }
    this.pendingApprovals.delete(input.approvalId);
    if (input.decision === "acceptForSession") {
      const existing = this.sessionAllowances.get(entry.threadId);
      const allowance =
        existing && existing.runtimeMode === entry.runtimeMode
          ? existing
          : { runtimeMode: entry.runtimeMode, kinds: new Set<"command" | "file_change">() };
      this.sessionAllowances.set(entry.threadId, allowance);
      if (isCommandApprovalMethod(entry.method)) {
        allowance.kinds.add("command");
      } else if (isFileChangeApprovalMethod(entry.method)) {
        allowance.kinds.add("file_change");
      }
    }
    if (
      !isKnownApprovalMethod(entry.method) &&
      (input.decision === "decline" || input.decision === "cancel")
    ) {
      entry.reject(
        new Error(
          `Provider request "${entry.method}" ${input.decision === "cancel" ? "cancelled" : "declined"}`,
        ),
      );
      return true;
    }
    entry.resolve(buildApprovalResponse(entry.method, entry.params, input.decision, input.answers));
    return true;
  }

  async dispose(): Promise<void> {
    for (const timer of this.idleUnsubscribeTimers.values()) {
      clearTimeout(timer);
    }
    this.idleUnsubscribeTimers.clear();
    for (const closing of this.threadClosings.values()) {
      closing.resolve();
    }
    this.threadClosings.clear();
    this.sessionAllowances.clear();
    this.threadServiceTierModified.clear();
    this.appliedThreadNames.clear();
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }

  private async handleServerRequest(req: JsonRpcRequestMessage): Promise<unknown> {
    const params = (req.params ?? {}) as Record<string, unknown>;
    const threadId =
      typeof params.threadId === "string"
        ? params.threadId
        : typeof params.conversationId === "string"
          ? params.conversationId
          : "";
    const run = this.runsByThreadId.get(threadId);

    if (!run) {
      if (!isKnownApprovalMethod(req.method)) {
        throw new Error(`Unhandled server request "${req.method}" (no active run)`);
      }
      const fallbackDecision: ApprovalDecision =
        req.method === "mcpServer/elicitation/request" ? "cancel" : "decline";
      return buildApprovalResponse(req.method, params, fallbackDecision);
    }

    const hasManagedNetworkAsk =
      params.networkApprovalContext != null ||
      (Array.isArray(params.proposedNetworkPolicyAmendments) &&
        params.proposedNetworkPolicyAmendments.length > 0);
    const allowanceEntry = this.sessionAllowances.get(threadId);
    const allowance =
      allowanceEntry?.runtimeMode === run.runtimeMode ? allowanceEntry.kinds : undefined;

    if (isCommandApprovalMethod(req.method)) {
      if (run.runtimeMode === "full-access" && !hasManagedNetworkAsk) {
        return buildApprovalResponse(req.method, params, "accept");
      }
      if (!hasManagedNetworkAsk && allowance?.has("command")) {
        return buildApprovalResponse(req.method, params, "acceptForSession");
      }
    }

    if (isFileChangeApprovalMethod(req.method) && allowance?.has("file_change")) {
      return buildApprovalResponse(req.method, params, "acceptForSession");
    }

    if (req.method === "mcpServer/elicitation/request") {
      const schemaProps = (
        params.requestedSchema as { properties?: Record<string, unknown> } | undefined
      )?.properties;
      const requiresFormFields =
        params.mode === "form" &&
        Boolean(schemaProps && Object.keys(schemaProps).length > 0);
      if (requiresFormFields) {
        return { action: "cancel" };
      }
      if (run.runtimeMode === "full-access") {
        return { action: "accept" };
      }
    }

    const approvalId =
      typeof params.approvalId === "string" && params.approvalId.length > 0
        ? params.approvalId
        : `apr_${crypto.randomUUID().slice(0, 12)}`;

    const targetItemKey = String(params.itemId ?? params.callId ?? "");
    const approval = normalizeServerApproval(
      req.method,
      approvalId,
      params,
      targetItemKey ? run.fileChangesByItemId.get(targetItemKey) : undefined,
    );
    run.onEvent({ type: "approval.requested", approval });

    return new Promise((resolve, reject) => {
      this.pendingApprovals.set(approvalId, {
        approvalId,
        requestId: req.id,
        taskId: run.taskId,
        threadId,
        runtimeMode: run.runtimeMode,
        method: req.method,
        params,
        resolve,
        reject,
      });
    });
  }

  private handleNotification(notif: JsonRpcNotificationMessage): void {
    if (notif.method === "account/rateLimits/updated") {
      return;
    }
    const params = (notif.params ?? {}) as Record<string, unknown>;
    const threadId = extractThreadId(params);
    if (!threadId) return;
    if (notif.method === "thread/closed") {
      const closing = this.threadClosings.get(threadId);
      this.threadClosings.delete(threadId);
      closing?.resolve();
      return;
    }
    const run = this.runsByThreadId.get(threadId);
    if (!run) return;

    const now = new Date().toISOString();

    switch (notif.method) {
      case "turn/started": {
        const turn = params.turn as { id?: string } | undefined;
        if (turn?.id) {
          run.turnId = turn.id;
          run.onEvent({ type: "turn.started", providerTurnId: turn.id });
          if (run.pendingInterrupt && this.client?.isConnected) {
            run.pendingInterrupt = false;
            void this.client
              .request("turn/interrupt", { threadId, turnId: turn.id }, 8_000)
              .catch(() => {});
          }
        }
        break;
      }

      case "item/started":
      case "item/completed": {
        markRetryRecovered(run, now);
        const item = params.item as Record<string, unknown> | undefined;
        if (!item) break;
        const isCompleted = notif.method === "item/completed";
        const converted = convertThreadItem(item, isCompleted, now);
        if (item.type === "agentMessage") {
          const itemId = String(item.id ?? "msg");
          if (typeof item.phase === "string" && item.phase.length > 0) {
            run.agentMessagePhases.set(itemId, item.phase);
            if (item.phase === "commentary" && run.latestFinalAnswerItemId === itemId) {
              run.latestFinalAnswerItemId = null;
            }
          }
          if (converted.agentText !== undefined) {
            run.agentMessagesByItemId.set(itemId, converted.agentText);
            run.latestAgentItemId = itemId;
            if (item.phase == null || item.phase === "final_answer") {
              run.latestFinalAnswerItemId = itemId;
            }
          }
        }
        if (item.type === "fileChange") {
          const itemId = String(item.id ?? "");
          if (itemId) {
            if (!isCompleted && converted.files.length > 0) {
              run.fileChangesByItemId.set(itemId, converted.files);
            } else if (isCompleted) {
              run.fileChangesByItemId.delete(itemId);
            }
          }
        }
        if (isCompleted && converted.files.length > 0 && converted.event?.status === "completed") {
          run.onEvent({ type: "files.changed", files: converted.files });
        }
        if (converted.event) {
          run.onEvent({
            type: "timeline.upsert",
            event: converted.event,
            isDelta: false,
          });
        }
        break;
      }

      case "item/agentMessage/delta": {
        markRetryRecovered(run, now);
        const itemId = String(params.itemId ?? "msg");
        const delta = String(params.delta ?? "");
        if (!delta) break;
        run.agentMessagesByItemId.set(
          itemId,
          (run.agentMessagesByItemId.get(itemId) ?? "") + delta,
        );
        run.latestAgentItemId = itemId;
        const knownPhase = run.agentMessagePhases.get(itemId);
        if (knownPhase == null || knownPhase === "final_answer") {
          run.latestFinalAnswerItemId = itemId;
        }
        run.onEvent({
          type: "timeline.upsert",
          isDelta: true,
          event: {
            id: `item-${itemId}`,
            timestamp: now,
            kind: "message",
            title: knownPhase === "commentary" ? "Commentary" : "Assistant response",
            detail: delta,
            status: "in_progress",
          },
        });
        break;
      }

      case "turn/diff/updated": {
        const diffText = typeof params.diff === "string" ? params.diff : "";
        if (!diffText) break;
        const files = parseUnifiedDiffHeaders(diffText).filter(
          (f) => !run.emittedDiffPaths.has(f.path),
        );
        if (files.length > 0) {
          for (const f of files) {
            run.emittedDiffPaths.add(f.path);
          }
          run.onEvent({ type: "files.changed", files });
        }
        break;
      }

      case "serverRequest/resolved": {
        const requestId = params.requestId as string | number | undefined;
        if (requestId === undefined) break;
        const resolvedDecision: ApprovalDecision = isValidApprovalDecision(params.decision)
          ? params.decision
          : params.status === "accepted"
            ? "accept"
            : "cancel";
        for (const [approvalId, entry] of this.pendingApprovals.entries()) {
          if (entry.taskId === run.taskId && entry.requestId === requestId) {
            this.pendingApprovals.delete(approvalId);
            entry.resolve(NO_SERVER_RESPONSE);
            run.onEvent({
              type: "approval.resolved",
              approvalId,
              decision: resolvedDecision,
            });
          }
        }
        break;
      }

      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        markRetryRecovered(run, now);
        const itemId = String(params.itemId ?? "reasoning");
        const delta = String(params.delta ?? "");
        if (!delta) break;
        run.onEvent({
          type: "timeline.upsert",
          isDelta: true,
          event: {
            id: `item-${itemId}`,
            timestamp: now,
            kind: "reasoning",
            title: "Reasoning",
            detail: delta,
            status: "in_progress",
          },
        });
        break;
      }

      case "item/commandExecution/outputDelta": {
        markRetryRecovered(run, now);
        const itemId = String(params.itemId ?? "cmd");
        const delta = String(params.delta ?? "");
        if (!delta) break;
        run.onEvent({
          type: "timeline.upsert",
          isDelta: true,
          event: {
            id: `item-${itemId}`,
            timestamp: now,
            kind: "command",
            title: "Command output",
            detail: delta,
            status: "in_progress",
          },
        });
        break;
      }

      case "item/plan/delta": {
        markRetryRecovered(run, now);
        const itemId = String(params.itemId ?? "plan");
        const delta = String(params.delta ?? "");
        if (!delta) break;
        run.onEvent({
          type: "timeline.upsert",
          isDelta: true,
          event: {
            id: `item-${itemId}`,
            timestamp: now,
            kind: "plan",
            title: "Plan",
            detail: delta,
            status: "in_progress",
          },
        });
        break;
      }

      case "turn/plan/updated": {
        markRetryRecovered(run, now);
        const planEntries = Array.isArray(params.plan) ? params.plan : [];
        const lines: string[] = [];
        if (typeof params.explanation === "string" && params.explanation.trim()) {
          lines.push(params.explanation.trim());
        }
        for (const entry of planEntries) {
          if (!entry || typeof entry !== "object") continue;
          const obj = entry as { step?: unknown; status?: unknown };
          const stepText = typeof obj.step === "string" ? obj.step.trim() : "";
          if (!stepText) continue;
          const st = String(obj.status ?? "pending");
          const box = st === "completed" ? "[x]" : st === "in_progress" || st === "inProgress" ? "[~]" : "[ ]";
          lines.push(`${box} ${stepText}`);
        }
        if (lines.length > 0) {
          run.onEvent({
            type: "timeline.upsert",
            event: {
              id: `turn-plan-${run.turnId ?? run.taskId}`,
              timestamp: now,
              kind: "plan",
              title: "Plan progress",
              detail: lines.join("\n"),
              status: "completed",
            },
          });
        }
        break;
      }

      case "thread/tokenUsage/updated": {
        const tokenUsage = params.tokenUsage as
          | {
              total?: {
                inputTokens?: number;
                cachedInputTokens?: number;
                outputTokens?: number;
                reasoningOutputTokens?: number;
                totalTokens?: number;
              };
              last?: {
                totalTokens?: number;
              };
              modelContextWindow?: number | null;
            }
          | undefined;
        if (tokenUsage?.total) {
          run.onEvent({
            type: "token_usage.updated",
            usage: {
              inputTokens: tokenUsage.total.inputTokens ?? 0,
              cachedInputTokens: tokenUsage.total.cachedInputTokens ?? 0,
              outputTokens: tokenUsage.total.outputTokens ?? 0,
              reasoningOutputTokens: tokenUsage.total.reasoningOutputTokens ?? 0,
              totalTokens: tokenUsage.total.totalTokens ?? 0,
              ...(typeof tokenUsage.last?.totalTokens === "number"
                ? { contextUsedTokens: tokenUsage.last.totalTokens }
                : {}),
              ...(tokenUsage.modelContextWindow !== undefined
                ? { contextWindowTokens: tokenUsage.modelContextWindow }
                : {}),
            },
          });
        }
        break;
      }

      case "model/rerouted": {
        const toModel = typeof params.toModel === "string" ? params.toModel.trim() : "";
        if (toModel) {
          run.onEvent({
            type: "thread.ready",
            providerThreadId: threadId,
            executedModel: toModel,
          });
        }
        break;
      }

      case "item/autoApprovalReview/completed": {
        const review = params.review as { status?: unknown; rationale?: unknown } | undefined;
        const rationale = typeof review?.rationale === "string" ? review.rationale.trim() : "";
        if (review?.status === "denied" && rationale) {
          run.onEvent({
            type: "timeline.upsert",
            event: {
              id: `auto-review-${String(params.targetItemId ?? Date.now())}`,
              timestamp: now,
              kind: "warning",
              title: "Auto-review denied command",
              detail: rationale,
              status: "completed",
            },
          });
        }
        break;
      }

      case "hook/completed": {
        const hookRun = params.run as
          | { status?: unknown; eventName?: unknown; source?: unknown; entries?: unknown }
          | undefined;
        if (hookRun?.status === "stopped" && Array.isArray(hookRun.entries)) {
          const reason = hookRun.entries
            .filter(
              (entry): entry is { kind?: unknown; text?: unknown } =>
                Boolean(entry && typeof entry === "object"),
            )
            .filter((entry) => entry.kind === "stop" && typeof entry.text === "string")
            .map((entry) => (entry.text as string).trim())
            .filter(Boolean)
            .join("\n");
          if (reason) {
            const eventName =
              typeof hookRun.eventName === "string" && hookRun.eventName.trim()
                ? hookRun.eventName.trim()
                : "hook";
            const sourceSuffix =
              typeof hookRun.source === "string" && hookRun.source.trim()
                ? `(${hookRun.source.trim()}) `
                : "";
            run.onEvent({
              type: "timeline.upsert",
              event: {
                id: `hook-stop-${Date.now()}`,
                timestamp: now,
                kind: "warning",
                title: `Hook stopped turn (${eventName})`,
                detail: `${sourceSuffix}${reason}`,
                status: "completed",
              },
            });
          }
        }
        break;
      }

      case "warning": {
        const msg =
          typeof params.message === "string"
            ? params.message
            : typeof (params.error as { message?: string } | undefined)?.message === "string"
              ? String((params.error as { message: string }).message)
              : JSON.stringify(params);
        run.onEvent({
          type: "timeline.upsert",
          event: {
            id: `warning-${Date.now()}`,
            timestamp: now,
            kind: "warning",
            title: "Codex warning",
            detail: msg,
            status: "completed",
          },
        });
        break;
      }

      case "error": {
        const errObj =
          params.error && typeof params.error === "object"
            ? (params.error as Record<string, unknown>)
            : params;
        const classified = classifyCodexError(errObj);
        const willRetry = params.willRetry === true;
        if (willRetry) {
          const reasonLabel =
            classified.failureClass === "usage_limit"
              ? "rate limit"
              : classified.failureClass === "transport_error"
                ? "connection"
                : "transient error";
          const retryId = run.retryEventId ?? `retry-${run.turnId ?? run.taskId}`;
          run.retryEventId = retryId;
          run.onEvent({
            type: "timeline.upsert",
            event: {
              id: retryId,
              timestamp: now,
              kind: "warning",
              title: `Codex retrying (${reasonLabel})`,
              detail: classified.displayMessage,
              status: "in_progress",
            },
          });
        } else {
          run.latestTerminalError = classified.formattedError;
          run.onEvent({
            type: "timeline.upsert",
            event: {
              id: `error-${Date.now()}`,
              timestamp: now,
              kind: "error",
              title:
                classified.failureClass === "usage_limit"
                  ? "Codex usage/rate limit"
                  : "Codex error",
              detail: classified.formattedError,
              status: "failed",
            },
          });
        }
        break;
      }

      case "turn/completed": {
        const turn = params.turn as
          | {
              id?: string;
              status?: string;
              error?: Record<string, unknown> | null;
              items?: Array<Record<string, unknown>>;
            }
          | undefined;

        // Extract final agent messages from turn.items if delta streaming didn't capture them.
        if (Array.isArray(turn?.items)) {
          for (const item of turn.items) {
            if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
              const itemId = String(item.id ?? "msg_final");
              if (typeof item.phase === "string" && item.phase.length > 0) {
                run.agentMessagePhases.set(itemId, item.phase);
              }
              run.agentMessagesByItemId.set(itemId, item.text);
              run.latestAgentItemId = itemId;
              if (item.phase == null || item.phase === "final_answer") {
                run.latestFinalAnswerItemId = itemId;
              }
            }
          }
        }

        const rawStatus = turn?.status ?? "completed";
        const status: Extract<
          import("../../core/types.js").TaskStatus,
          "completed" | "failed" | "cancelled" | "interrupted"
        > =
          rawStatus === "failed"
            ? "failed"
            : run.interrupted
              ? "cancelled"
              : rawStatus === "interrupted"
                ? "interrupted"
                : "completed";

        if (status === "completed") {
          markRetryRecovered(run, now);
        }

        this.runsByThreadId.delete(threadId);
        this.runsByTaskId.delete(run.taskId);
        this.scheduleIdleUnsubscribe(threadId);

        for (const [approvalId, entry] of this.pendingApprovals.entries()) {
          if (entry.taskId === run.taskId) {
            this.pendingApprovals.delete(approvalId);
            cancelPendingApprovalEntry(entry);
          }
        }

        const turnErr = turn?.error ? classifyCodexError(turn.error) : null;
        let terminalError: string | null = turnErr?.formattedError ?? run.latestTerminalError;
        if (
          run.latestTerminalError &&
          turnErr &&
          ((run.latestTerminalError.startsWith("[usage_limit]") &&
            turnErr.failureClass !== "usage_limit") ||
            (!turn?.error?.additionalDetails &&
              run.latestTerminalError.length > turnErr.formattedError.length))
        ) {
          terminalError = run.latestTerminalError;
        }

        run.onEvent({
          type: "turn.finished",
          status,
          summary: getLatestAgentMessage(run).trim() || null,
          error: terminalError ?? null,
        });
        break;
      }
    }
  }
}

function markRetryRecovered(run: ActiveRun, now: string): void {
  if (!run.retryEventId) return;
  const id = run.retryEventId;
  run.retryEventId = null;
  run.onEvent({
    type: "timeline.upsert",
    event: {
      id,
      timestamp: now,
      kind: "warning",
      title: "Codex retry recovered",
      status: "completed",
    },
  });
}

function getLatestAgentMessage(run: ActiveRun): string {
  if (
    run.latestFinalAnswerItemId &&
    run.agentMessagePhases.get(run.latestFinalAnswerItemId) !== "commentary"
  ) {
    const finalMsg = run.agentMessagesByItemId.get(run.latestFinalAnswerItemId);
    if (finalMsg && finalMsg.trim().length > 0) {
      return finalMsg;
    }
  }
  const entries = Array.from(run.agentMessagesByItemId.entries()).filter(
    ([, v]) => v.trim().length > 0,
  );
  for (let i = entries.length - 1; i >= 0; i--) {
    const [itemId, text] = entries[i]!;
    if (run.agentMessagePhases.get(itemId) !== "commentary") {
      return text;
    }
  }
  if (run.latestAgentItemId) {
    const latest = run.agentMessagesByItemId.get(run.latestAgentItemId);
    if (latest && latest.trim().length > 0) {
      return latest;
    }
  }
  return entries.at(-1)?.[1] ?? "";
}

function formatOptionLabel(id: string): string {
  if (id === "xhigh") return "Extra High";
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function filterCapabilitySearch(
  capability: ProviderCapability,
  search?: string,
): ProviderCapability {
  if (!search || !search.trim()) return capability;
  const q = search.toLowerCase();
  return {
    ...capability,
    models: capability.models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q),
    ),
  };
}

const KNOWN_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "execCommandApproval",
  "item/fileChange/requestApproval",
  "applyPatchApproval",
  "item/permissions/requestApproval",
  "mcpServer/elicitation/request",
  "item/tool/requestUserInput",
]);

function isKnownApprovalMethod(method: string): boolean {
  return KNOWN_APPROVAL_METHODS.has(method);
}

function cancelPendingApprovalEntry(entry: PendingApprovalEntry): void {
  if (!isKnownApprovalMethod(entry.method)) {
    entry.reject(new Error(`Provider request "${entry.method}" cancelled`));
  } else {
    entry.resolve(buildApprovalResponse(entry.method, entry.params, "cancel"));
  }
}

function isValidApprovalDecision(val: unknown): val is ApprovalDecision {
  return val === "accept" || val === "acceptForSession" || val === "decline" || val === "cancel";
}

function isCommandApprovalMethod(method: string): boolean {
  return method === "item/commandExecution/requestApproval" || method === "execCommandApproval";
}

function isFileChangeApprovalMethod(method: string): boolean {
  return method === "item/fileChange/requestApproval" || method === "applyPatchApproval";
}

function normalizeCodexRpcError(error: unknown, threadId?: string): Error {
  if (error instanceof CodexRpcError && error.code === -32600) {
    if (error.rpcMessage.includes("already has an active writer")) {
      return new Error(
        `thread_in_use: Codex thread "${threadId ?? ""}" is already active in another Codex client or window. Close the other session or start a new delegated task.`,
      );
    }
    if (error.rpcMessage.startsWith("thread not found:")) {
      return new Error(
        `thread_not_found: Codex thread "${threadId ?? ""}" was not found in local Codex history. Start a new delegated task.`,
      );
    }
  }
  return error instanceof Error ? error : new Error(String(error));
}

function codexErrorInfoCode(errorInfo: unknown): string | null {
  if (typeof errorInfo === "string") return errorInfo;
  if (errorInfo && typeof errorInfo === "object") {
    return Object.keys(errorInfo)[0] ?? null;
  }
  return null;
}

function classifyCodexError(errObj: Record<string, unknown>): {
  failureClass: "usage_limit" | "transport_error" | "provider_error";
  displayMessage: string;
  formattedError: string;
} {
  const errorInfo = errObj.codexErrorInfo;
  const code = codexErrorInfoCode(errorInfo);
  const rawMessage =
    typeof errObj.message === "string" && errObj.message.trim().length > 0
      ? errObj.message.trim()
      : "Unknown Codex error";
  const additional =
    typeof errObj.additionalDetails === "string" && errObj.additionalDetails.trim().length > 0
      ? errObj.additionalDetails.trim()
      : "";
  const displayMessage = additional || rawMessage;

  let exhaustionStatus: number | null = null;
  if (
    errorInfo &&
    typeof errorInfo === "object" &&
    "responseTooManyFailedAttempts" in errorInfo &&
    errorInfo.responseTooManyFailedAttempts &&
    typeof errorInfo.responseTooManyFailedAttempts === "object"
  ) {
    const sc = (errorInfo.responseTooManyFailedAttempts as { httpStatusCode?: unknown })
      .httpStatusCode;
    if (typeof sc === "number") exhaustionStatus = sc;
  }

  let failureClass: "usage_limit" | "transport_error" | "provider_error" = "provider_error";
  if (
    code === "usageLimitExceeded" ||
    code === "rateLimitExceeded" ||
    exhaustionStatus === 429
  ) {
    failureClass = "usage_limit";
  } else if (
    code === "responseStreamDisconnected" ||
    code === "responseStreamConnectionFailed" ||
    code === "httpConnectionFailed"
  ) {
    failureClass = "transport_error";
  }

  const formattedError =
    failureClass === "usage_limit"
      ? `[usage_limit] ${displayMessage}`
      : displayMessage;
  return { failureClass, displayMessage, formattedError };
}

function decodeGitCString(inner: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    if (next >= "0" && next <= "7" && /^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    i += 1;
    switch (next) {
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case "a":
        bytes.push(0x07);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      default:
        for (const b of Buffer.from(next, "utf8")) bytes.push(b);
        break;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripGitDiffPrefix(raw: string, prefix: "a/" | "b/"): string {
  const decoded = raw.startsWith('"') && raw.endsWith('"') ? decodeGitCString(raw.slice(1, -1)) : raw;
  return decoded.startsWith(prefix) ? decoded.slice(prefix.length) : decoded;
}

function extractDiffGitBPath(line: string): string | null {
  if (!line.startsWith("diff --git ")) return null;
  const rest = line.slice("diff --git ".length).replace(/\r$/, "");
  if (!rest) return null;
  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "\\") {
        i += 2;
        continue;
      }
      if (rest[i] === '"') {
        i += 1;
        break;
      }
      i += 1;
    }
    const right = rest.slice(i).trimStart();
    return right ? stripGitDiffPrefix(right, "b/") : null;
  }
  const identical = /^a\/(.+) b\/\1$/.exec(rest);
  if (identical?.[1]) return identical[1];
  const quotedRightIdx = rest.indexOf(' "b/');
  if (quotedRightIdx !== -1 && rest.endsWith('"')) {
    return stripGitDiffPrefix(rest.slice(quotedRightIdx + 1), "b/");
  }
  const plainRight = /^a\/.+? b\/(.+)$/.exec(rest);
  return plainRight?.[1] ?? null;
}

function parseUnifiedDiffHeaders(diffText: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  const seen = new Set<string>();
  for (const line of diffText.split("\n")) {
    const filePath = extractDiffGitBPath(line);
    if (filePath && !seen.has(filePath)) {
      seen.add(filePath);
      files.push({ path: filePath, kind: "modify" });
    }
  }
  return files;
}

function extractThreadId(params: Record<string, unknown>): string | undefined {
  if (typeof params.threadId === "string") return params.threadId;
  const thread = params.thread as { id?: string } | undefined;
  return typeof thread?.id === "string" ? thread.id : undefined;
}

function normalizePatchKind(kind: unknown): ChangedFile["kind"] {
  if (typeof kind === "string") {
    if (kind === "add" || kind === "delete" || kind === "modify" || kind === "rename") {
      return kind;
    }
    if (kind === "update") return "modify";
    return "unknown";
  }
  if (kind && typeof kind === "object") {
    const t = (kind as { type?: string }).type;
    if (t === "add") return "add";
    if (t === "delete") return "delete";
    if (t === "update") return (kind as { move_path?: unknown }).move_path ? "rename" : "modify";
  }
  return "unknown";
}

function mapCodexItemStatus(
  rawStatus: string,
  completed: boolean,
): "in_progress" | "completed" | "failed" | "declined" {
  if (rawStatus === "declined") return "declined";
  if (rawStatus === "failed") return "failed";
  if (completed || rawStatus === "completed") return "completed";
  return "in_progress";
}

function extractWebSearchSummary(item: Record<string, unknown>): string {
  if (typeof item.query === "string" && item.query.trim()) {
    return item.query.trim();
  }
  const action = item.action as Record<string, unknown> | undefined;
  if (action && typeof action === "object") {
    if (typeof action.query === "string" && action.query.trim()) return action.query.trim();
    if (Array.isArray(action.queries) && typeof action.queries[0] === "string") {
      return action.queries[0];
    }
    if (typeof action.url === "string" && action.url.trim()) return action.url.trim();
    if (typeof action.pattern === "string" && action.pattern.trim()) return action.pattern.trim();
  }
  return "";
}

function convertThreadItem(
  item: Record<string, unknown>,
  completed: boolean,
  now: string,
): {
  event?: Omit<import("../../core/types.js").TimelineEvent, "seq">;
  files: ChangedFile[];
  agentText?: string;
} {
  const id = `item-${String(item.id ?? Date.now())}`;
  const type = String(item.type ?? "");
  const files: ChangedFile[] = [];

  switch (type) {
    case "agentMessage": {
      const text = typeof item.text === "string" ? item.text : "";
      const isCommentary = item.phase === "commentary";
      return {
        files,
        agentText: text || undefined,
        event: {
          id,
          timestamp: now,
          kind: "message",
          title: isCommentary ? "Commentary" : "Assistant response",
          detail: text || undefined,
          status: completed ? "completed" : "in_progress",
        },
      };
    }

    case "reasoning": {
      const summaryArr = Array.isArray(item.summary) ? item.summary.map(String) : [];
      const contentArr = Array.isArray(item.content) ? item.content.map(String) : [];
      const detail = [...summaryArr, ...contentArr].join("\n").trim();
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "reasoning",
          title: "Reasoning",
          detail: detail || undefined,
          status: completed ? "completed" : "in_progress",
        },
      };
    }

    case "commandExecution": {
      const command = typeof item.command === "string" ? item.command : "shell command";
      const cwd = typeof item.cwd === "string" ? item.cwd : undefined;
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
      const status = mapCodexItemStatus(String(item.status ?? ""), completed);
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "command",
          title: command.length > 80 ? `${truncateCodePoints(command, 77)}...` : command,
          command,
          cwd,
          exitCode,
          detail: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined,
          status,
        },
      };
    }

    case "fileChange": {
      const rawChanges = Array.isArray(item.changes) ? item.changes : [];
      for (const ch of rawChanges) {
        if (!ch || typeof ch !== "object") continue;
        const c = ch as Record<string, unknown>;
        if (typeof c.path === "string") {
          files.push({
            path: c.path,
            kind: normalizePatchKind(c.kind),
          });
        }
      }
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "file_change",
          title: `File changes (${files.length} file${files.length === 1 ? "" : "s"})`,
          files,
          detail: files.map((f) => `${f.kind}: ${f.path}`).join("\n"),
          status: mapCodexItemStatus(String(item.status ?? ""), completed),
        },
      };
    }

    case "mcpToolCall": {
      const server = String(item.server ?? "mcp");
      const tool = String(item.tool ?? "tool");
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "mcp_tool",
          title: `MCP: ${server}/${tool}`,
          status: completed ? (item.error ? "failed" : "completed") : "in_progress",
        },
      };
    }

    case "dynamicToolCall": {
      const tool = String(item.tool ?? "tool");
      const rawStatus = String(item.status ?? "");
      const status = item.error ? "failed" : mapCodexItemStatus(rawStatus, completed);
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "mcp_tool",
          title: `Tool: ${tool}`,
          detail:
            typeof item.error === "string"
              ? item.error
              : item.error && typeof (item.error as { message?: string }).message === "string"
                ? (item.error as { message: string }).message
                : undefined,
          status,
        },
      };
    }

    case "imageView": {
      const imgPath = typeof item.path === "string" ? item.path : undefined;
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "mcp_tool",
          title: "View image",
          detail: imgPath,
          status: completed ? "completed" : "in_progress",
        },
      };
    }

    case "webSearch": {
      const query = extractWebSearchSummary(item);
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "web_search",
          title: query ? `Web search: ${truncateCodePoints(query, 68)}` : "Web search",
          detail: query || undefined,
          status: completed ? "completed" : "in_progress",
        },
      };
    }

    case "contextCompaction": {
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "compaction",
          title: "Context compaction",
          detail: completed
            ? "Codex automatically compacted thread context."
            : "Compacting thread context...",
          status: completed ? "completed" : "in_progress",
        },
      };
    }

    case "collabAgentToolCall": {
      const tool = String(item.tool ?? "collab");
      const receiverIds = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
      const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
      const detailParts: string[] = [];
      if (prompt) detailParts.push(truncateCodePoints(prompt, 300));
      if (receiverIds.length > 0) detailParts.push(`Threads: ${receiverIds.length}`);
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "subagent",
          title: `Subagent: ${tool}`,
          detail: detailParts.join("\n") || undefined,
          status: mapCodexItemStatus(String(item.status ?? ""), completed),
        },
      };
    }

    case "subAgentActivity": {
      const kind = String(item.kind ?? "activity");
      const labelSource =
        typeof item.title === "string" && item.title.trim()
          ? item.title.trim()
          : typeof item.prompt === "string" && item.prompt.trim()
            ? item.prompt.trim()
            : "";
      const label = labelSource ? `: ${truncateCodePoints(labelSource, 60)}` : "";
      const detail =
        typeof item.result === "string" && item.result.trim()
          ? item.result.trim()
          : typeof item.summary === "string" && item.summary.trim()
            ? item.summary.trim()
            : typeof item.prompt === "string" && item.prompt.trim()
              ? item.prompt.trim()
              : undefined;
      const status =
        completed || kind === "completed"
          ? "completed"
          : kind === "failed"
            ? "failed"
            : "in_progress";
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "subagent",
          title: `Subagent ${kind}${label}`,
          detail,
          status,
        },
      };
    }

    case "plan": {
      const text = typeof item.text === "string" ? item.text : "";
      return {
        files,
        event: {
          id,
          timestamp: now,
          kind: "plan",
          title: "Plan",
          detail: text || undefined,
          status: completed ? "completed" : "in_progress",
        },
      };
    }

    default:
      return { files };
  }
}

function formatCodexFileSystemPath(rawPath: unknown): string {
  if (!rawPath || typeof rawPath !== "object") return "";
  const p = rawPath as Record<string, unknown>;
  if (p.type === "path" && typeof p.path === "string") return p.path;
  if (p.type === "glob_pattern" && typeof p.pattern === "string") return p.pattern;
  if (p.type === "special" && p.value && typeof p.value === "object") {
    const special = p.value as { kind?: unknown; path?: unknown; subpath?: unknown };
    const subpath = typeof special.subpath === "string" ? special.subpath : "";
    switch (special.kind) {
      case "root":
        return "/ (entire filesystem)";
      case "slash_tmp":
        return "/tmp";
      case "tmpdir":
        return "temporary directory";
      case "minimal":
        return "minimal system paths";
      case "project_roots":
        return ["project roots", subpath].filter(Boolean).join("/");
      case "unknown": {
        const spPath = typeof special.path === "string" ? special.path : "";
        return [spPath, subpath].filter(Boolean).join("/") || "unknown path";
      }
    }
  }
  return "";
}

function formatCodexPermissionsPrompt(permissions: unknown): string {
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) {
    return "";
  }
  const permsObj = permissions as Record<string, unknown>;
  if (Object.keys(permsObj).length === 0) {
    return "";
  }
  const lines = new Set<string>();
  const fsPerms = permsObj.fileSystem as Record<string, unknown> | undefined;
  if (fsPerms && typeof fsPerms === "object") {
    for (const access of ["read", "write"] as const) {
      const list = fsPerms[access];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === "string" && item.trim()) {
            lines.add(`${access} ${item.trim()}`);
          }
        }
      }
    }
    if (Array.isArray(fsPerms.entries)) {
      for (const rawEntry of fsPerms.entries) {
        if (!rawEntry || typeof rawEntry !== "object") continue;
        const entry = rawEntry as { access?: unknown; path?: unknown };
        const access = typeof entry.access === "string" ? entry.access : "access";
        const label = formatCodexFileSystemPath(entry.path);
        if (label) {
          lines.add(`${access} ${label}`);
        }
      }
    }
  }
  const netPerms = permsObj.network as { enabled?: unknown; [k: string]: unknown } | undefined;
  if (netPerms && typeof netPerms === "object") {
    if (netPerms.enabled === true) {
      lines.add("network");
    } else if (Array.isArray(permsObj.network) && permsObj.network.length > 0) {
      lines.add(`network: ${(permsObj.network as unknown[]).map(String).join(", ")}`);
    }
  }
  if (lines.size > 0) {
    return `Requested permissions:\n${truncateCodePoints([...lines].join("\n"), 400)}`;
  }
  return `Requested permissions: ${truncateCodePoints(JSON.stringify(permsObj), 400)}`;
}

function formatLegacyFileChangesMap(rawFileChanges: unknown): string[] {
  if (!rawFileChanges || typeof rawFileChanges !== "object" || Array.isArray(rawFileChanges)) {
    return [];
  }
  const lines: string[] = [];
  for (const [filePath, meta] of Object.entries(rawFileChanges as Record<string, unknown>)) {
    const kind = normalizePatchKind(meta);
    lines.push(`${kind}: ${filePath}`);
  }
  return lines;
}

function normalizeServerApproval(
  method: string,
  approvalId: string,
  params: Record<string, unknown>,
  cachedFileChanges?: ChangedFile[],
): PendingApproval {
  const now = new Date().toISOString();
  const itemId = String(params.itemId ?? params.callId ?? approvalId);
  const turnId = String(params.turnId ?? "");

  if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
    const command =
      typeof params.command === "string"
        ? params.command
        : Array.isArray(params.command)
          ? params.command.filter((c): c is string => typeof c === "string").join(" ").trim() ||
            undefined
          : undefined;
    const baseReason = typeof params.reason === "string" ? params.reason.trim() : "";
    const networkHost =
      typeof (params.networkApprovalContext as { host?: unknown } | undefined)?.host === "string"
        ? String((params.networkApprovalContext as { host: string }).host).trim()
        : "";
    const networkLine = networkHost ? `Network access requested: ${networkHost}` : "";
    const reason = [baseReason, networkLine].filter(Boolean).join("\n") || undefined;
    return {
      approvalId,
      kind: "command",
      itemId,
      turnId,
      title: command ? `Approve command: ${truncateCodePoints(command, 72)}` : "Approve command execution",
      reason,
      command,
      cwd: typeof params.cwd === "string" ? params.cwd : undefined,
      createdAt: now,
    };
  }

  if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
    const baseReason = typeof params.reason === "string" ? params.reason.trim() : "";
    const grantRoot = typeof params.grantRoot === "string" ? params.grantRoot.trim() : "";
    const fileLines =
      cachedFileChanges && cachedFileChanges.length > 0
        ? cachedFileChanges.map((f) => `${f.kind}: ${f.path}`)
        : formatLegacyFileChangesMap(params.fileChanges);
    const filesText =
      fileLines.length > 0 ? `Files:\n${truncateCodePoints(fileLines.join("\n"), 400)}` : "";
    const grantLine = grantRoot ? `Grant root: ${grantRoot}` : "";
    const reason = [baseReason, grantLine, filesText].filter(Boolean).join("\n") || undefined;
    return {
      approvalId,
      kind: "file_change",
      itemId,
      turnId,
      title: "Approve file edits",
      reason,
      grantRoot: grantRoot || undefined,
      createdAt: now,
    };
  }

  if (method === "item/permissions/requestApproval") {
    const baseReason = typeof params.reason === "string" ? params.reason.trim() : "";
    const permsText = formatCodexPermissionsPrompt(params.permissions);
    const reason = [baseReason, permsText].filter(Boolean).join("\n") || undefined;
    return {
      approvalId,
      kind: "permissions",
      itemId,
      turnId,
      title: "Approve extra sandbox permissions",
      reason,
      cwd: typeof params.cwd === "string" ? params.cwd : undefined,
      createdAt: now,
    };
  }

  if (method === "mcpServer/elicitation/request") {
    const serverName = typeof params.serverName === "string" ? params.serverName : "mcp";
    const msg = typeof params.message === "string" ? params.message : "MCP server requested approval";
    const url = typeof params.url === "string" ? params.url : undefined;
    return {
      approvalId,
      kind: "permissions",
      itemId,
      turnId,
      title: `MCP request (${serverName})`,
      reason: url ? `${msg}\n${url}` : msg,
      createdAt: now,
    };
  }

  if (method === "item/tool/requestUserInput") {
    const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
    const questions: UserInputQuestion[] = rawQuestions
      .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
      .map((q, idx) => ({
        id: String(q.id ?? `q_${idx}`),
        header: String(q.header ?? "Input required"),
        question: String(q.question ?? ""),
        isOther: typeof q.isOther === "boolean" ? q.isOther : true,
        isSecret: Boolean(q.isSecret),
        options: Array.isArray(q.options)
          ? q.options
              .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
              .map((o) => ({
                label: String(o.label ?? ""),
                description: typeof o.description === "string" ? o.description : undefined,
              }))
          : null,
      }));
    return {
      approvalId,
      kind: "user_input",
      itemId,
      turnId,
      title: questions[0]?.header ? `Input requested: ${questions[0].header}` : "Codex requested input",
      reason: questions[0]?.question || undefined,
      questions,
      createdAt: now,
    };
  }

  return {
    approvalId,
    kind: "user_input",
    itemId,
    turnId,
    title: `Provider request (${method})`,
    reason: truncateCodePoints(JSON.stringify(params), 400),
    createdAt: now,
  };
}

function buildApprovalResponse(
  method: string,
  params: Record<string, unknown>,
  decision: ApprovalDecision,
  answers?: UserInputAnswers,
): unknown {
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    return { decision };
  }
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    const legacy =
      decision === "accept"
        ? "approved"
        : decision === "acceptForSession"
          ? "approved_for_session"
          : decision === "cancel"
            ? "abort"
            : "denied";
    return { decision: legacy };
  }
  if (method === "item/permissions/requestApproval") {
    const accepted = decision === "accept" || decision === "acceptForSession";
    return {
      permissions: accepted ? (params.permissions ?? {}) : {},
      scope: decision === "acceptForSession" ? "session" : "turn",
    };
  }
  if (method === "mcpServer/elicitation/request") {
    const action =
      decision === "accept" || decision === "acceptForSession"
        ? "accept"
        : decision === "decline"
          ? "decline"
          : "cancel";
    return { action };
  }
  if (method === "item/tool/requestUserInput") {
    if (decision === "decline" || decision === "cancel" || !answers) {
      return { answers: {} };
    }
    const formatted: Record<string, { answers: string[] }> = {};
    for (const [qId, vals] of Object.entries(answers)) {
      if (Array.isArray(vals)) {
        formatted[qId] = { answers: vals };
      }
    }
    return { answers: formatted };
  }
  return {};
}
