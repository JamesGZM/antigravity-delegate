export type TaskStatus =
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type TerminalTaskStatus = "completed" | "failed" | "cancelled" | "interrupted";

export type WorkState = "working" | "waiting_for_approval" | "result_available";

export type TaskRole =
  | "implementation"
  | "research"
  | "review"
  | "design"
  | "test"
  | "general";

export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export type InteractionMode = "plan" | "default";

export type IsolationMode = "shared" | "worktree";

export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export type ReasoningEffort = string;

export const SAFE_TASK_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function isSafeTaskId(taskId: string): boolean {
  return SAFE_TASK_ID_RE.test(taskId);
}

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

export type ModelOptionValues = Record<string, string | boolean>;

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

export type TaskDiffScope = "task" | "workspace";

export interface TaskDiffOptions {
  scope?: TaskDiffScope;
  paths?: string[];
  maxBytes?: number;
}

export type FollowupDeliveryMode = "auto" | "turn" | "steer";

export type TimelineEventKind =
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
  kind: TimelineEventKind;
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
  resolvedAt?: string;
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

export interface WorktreeInfo {
  enabled: boolean;
  parentCwd: string;
  worktreePath: string;
  baseCommit?: string;
  parentDirtyFilesCount?: number;
  appliedAt?: string;
  discardedAt?: string;
}

export interface TaskRecord {
  taskId: string;
  ownerPid?: number;
  clientRequestId?: string;
  parentTaskId?: string;
  provider: string;
  providerThreadId: string | null;
  providerTurnId: string | null;
  title: string;
  role: TaskRole;
  prompt: string;
  cwd: string;
  executionCwd: string;
  repoRoot?: string;
  isolation: IsolationMode;
  worktree?: WorktreeInfo;
  model: string | null;
  executedModel: string | null;
  reasoningEffort: ReasoningEffort | null;
  modelOptions?: ModelOptionValues;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  status: TaskStatus;
  workState: WorkState;
  summary: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  turnCount: number;
  baselineDirtyFiles?: string[];
  touchedFiles?: string[];
  changedFiles: ChangedFile[];
  pendingApprovals: PendingApproval[];
  timeline: TimelineEvent[];
  fullSummaryPath?: string | null;
  tokenUsage?: TokenUsageSummary;
}

export interface TaskSummaryView {
  taskId: string;
  parentTaskId?: string;
  provider: string;
  title: string;
  role: TaskRole;
  cwd: string;
  executionCwd: string;
  isolation: IsolationMode;
  worktreeApplied?: boolean;
  worktreeDiscarded?: boolean;
  worktreeParentDirtyWarning?: string;
  model: string | null;
  executedModel: string | null;
  reasoningEffort: ReasoningEffort | null;
  modelOptions?: ModelOptionValues;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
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
  next?: string;
  watchCommand?: string;
  resumable?: boolean;
}

export type TaskReadView = "messages" | "activity";

export interface TaskReadModelOptions {
  view?: TaskReadView;
  offset?: number;
  limit?: number;
  maxCharsPerItem?: number;
  itemId?: string;
  textOffset?: number;
  maxBytes?: number;
}

export interface TaskReadModelItem {
  id: string;
  seq: number;
  timestamp: string;
  kind: TimelineEventKind;
  title: string;
  status?: "in_progress" | "completed" | "failed" | "declined";
  text: string;
  textTruncated: boolean;
  nextTextOffset: number | null;
  command?: string;
  exitCode?: number | null;
  filesCount?: number;
}

export interface ProviderModelInfo {
  id: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportedReasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  options: ProviderOptionDescriptor[];
}

export interface ProviderCapability {
  provider: string;
  displayName: string;
  available: boolean;
  authenticated: boolean;
  authMessage: string;
  cliVersion?: string;
  supportedRuntimeModes: RuntimeMode[];
  supportedInteractionModes: InteractionMode[];
  defaultModel: string | null;
  models: ProviderModelInfo[];
}

export interface DelegateTaskInput {
  task: string;
  title?: string;
  role?: TaskRole;
  cwd: string;
  provider?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  modelOptions?: ModelOptionValues;
  isolation?: IsolationMode;
  mode?: "async" | "wait";
  timeoutMs?: number;
  runtimeMode?: RuntimeMode | "inherit";
  interactionMode?: InteractionMode | "inherit";
  clientRequestId?: string;
  parentTaskId?: string;
}

export interface TaskDiffResult {
  taskId: string;
  cwd: string;
  repoRoot?: string;
  isGitRepo: boolean;
  scope?: TaskDiffScope;
  baseRef?: string;
  workspaceChangedFilesCount?: number;
  files: ChangedFile[];
  diff: string;
  truncated: boolean;
}

export function isTerminalStatus(status: TaskStatus): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

export function isActiveStatus(status: TaskStatus): boolean {
  return (
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}
