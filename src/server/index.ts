import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { CodexAdapter } from "../adapters/codex/CodexAdapter.js";
import { LocalEventBus } from "../core/eventBus.js";
import { Orchestrator } from "../core/orchestrator.js";
import { TaskStore } from "../core/store.js";
import type { ModelOptionValues, TaskDiffResult, TaskStatus, TaskSummaryView } from "../core/types.js";
import { formatHeadTailPreview } from "../core/worktree.js";

export const APP_RESOURCE_URI = "ui://antigravity-delegate/app.html";

export interface DelegateMcpServerOptions {
  orchestrator: Orchestrator;
  loadAppHtml: () => Promise<string>;
}

function parseJsonStringIfNeeded(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

const RoleSchema = z.enum(["implementation", "research", "review", "design", "test", "general"]);
const RuntimeModeCeilingSchema = z.enum([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
const RuntimeModeSchema = z.enum([
  "inherit",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
const InteractionModeSchema = z.enum(["inherit", "plan", "default"]);
const IsolationSchema = z.enum(["shared", "worktree"]);
const ReasoningEffortSchema = z.string().min(1).max(64);
const ModelOptionsSchema = z.preprocess(
  parseJsonStringIfNeeded,
  z.record(z.union([z.string(), z.boolean()])),
);
const TargetSchema = z.preprocess(
  parseJsonStringIfNeeded,
  z.object({
    provider: z.string().optional(),
    model: z.string().optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    modelOptions: ModelOptionsSchema.optional(),
  }),
);
const PathsSchema = z.preprocess(
  parseJsonStringIfNeeded,
  z.array(z.string().min(1)).max(50),
);
const ApprovalDecisionSchema = z.enum(["accept", "acceptForSession", "decline", "cancel"]);
const TaskStatusSchema = z.enum([
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const MAX_TEXT_SUMMARY_CHANGED_FILES = 20;
const MAX_TEXT_SUMMARY_BYTES = 16_384;

function formatTaskTextSummary(task: TaskSummaryView): string {
  const model = task.executedModel ?? task.model;
  const compact: Record<string, unknown> = {
    taskId: task.taskId,
    title: task.title,
    role: task.role,
    status: task.status,
    workState: task.workState,
    turnCount: task.turnCount,
    isolation: task.isolation,
    model,
    reasoningEffort: task.reasoningEffort,
    runtimeMode: task.runtimeMode,
    interactionMode: task.interactionMode,
    changedFilesCount: task.changedFilesCount,
  };
  if (task.watchCommand) compact.watchCommand = task.watchCommand;
  if (task.next) compact.next = task.next;
  if (task.worktreeParentDirtyWarning) {
    compact.worktreeParentDirtyWarning = task.worktreeParentDirtyWarning;
  }
  if (task.changedFiles.length > 0) {
    compact.changedFiles = task.changedFiles
      .slice(0, MAX_TEXT_SUMMARY_CHANGED_FILES)
      .map((f) => ({ path: f.path, kind: f.kind }));
    if (task.changedFilesCount > MAX_TEXT_SUMMARY_CHANGED_FILES) {
      compact.changedFilesTruncated = true;
    }
  }
  if (task.pendingApprovals.length > 0) {
    compact.pendingApprovals = task.pendingApprovals;
  }
  if (task.fullSummaryPath) {
    compact.fullSummaryPath = task.fullSummaryPath;
  }
  if (task.summary !== null) {
    const notice = `\n\n...[truncated for inline view; ${
      task.fullSummaryPath
        ? `read full summary at ${task.fullSummaryPath}`
        : "use task_read to inspect full response"
    }]...\n\n`;
    const preview = formatHeadTailPreview(task.summary, MAX_TEXT_SUMMARY_BYTES, notice);
    compact.summary = preview.text;
    if (preview.truncated || Boolean(task.fullSummaryPath)) {
      compact.summaryTruncated = true;
    }
  }
  if (task.error !== null) compact.error = task.error;
  return JSON.stringify(compact, null, 2);
}

const MAX_DIFF_TEXT_FILES = 50;

function formatDiffTextSummary(diff: TaskDiffResult): string {
  const headerParts = [
    `scope: ${diff.scope ?? "task"}`,
    `isGitRepo: ${diff.isGitRepo}`,
    `files: ${diff.files.length}`,
    ...(diff.workspaceChangedFilesCount !== undefined
      ? [`workspaceChangedFilesCount: ${diff.workspaceChangedFilesCount}`]
      : []),
    `truncated: ${diff.truncated}`,
  ];
  const lines = [headerParts.join(" | ")];
  if (diff.files.length > 0) {
    lines.push("Changed files:");
    for (const file of diff.files.slice(0, MAX_DIFF_TEXT_FILES)) {
      const stats =
        file.additions !== undefined || file.deletions !== undefined
          ? ` (+${file.additions ?? 0}/-${file.deletions ?? 0})`
          : "";
      lines.push(`- ${file.kind}: ${file.path}${stats}`);
    }
    if (diff.files.length > MAX_DIFF_TEXT_FILES) {
      lines.push(`... and ${diff.files.length - MAX_DIFF_TEXT_FILES} more file(s)`);
    }
  }
  lines.push("", diff.diff || "(no diff)");
  return lines.join("\n");
}

function jsonToolResult(structuredContent: Record<string, unknown>, textSummary?: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: textSummary ?? JSON.stringify(structuredContent, null, 2),
      },
    ],
    structuredContent,
  };
}

function errorToolResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function createDelegateMcpServer(options: DelegateMcpServerOptions): McpServer {
  const { orchestrator, loadAppHtml } = options;

  const server = new McpServer({
    name: "antigravity-delegate",
    version: "0.1.0",
  });

  registerAppResource(
    server,
    "Antigravity Delegate UI",
    APP_RESOURCE_URI,
    {
      description: "Interactive task card, lineage sidebar, timeline, diff, and approval UI",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: APP_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: await loadAppHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    }),
  );

  // 1. Model-visible tools (mirroring T3 Code orchestrator/tools.ts)
  server.registerTool(
    "orchestrator_capabilities",
    {
      title: "Get orchestration capabilities",
      description:
        "List available providers, models, reasoning efforts, auth readiness, and supported runtime modes before calling delegate_task.",
      inputSchema: {
        provider: z.string().optional(),
        search: z.string().optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (args) => {
      try {
        const result = await orchestrator.getCapabilities({
          provider: args.provider,
          search: args.search,
        });
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "delegate_task",
    {
      title: "Delegate a child task",
      description:
        "Start a bounded child agent task (no parent chat history). Defaults to mode:'async' and uses panel-configured provider/model/option defaults—omit target unless explicitly overriding defaults. review/research run in a read-only plan sandbox; pass runtimeMode:'approval-required' only when supervising commands; 'full-access' requires the user to raise Access Ceiling in the Delegate panel.",
      inputSchema: {
        task: z.string().min(1).max(120_000),
        cwd: z.string().min(1),
        title: z.string().min(1).max(200).optional(),
        role: RoleSchema.optional(),
        target: TargetSchema.optional(),
        isolation: IsolationSchema.optional(),
        mode: z.enum(["async", "wait"]).optional(),
        timeoutMs: z.number().min(1_000).max(45_000).optional(),
        runtimeMode: RuntimeModeSchema.optional(),
        interactionMode: InteractionModeSchema.optional(),
        clientRequestId: z.string().min(1).max(256).optional(),
        parentTaskId: z.string().optional(),
      },
      annotations: {
        destructiveHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args) => {
      try {
        const result = await orchestrator.delegateTask({
          task: args.task,
          cwd: args.cwd,
          title: args.title,
          role: args.role,
          provider: args.target?.provider,
          model: args.target?.model,
          reasoningEffort: args.target?.reasoningEffort,
          modelOptions: args.target?.modelOptions as ModelOptionValues | undefined,
          isolation: args.isolation,
          mode: args.mode,
          timeoutMs: args.timeoutMs,
          runtimeMode: args.runtimeMode,
          interactionMode: args.interactionMode,
          clientRequestId: args.clientRequestId,
          parentTaskId: args.parentTaskId,
        });
        return jsonToolResult({ task: result, viewMode: "inline" }, formatTaskTextSummary(result));
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "task_status",
    {
      title: "Get delegated task status",
      description:
        "Read status, workState, pending approvals, changed files, and summary for one delegated task.",
      inputSchema: {
        taskId: z.string().min(1),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args) => {
      try {
        const task = orchestrator.getTaskStatus(args.taskId);
        return jsonToolResult({ task, viewMode: "inline" }, formatTaskTextSummary(task));
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "task_cancel",
    {
      title: "Cancel delegated task",
      description: "Interrupt and cancel a running or waiting delegated task by taskId.",
      inputSchema: {
        taskId: z.string().min(1),
      },
      annotations: {
        destructiveHint: true,
      },
    },
    async (args) => {
      try {
        const task = await orchestrator.cancelTask(args.taskId);
        return jsonToolResult({ task }, formatTaskTextSummary(task));
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "task_read",
    {
      title: "Read delegated task timeline",
      description:
        "Read delegated task timeline with UTF-8 byte budget. Defaults to view:'messages' (conversations/status/errors); use view:'activity' for commands/tools, or itemId+textOffset to read truncated items.",
      inputSchema: {
        taskId: z.string().min(1),
        view: z.enum(["messages", "activity"]).optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        maxCharsPerItem: z.number().int().min(100).max(8_000).optional(),
        itemId: z.string().min(1).optional(),
        textOffset: z.number().int().min(0).optional(),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async (args) => {
      try {
        const res = orchestrator.readTaskForModel(args.taskId, {
          view: args.view,
          offset: args.offset,
          limit: args.limit,
          maxCharsPerItem: args.maxCharsPerItem,
          itemId: args.itemId,
          textOffset: args.textOffset,
        });
        return jsonToolResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    "task_diff",
    {
      title: "Read delegated task diff",
      description:
        "Inspect bounded unified git diff and changed files for a delegated task (supports scope:'task'|'workspace' and paths filter for context efficiency).",
      inputSchema: {
        taskId: z.string().min(1),
        scope: z.enum(["task", "workspace"]).optional(),
        paths: PathsSchema.optional(),
        maxBytes: z.number().int().min(1024).max(131_072).optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (args) => {
      try {
        const diff = await orchestrator.getTaskDiff(args.taskId, {
          scope: args.scope,
          paths: args.paths,
          maxBytes: args.maxBytes ?? 16_384,
        });
        return jsonToolResult(
          diff as unknown as Record<string, unknown>,
          formatDiffTextSummary(diff),
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "task_followup",
    {
      title: "Follow up on a delegated task",
      description:
        "Send a follow-up `prompt` onto a finished/interrupted delegated thread, or steer an active running turn with delivery:'steer' (default 'auto' steers when running and starts a new turn when settled).",
      inputSchema: {
        taskId: z.string().min(1),
        prompt: z.string().min(1).max(120_000),
        model: z.string().optional(),
        reasoningEffort: ReasoningEffortSchema.optional(),
        modelOptions: ModelOptionsSchema.optional(),
        delivery: z.enum(["auto", "turn", "steer"]).optional(),
        mode: z.enum(["async", "wait"]).optional(),
        timeoutMs: z.number().min(1_000).max(45_000).optional(),
      },
      annotations: {
        destructiveHint: true,
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args) => {
      try {
        const task = await orchestrator.followupTask(args.taskId, args.prompt, {
          model: args.model,
          reasoningEffort: args.reasoningEffort,
          modelOptions: args.modelOptions as ModelOptionValues | undefined,
          delivery: args.delivery,
          mode: args.mode,
          timeoutMs: args.timeoutMs,
        });
        return jsonToolResult({ task, viewMode: "inline" }, formatTaskTextSummary(task));
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "open_delegate_panel",
    {
      title: "Delegate",
      description:
        "Open or focus the persistent Antigravity Delegate side/global panel (lineage, timeline, diff, approvals) so live task progress stays visible while chat tool steps collapse.",
      inputSchema: {
        taskId: z.string().optional(),
        status: TaskStatusSchema.optional(),
      },
      annotations: {
        readOnlyHint: true,
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model", "app"],
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Delegate" },
            { type: "global", title: "Delegate" },
          ],
        },
      },
    },
    async (args) => {
      try {
        const tasks = orchestrator.listTasks({
          status: args?.status as TaskStatus | undefined,
          limit: 50,
        });
        const selectedTask = args?.taskId
          ? orchestrator.getTaskStatus(args.taskId)
          : tasks[0] ?? null;
        return jsonToolResult(
          {
            viewMode: "panel",
            tasks,
            task: selectedTask,
            settings: orchestrator.getSettings(),
          },
          `Opened Delegate panel (${tasks.length} task(s)).`,
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 2. App-only tools (visibility: ["app"] — hidden from model)
  const appOnlyMeta = {
    ui: {
      resourceUri: APP_RESOURCE_URI,
      visibility: ["app" as const],
    },
  };

  registerAppTool(
    server,
    "app_list_tasks",
    {
      title: "List tasks (app)",
      description: "App-only tool to list delegated tasks for lineage view.",
      inputSchema: {
        status: TaskStatusSchema.optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const tasks = orchestrator.listTasks({
          status: args?.status as TaskStatus | undefined,
          limit: args?.limit ?? 50,
        });
        return jsonToolResult({ tasks }, `Listed ${tasks.length} task(s).`);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_get_task",
    {
      title: "Get task detail (app)",
      description: "App-only tool to poll live task state and timeline.",
      inputSchema: {
        taskId: z.string().min(1),
        limit: z.number().int().min(1).max(200).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const detail = orchestrator.readTask(args.taskId, { limit: args.limit ?? 120 });
        return jsonToolResult(
          detail as unknown as Record<string, unknown>,
          `Task ${detail.task.taskId} (${detail.task.status}, ${detail.timeline.length} event(s)).`,
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_get_diff",
    {
      title: "Get task diff (app)",
      description: "App-only tool to compute unified git diff for a task.",
      inputSchema: {
        taskId: z.string().min(1),
        scope: z.enum(["task", "workspace"]).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const diff = await orchestrator.getTaskDiff(args.taskId, { scope: args.scope });
        return jsonToolResult(
          diff as unknown as Record<string, unknown>,
          `Diff for ${args.taskId}: ${diff.files.length} file(s).`,
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_respond_approval",
    {
      title: "Respond to approval (app)",
      description: "App-only tool to approve or decline a pending Codex execution/file request.",
      inputSchema: {
        taskId: z.string().min(1),
        approvalId: z.string().min(1),
        decision: ApprovalDecisionSchema,
        answers: z.record(z.array(z.string())).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const task = await orchestrator.respondApproval(
          args.taskId,
          args.approvalId,
          args.decision,
          args.answers,
        );
        return jsonToolResult(
          { task },
          `Approval ${args.approvalId}: ${args.decision}.`,
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_followup_task",
    {
      title: "Follow up task (app)",
      description: "App-only tool to send a follow-up turn or steer an active task from the UI.",
      inputSchema: {
        taskId: z.string().min(1),
        prompt: z.string().min(1).max(120_000),
        model: z.string().optional(),
        reasoningEffort: ReasoningEffortSchema.optional(),
        modelOptions: ModelOptionsSchema.optional(),
        delivery: z.enum(["auto", "turn", "steer"]).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const task = await orchestrator.followupTask(args.taskId, args.prompt, {
          model: args.model,
          reasoningEffort: args.reasoningEffort,
          modelOptions: args.modelOptions as ModelOptionValues | undefined,
          delivery: args.delivery,
        });
        return jsonToolResult(
          { task },
          `Follow-up on ${task.taskId}: ${task.status}.`,
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_get_capabilities",
    {
      title: "Get capabilities (app)",
      description: "App-only tool to load provider models, options, and resolved defaults.",
      inputSchema: {
        provider: z.string().optional(),
        refresh: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const caps = await orchestrator.getCapabilities({
          provider: args?.provider,
          refresh: args?.refresh,
        });
        return jsonToolResult(
          caps as unknown as Record<string, unknown>,
          `Loaded capabilities for ${caps.providers.length} provider(s).`,
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_get_settings",
    {
      title: "Get settings (app)",
      description: "App-only tool to read saved Delegate default provider/model settings.",
      inputSchema: {},
      _meta: appOnlyMeta,
    },
    async () => {
      try {
        return jsonToolResult({ settings: orchestrator.getSettings() });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_update_settings",
    {
      title: "Update settings (app)",
      description: "App-only tool to persist default executor model and options from the Delegate panel.",
      inputSchema: {
        defaultProvider: z.string().min(1).optional(),
        runtimeModeCeiling: RuntimeModeCeilingSchema.optional(),
        provider: z.string().min(1).optional(),
        model: z.string().min(1).nullable().optional(),
        options: ModelOptionsSchema.optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const updated = await orchestrator.updateSettings({
          defaultProvider: args.defaultProvider,
          runtimeModeCeiling: args.runtimeModeCeiling,
          provider: args.provider,
          model: args.model,
          options: args.options as ModelOptionValues | undefined,
        });
        return jsonToolResult(updated as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_cancel_task",
    {
      title: "Cancel task (app)",
      description: "App-only tool to cancel an active task from the UI.",
      inputSchema: {
        taskId: z.string().min(1),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const task = await orchestrator.cancelTask(args.taskId);
        return jsonToolResult({ task }, `Cancelled ${task.taskId}: ${task.status}.`);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_apply_worktree",
    {
      title: "Apply worktree changes (app)",
      description: "App-only tool to apply isolated worktree changes into parent workspace.",
      inputSchema: {
        taskId: z.string().min(1),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const res = await orchestrator.applyWorktree(args.taskId);
        return jsonToolResult(
          res as unknown as Record<string, unknown>,
          `Applied ${res.appliedFiles} file(s) from worktree for ${args.taskId}.`,
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_discard_worktree",
    {
      title: "Discard worktree (app)",
      description: "App-only tool to remove an isolated worktree.",
      inputSchema: {
        taskId: z.string().min(1),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const task = await orchestrator.discardWorktree(args.taskId);
        return jsonToolResult({ task }, `Discarded worktree for ${args.taskId}.`);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  return server;
}

function parseServerCliArgs(argv: string[]): { dataDir: string } {
  let dataDir =
    process.env.ANTIGRAVITY_DELEGATE_DATA_DIR ||
    path.join(os.homedir(), ".antigravity-delegate");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i]!;
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    }
  }
  return { dataDir: path.resolve(dataDir) };
}

async function main(): Promise<void> {
  const { dataDir } = parseServerCliArgs(process.argv.slice(2));
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const waitScriptCandidate =
    process.env.ANTIGRAVITY_DELEGATE_WAIT_BIN || path.join(selfDir, "delegate-wait.mjs");
  const waitScriptPath = fs.existsSync(waitScriptCandidate) ? waitScriptCandidate : undefined;

  const store = new TaskStore(dataDir);
  const eventBus = new LocalEventBus(dataDir);
  await eventBus.start();

  const orchestrator = new Orchestrator({
    store,
    eventBus,
    waitScriptPath,
  });
  const codexAdapter = new CodexAdapter();
  orchestrator.registerAdapter(codexAdapter);

  const loadAppHtml = async (): Promise<string> => {
    const htmlPath =
      process.env.ANTIGRAVITY_DELEGATE_APP_HTML ||
      path.resolve(selfDir, "../ui/app.html");
    if (!fs.existsSync(htmlPath)) {
      return "<!doctype html><html><body><p>antigravity-delegate UI bundle not found.</p></body></html>";
    }
    return fs.readFileSync(htmlPath, "utf8");
  };

  const mcpServer = createDelegateMcpServer({ orchestrator, loadAppHtml });
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await codexAdapter.dispose();
      await orchestrator.waitForPendingFinalizations(1_500);
      store.flushPending();
      await eventBus.close();
    } finally {
      process.exit(0);
    }
  };
  transport.onclose = () => void shutdown();
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function isEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(argv1);
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(argv1);
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  }
}

if (isEntrypoint()) {
  main().catch((err) => {
    console.error("antigravity-delegate server error:", err);
    process.exit(1);
  });
}
