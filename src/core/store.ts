import fs from "node:fs";
import path from "node:path";
import { truncateCodePoints } from "./runtimeModes.js";
import { formatHeadTailPreview } from "./worktree.js";
import type {
  ChangedFile,
  TaskRecord,
  TaskStatus,
  TaskSummaryView,
  TimelineEvent,
  TimelineEventKind,
  WorkState,
} from "./types.js";
import { isActiveStatus, isSafeTaskId, isTerminalStatus } from "./types.js";

const MAX_TIMELINE_EVENTS = 250;
const MAX_DETAIL_CHARS = 4000;
const MAX_MESSAGE_DETAIL_CHARS = 200_000;
const MAX_SUMMARY_BYTES = 16384;
const MAX_RECENT_EVENT_DETAIL_CHARS = 240;
const MAX_RECENT_EVENT_COMMAND_CHARS = 200;
const DELTA_FLUSH_MS = 150;

const LOW_PRIORITY_EVICTION_KINDS = new Set<TimelineEventKind>([
  "command",
  "reasoning",
  "mcp_tool",
  "file_change",
  "web_search",
  "subagent",
  "compaction",
]);

interface StoreIndex {
  clientRequestMap: Record<string, string>;
  taskOrder: string[];
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

const WIN_RENAME_RETRY_WAIT =
  typeof SharedArrayBuffer !== "undefined" ? new Int32Array(new SharedArrayBuffer(4)) : null;

export function renameFileAtomic(tmpPath: string, targetPath: string): void {
  const maxAttempts = process.platform === "win32" ? 5 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      const retryable =
        process.platform === "win32" &&
        attempt < maxAttempts &&
        (code === "EPERM" || code === "EBUSY");
      if (!retryable) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup failure
        }
        throw err;
      }
      if (WIN_RENAME_RETRY_WAIT) {
        Atomics.wait(WIN_RENAME_RETRY_WAIT, 0, 0, 10 * attempt);
      }
    }
  }
}

export class TaskStore {
  readonly dataDir: string;
  private readonly tasksDir: string;
  private readonly indexPath: string;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly fileMtimes = new Map<string, number>();
  private index: StoreIndex = { clientRequestMap: {}, taskOrder: [] };
  private readonly listeners = new Set<(task: TaskRecord) => void>();
  private readonly dirtyTaskIds = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private writeSeq = 0;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.tasksDir = path.join(this.dataDir, "tasks");
    this.indexPath = path.join(this.dataDir, "index.json");
    fs.mkdirSync(this.tasksDir, { recursive: true, mode: 0o700 });
    this.loadFromDisk();
  }

  onChange(listener: (task: TaskRecord) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(task: TaskRecord): void {
    for (const listener of this.listeners) {
      try {
        listener(task);
      } catch {
        // Ignore downstream listener errors
      }
    }
  }

  private loadTaskFile(taskPath: string): void {
    try {
      const stat = fs.statSync(taskPath);
      const taskId = path.basename(taskPath, ".json");
      if (this.fileMtimes.get(taskId) === stat.mtimeMs && this.tasks.has(taskId)) {
        return;
      }
      const record = JSON.parse(fs.readFileSync(taskPath, "utf8")) as TaskRecord;
      if (record && typeof record.taskId === "string") {
        this.tasks.set(record.taskId, record);
        this.fileMtimes.set(record.taskId, stat.mtimeMs);
        if (!this.index.taskOrder.includes(record.taskId)) {
          this.index.taskOrder.push(record.taskId);
        }
        if (record.clientRequestId) {
          this.index.clientRequestMap[record.clientRequestId] = record.taskId;
        }
      }
    } catch {
      // Skip corrupt or transiently disappearing task file
    }
  }

  private syncTaskFromDisk(taskId: string): void {
    if (!isSafeTaskId(taskId)) return;
    if (this.dirtyTaskIds.has(taskId)) return;
    const taskPath = path.join(this.tasksDir, `${taskId}.json`);
    if (!fs.existsSync(taskPath)) return;
    this.loadTaskFile(taskPath);
  }

  private syncAllTasksFromDisk(): void {
    if (!fs.existsSync(this.tasksDir)) return;
    for (const file of fs.readdirSync(this.tasksDir)) {
      if (!file.endsWith(".json")) continue;
      const taskId = file.slice(0, -".json".length);
      if (this.dirtyTaskIds.has(taskId)) continue;
      this.loadTaskFile(path.join(this.tasksDir, file));
    }
  }

  private loadFromDisk(): void {
    if (fs.existsSync(this.indexPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as Partial<StoreIndex>;
        this.index = {
          clientRequestMap: raw.clientRequestMap ?? {},
          taskOrder: Array.isArray(raw.taskOrder) ? raw.taskOrder : [],
        };
      } catch {
        this.index = { clientRequestMap: {}, taskOrder: [] };
      }
    }
    this.syncAllTasksFromDisk();
  }

  private writeTextAtomic(filePath: string, content: string): void {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${++this.writeSeq}`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    renameFileAtomic(tmp, filePath);
  }

  private writeJsonAtomic(filePath: string, payload: unknown): void {
    this.writeTextAtomic(filePath, JSON.stringify(payload, null, 2));
  }

  private summaryOverflowPath(taskId: string): string {
    return path.join(this.tasksDir, `${taskId}.summary.md`);
  }

  private persistTask(task: TaskRecord): void {
    if (!isSafeTaskId(task.taskId)) {
      throw new Error(`invalid_task_id: Invalid taskId "${task.taskId}".`);
    }
    const taskPath = path.join(this.tasksDir, `${task.taskId}.json`);
    this.writeJsonAtomic(taskPath, task);
    try {
      this.fileMtimes.set(task.taskId, fs.statSync(taskPath).mtimeMs);
    } catch {
      // Ignore stat error after rename
    }
  }

  private persistIndex(removedTaskId?: string): void {
    if (fs.existsSync(this.indexPath)) {
      try {
        const disk = JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as Partial<StoreIndex>;
        if (disk.clientRequestMap) {
          this.index.clientRequestMap = {
            ...disk.clientRequestMap,
            ...this.index.clientRequestMap,
          };
        }
        if (Array.isArray(disk.taskOrder)) {
          for (const id of disk.taskOrder) {
            if (id !== removedTaskId && !this.index.taskOrder.includes(id)) {
              this.index.taskOrder.push(id);
            }
          }
        }
      } catch {
        // Ignore unreadable on-disk index
      }
    }
    if (removedTaskId) {
      this.index.taskOrder = this.index.taskOrder.filter((id) => id !== removedTaskId);
      for (const [reqId, mappedId] of Object.entries(this.index.clientRequestMap)) {
        if (mappedId === removedTaskId) {
          delete this.index.clientRequestMap[reqId];
        }
      }
    }
    this.writeJsonAtomic(this.indexPath, this.index);
  }

  findByClientRequestId(clientRequestId: string): TaskRecord | undefined {
    let taskId = this.index.clientRequestMap[clientRequestId];
    if (!taskId) {
      this.syncAllTasksFromDisk();
      taskId = this.index.clientRequestMap[clientRequestId];
    } else {
      this.syncTaskFromDisk(taskId);
    }
    return taskId ? this.tasks.get(taskId) : undefined;
  }

  get(taskId: string): TaskRecord | undefined {
    if (!isSafeTaskId(taskId)) return undefined;
    this.syncTaskFromDisk(taskId);
    return this.tasks.get(taskId);
  }

  list(filter?: { status?: TaskStatus; limit?: number }): TaskRecord[] {
    this.syncAllTasksFromDisk();
    const ordered = this.index.taskOrder
      .map((id) => this.tasks.get(id))
      .filter((t): t is TaskRecord => Boolean(t))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const filtered = filter?.status ? ordered.filter((t) => t.status === filter.status) : ordered;
    return filter?.limit ? filtered.slice(0, filter.limit) : filtered;
  }

  create(record: TaskRecord): TaskRecord {
    if (!isSafeTaskId(record.taskId)) {
      throw new Error(`invalid_task_id: Invalid taskId "${record.taskId}".`);
    }
    const storedRecord: TaskRecord = {
      ...record,
      ownerPid: record.ownerPid ?? process.pid,
    };
    this.tasks.set(storedRecord.taskId, storedRecord);
    if (!this.index.taskOrder.includes(storedRecord.taskId)) {
      this.index.taskOrder.unshift(storedRecord.taskId);
    }
    if (storedRecord.clientRequestId) {
      this.index.clientRequestMap[storedRecord.clientRequestId] = storedRecord.taskId;
    }
    this.persistTask(storedRecord);
    this.persistIndex();
    this.emit(storedRecord);
    return storedRecord;
  }

  remove(taskId: string): boolean {
    if (!isSafeTaskId(taskId)) return false;
    const existed = this.tasks.delete(taskId);
    this.fileMtimes.delete(taskId);
    if (!existed) return false;
    this.dirtyTaskIds.delete(taskId);
    const taskPath = path.join(this.tasksDir, `${taskId}.json`);
    fs.rmSync(taskPath, { force: true });
    fs.rmSync(this.summaryOverflowPath(taskId), { force: true });
    this.persistIndex(taskId);
    return true;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushPending();
    }, DELTA_FLUSH_MS);
    this.flushTimer.unref?.();
  }

  flushPending(): number {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    let flushed = 0;
    for (const taskId of this.dirtyTaskIds) {
      const task = this.tasks.get(taskId);
      if (task) {
        this.persistTask(task);
        flushed++;
      }
    }
    this.dirtyTaskIds.clear();
    return flushed;
  }

  update(
    taskId: string,
    mutator: (task: TaskRecord) => void,
    options?: { persistImmediate?: boolean; notifyBus?: boolean },
  ): TaskRecord | undefined {
    if (!isSafeTaskId(taskId)) return undefined;
    const existing = this.tasks.get(taskId);
    if (!existing) return undefined;
    const prevSummary = existing.summary;
    mutator(existing);
    existing.updatedAt = new Date().toISOString();
    existing.workState = computeWorkState(existing);
    if (existing.summary !== prevSummary) {
      if (existing.summary === null) {
        existing.fullSummaryPath = null;
      } else if (Buffer.byteLength(existing.summary, "utf8") > MAX_SUMMARY_BYTES) {
        const overflowPath = this.summaryOverflowPath(taskId);
        this.writeTextAtomic(overflowPath, existing.summary);
        existing.fullSummaryPath = overflowPath;
        const notice = `\n\n...[truncated for inline view; full summary saved at ${overflowPath}]...\n\n`;
        existing.summary = formatHeadTailPreview(
          existing.summary,
          MAX_SUMMARY_BYTES,
          notice,
        ).text;
      } else {
        existing.fullSummaryPath = null;
      }
    }
    const persistImmediate = options?.persistImmediate ?? true;
    const notifyBus = options?.notifyBus ?? true;
    if (persistImmediate) {
      this.dirtyTaskIds.delete(taskId);
      this.persistTask(existing);
    } else {
      this.dirtyTaskIds.add(taskId);
      this.scheduleFlush();
    }
    if (notifyBus) {
      this.emit(existing);
    }
    return existing;
  }

  upsertTimelineEvent(
    taskId: string,
    incoming: Omit<TimelineEvent, "seq">,
    options?: { isDelta?: boolean },
  ): TaskRecord | undefined {
    const isDelta = Boolean(options?.isDelta);
    return this.update(
      taskId,
      (task) => {
        const idx = task.timeline.findIndex((item) => item.id === incoming.id);
        if (idx >= 0) {
          const current = task.timeline[idx]!;
          let nextDetail = incoming.detail;
          if (isDelta && incoming.detail !== undefined) {
            nextDetail = (current.detail ?? "") + incoming.detail;
          } else if (incoming.detail === undefined) {
            nextDetail = current.detail;
          }
          task.timeline[idx] = {
            ...current,
            ...incoming,
            title: isDelta ? current.title || incoming.title : incoming.title,
            seq: current.seq,
            detail: truncateDetail(nextDetail, incoming.kind),
            files: incoming.files ?? current.files,
          };
        } else {
          const nextSeq = (task.timeline.at(-1)?.seq ?? 0) + 1;
          task.timeline.push({
            ...incoming,
            seq: nextSeq,
            detail: truncateDetail(incoming.detail, incoming.kind),
          });
          while (task.timeline.length > MAX_TIMELINE_EVENTS) {
            const evictIdx = task.timeline.findIndex((ev) => LOW_PRIORITY_EVICTION_KINDS.has(ev.kind));
            task.timeline.splice(evictIdx >= 0 ? evictIdx : 0, 1);
          }
        }
      },
      { persistImmediate: !isDelta, notifyBus: !isDelta },
    );
  }

  mergeChangedFiles(taskId: string, files: ChangedFile[]): TaskRecord | undefined {
    if (files.length === 0) return this.get(taskId);
    return this.update(taskId, (task) => {
      mergeFileLists(task.changedFiles, files);
    });
  }

  addTouchedFiles(taskId: string, filePaths: string[]): TaskRecord | undefined {
    if (filePaths.length === 0) return this.get(taskId);
    return this.update(taskId, (task) => {
      const existing = new Set(task.touchedFiles ?? []);
      for (const p of filePaths) {
        if (p.trim()) existing.add(p.trim());
      }
      task.touchedFiles = Array.from(existing);
    });
  }

  /**
   * Reconciles tasks left in an active state from a previous server process that exited.
   * Since provider child processes do not survive an MCP server restart, orphaned tasks are
   * moved cleanly to `interrupted` and can still be resumed via `task_followup`.
   */
  reconcileStaleTasks(): number {
    this.syncAllTasksFromDisk();
    const now = new Date().toISOString();
    let count = 0;
    for (const task of this.tasks.values()) {
      if (!isActiveStatus(task.status)) continue;
      if (task.ownerPid !== undefined && task.ownerPid !== process.pid && isPidAlive(task.ownerPid)) {
        continue;
      }
      count++;
      this.update(task.taskId, (t) => {
        t.status = "interrupted";
        t.completedAt = now;
        if (!t.error) {
          t.error =
            "MCP server restarted while task was in progress. Use Follow up to continue this thread.";
        }
        for (const approval of t.pendingApprovals) {
          if (!approval.resolvedDecision) {
            approval.resolvedDecision = "cancel";
            approval.resolvedAt = now;
          }
        }
        for (const ev of t.timeline) {
          if (ev.status === "in_progress") {
            ev.status = "failed";
          }
        }
      });
      this.upsertTimelineEvent(task.taskId, {
        id: `reconcile-${Date.now()}-${task.taskId}`,
        timestamp: now,
        kind: "status",
        title: "Interrupted by server restart",
        detail: "Provider session disconnected when MCP server exited. Use Follow up to resume.",
        status: "failed",
      });
    }
    return count;
  }

  toSummaryView(
    task: TaskRecord,
    extras?: { next?: string; watchCommand?: string; recentLimit?: number },
  ): TaskSummaryView {
    const recentLimit = extras?.recentLimit ?? 8;
    const recentEvents = task.timeline.slice(-recentLimit).map((event) => {
      const nextDetail =
        event.detail && event.detail.length > MAX_RECENT_EVENT_DETAIL_CHARS
          ? `${truncateCodePoints(event.detail, MAX_RECENT_EVENT_DETAIL_CHARS)}...`
          : event.detail;
      const nextCommand =
        event.command && event.command.length > MAX_RECENT_EVENT_COMMAND_CHARS
          ? `${truncateCodePoints(event.command, MAX_RECENT_EVENT_COMMAND_CHARS)}...`
          : event.command;
      if (nextDetail === event.detail && nextCommand === event.command) {
        return event;
      }
      return {
        ...event,
        ...(nextDetail !== undefined ? { detail: nextDetail } : {}),
        ...(nextCommand !== undefined ? { command: nextCommand } : {}),
      };
    });
    return {
      taskId: task.taskId,
      parentTaskId: task.parentTaskId,
      provider: task.provider,
      title: task.title,
      role: task.role,
      cwd: task.cwd,
      executionCwd: task.executionCwd,
      isolation: task.isolation,
      worktreeApplied: Boolean(task.worktree?.appliedAt),
      worktreeDiscarded: Boolean(task.worktree?.discardedAt),
      ...(task.worktree?.parentDirtyFilesCount && task.worktree.parentDirtyFilesCount > 0
        ? {
            worktreeParentDirtyWarning: `Parent workspace had ${task.worktree.parentDirtyFilesCount} uncommitted file(s) not included in this HEAD-based worktree. Use isolation:"shared" if reviewing uncommitted local edits.`,
          }
        : {}),
      model: task.model,
      executedModel: task.executedModel,
      reasoningEffort: task.reasoningEffort,
      ...(task.modelOptions ? { modelOptions: task.modelOptions } : {}),
      runtimeMode: task.runtimeMode,
      interactionMode: task.interactionMode,
      status: task.status,
      workState: task.workState,
      summary: task.summary,
      ...(task.fullSummaryPath ? { fullSummaryPath: task.fullSummaryPath } : {}),
      error: task.error,
      createdAt: task.createdAt,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
      updatedAt: task.updatedAt,
      turnCount: task.turnCount,
      changedFilesCount: task.changedFiles.length,
      changedFiles: task.changedFiles.slice(0, 50),
      pendingApprovals: task.pendingApprovals.filter((a) => !a.resolvedDecision),
      recentEvents,
      tokenUsage: task.tokenUsage,
      resumable: Boolean(task.providerThreadId),
      ...(extras?.next ? { next: extras.next } : {}),
      ...(extras?.watchCommand ? { watchCommand: extras.watchCommand } : {}),
    };
  }
}

export function mergeFileLists(target: ChangedFile[], incoming: ChangedFile[]): void {
  const byPath = new Map(target.map((f) => [f.path, f]));
  for (const file of incoming) {
    const prev = byPath.get(file.path);
    byPath.set(file.path, {
      path: file.path,
      kind: file.kind !== "unknown" ? file.kind : prev?.kind ?? "unknown",
      additions: file.additions ?? prev?.additions,
      deletions: file.deletions ?? prev?.deletions,
    });
  }
  target.splice(0, target.length, ...byPath.values());
}

export function computeWorkState(task: TaskRecord): WorkState {
  if (task.pendingApprovals.some((a) => !a.resolvedDecision)) {
    return "waiting_for_approval";
  }
  if (isTerminalStatus(task.status)) {
    return "result_available";
  }
  return "working";
}

function truncateDetail(detail: string | undefined, kind?: TimelineEventKind): string | undefined {
  if (detail === undefined) return undefined;
  const limit =
    kind && LOW_PRIORITY_EVICTION_KINDS.has(kind) ? MAX_DETAIL_CHARS : MAX_MESSAGE_DETAIL_CHARS;
  if (detail.length <= limit) return detail;
  return `${truncateCodePoints(detail, limit)}\n...[truncated ${detail.length - limit} chars]`;
}
