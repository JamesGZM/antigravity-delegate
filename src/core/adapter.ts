import type {
  ApprovalDecision,
  ChangedFile,
  InteractionMode,
  ModelOptionValues,
  PendingApproval,
  ProviderCapability,
  ReasoningEffort,
  RuntimeMode,
  TaskStatus,
  TimelineEvent,
  TokenUsageSummary,
  UserInputAnswers,
} from "./types.js";

export interface AdapterStartTurnInput {
  taskId: string;
  title?: string;
  cwd: string;
  prompt: string;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  modelOptions?: ModelOptionValues;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  providerThreadId?: string | null;
}

export type AdapterTaskEvent =
  | {
      type: "thread.ready";
      providerThreadId: string;
      executedModel?: string | null;
      reasoningEffort?: ReasoningEffort | null;
      modelOptions?: ModelOptionValues;
    }
  | {
      type: "turn.started";
      providerTurnId: string;
    }
  | {
      type: "timeline.upsert";
      event: Omit<TimelineEvent, "seq">;
      isDelta?: boolean;
    }
  | {
      type: "files.changed";
      files: ChangedFile[];
    }
  | {
      type: "approval.requested";
      approval: PendingApproval;
    }
  | {
      type: "approval.resolved";
      approvalId: string;
      decision: ApprovalDecision;
    }
  | {
      type: "token_usage.updated";
      usage: TokenUsageSummary;
    }
  | {
      type: "turn.finished";
      status: Extract<TaskStatus, "completed" | "failed" | "cancelled" | "interrupted">;
      summary?: string | null;
      error?: string | null;
    };

export interface ProviderAdapter {
  readonly id: string;
  readonly displayName: string;

  probeCapabilities(options?: { search?: string; refresh?: boolean }): Promise<ProviderCapability>;

  startTurn(
    input: AdapterStartTurnInput,
    onEvent: (event: AdapterTaskEvent) => void,
  ): Promise<{ providerThreadId: string; providerTurnId: string | null }>;

  steerTurn?(input: {
    taskId: string;
    providerThreadId: string | null;
    providerTurnId: string | null;
    prompt: string;
    modelOptions?: ModelOptionValues;
  }): Promise<void>;

  unloadThread?(providerThreadId: string): Promise<void>;

  interruptTurn(input: {
    taskId: string;
    providerThreadId: string | null;
    providerTurnId: string | null;
  }): Promise<void>;

  respondApproval(input: {
    taskId: string;
    approvalId: string;
    decision: ApprovalDecision;
    answers?: UserInputAnswers;
  }): Promise<boolean>;

  dispose(): Promise<void>;
}
