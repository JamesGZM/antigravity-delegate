export type TaskStatus =
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type WorkState = "working" | "waiting_for_approval" | "result_available";

export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";
export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export interface ChangedFile {
  path: string;
  kind: "add" | "modify" | "delete" | "rename" | "unknown";
  additions?: number;
  deletions?: number;
}

export interface TimelineEvent {
  id: string;
  seq: number;
  timestamp: string;
  kind:
    | "status"
    | "reasoning"
    | "message"
    | "command"
    | "file_change"
    | "mcp_tool"
    | "subagent"
    | "web_search"
    | "compaction"
    | "plan"
    | "approval"
    | "warning"
    | "error";
  title: string;
  detail?: string;
  status?: "in_progress" | "completed" | "failed" | "declined";
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  files?: ChangedFile[];
  approvalId?: string;
}

export interface UserInputOption {
  label: string;
  description?: string;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther?: boolean;
  isSecret?: boolean;
  options?: UserInputOption[] | null;
}

export type UserInputAnswers = Record<string, string[]>;

export interface PendingApproval {
  approvalId: string;
  kind: "command" | "file_change" | "permissions" | "user_input";
  itemId: string;
  turnId: string;
  title: string;
  reason?: string;
  command?: string;
  cwd?: string;
  grantRoot?: string;
  questions?: UserInputQuestion[];
  createdAt: string;
  resolvedDecision?: ApprovalDecision;
}

export interface TokenUsageSummary {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  contextUsedTokens?: number;
  contextWindowTokens?: number | null;
}

export type ModelOptionValues = Record<string, string | boolean>;

export interface ProviderOptionChoice {
  id: string;
  label: string;
  description?: string;
}

export interface ProviderOptionDescriptor {
  id: string;
  label: string;
  role?: "reasoning" | "speed" | "other";
  type: "select" | "boolean";
  options?: ProviderOptionChoice[];
  defaultValue?: string | boolean | null;
}

export interface ProviderModelInfo {
  id: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportedReasoningEfforts: string[];
  defaultReasoningEffort: string | null;
  options: ProviderOptionDescriptor[];
}

export interface ProviderCapability {
  provider: string;
  displayName: string;
  available: boolean;
  authenticated: boolean;
  authMessage: string;
  cliVersion?: string;
  supportedRuntimeModes: string[];
  supportedInteractionModes: string[];
  defaultModel: string | null;
  models: ProviderModelInfo[];
}

export interface ProviderDefaults {
  model: string | null;
  options: ModelOptionValues;
}

export interface DelegateSettings {
  version: 1;
  defaultProvider: string;
  runtimeModeCeiling: RuntimeMode;
  providers: Record<string, ProviderDefaults>;
}

export interface ResolvedProviderDefault {
  provider: string;
  model: string | null;
  options: ModelOptionValues;
}

export interface CapabilitiesResponse {
  providers: ProviderCapability[];
  settings: DelegateSettings;
  defaults: {
    defaultProvider: string;
    providers: Record<string, ResolvedProviderDefault>;
  };
}

export interface TaskSummaryView {
  taskId: string;
  parentTaskId?: string;
  provider: string;
  title: string;
  role: string;
  cwd: string;
  executionCwd: string;
  isolation: "shared" | "worktree";
  worktreeApplied?: boolean;
  worktreeDiscarded?: boolean;
  worktreeParentDirtyWarning?: string;
  model: string | null;
  executedModel: string | null;
  reasoningEffort: string | null;
  modelOptions?: ModelOptionValues;
  runtimeMode: string;
  interactionMode: string;
  status: TaskStatus;
  workState: WorkState;
  summary: string | null;
  fullSummaryPath?: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  turnCount: number;
  changedFilesCount: number;
  changedFiles: ChangedFile[];
  pendingApprovals: PendingApproval[];
  recentEvents: TimelineEvent[];
  tokenUsage?: TokenUsageSummary;
  resumable?: boolean;
}

export interface TaskDiffResult {
  taskId: string;
  cwd: string;
  repoRoot?: string;
  isGitRepo: boolean;
  scope?: "task" | "workspace";
  baseRef?: string;
  workspaceChangedFilesCount?: number;
  files: ChangedFile[];
  diff: string;
  truncated: boolean;
}

export function isTaskActive(status: TaskStatus): boolean {
  return (
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}
