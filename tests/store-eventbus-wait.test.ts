import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { waitForTasks } from "../src/cli/delegate-wait.js";
import { LocalEventBus } from "../src/core/eventBus.js";
import { SettingsStore } from "../src/core/settings.js";
import { TaskStore } from "../src/core/store.js";
import type { TaskRecord } from "../src/core/types.js";

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: "task_test1",
    provider: "codex",
    providerThreadId: "thr_1",
    providerTurnId: "turn_1",
    title: "Test task",
    role: "general",
    prompt: "Do something",
    cwd: "/tmp",
    executionCwd: "/tmp",
    isolation: "shared",
    model: null,
    executedModel: null,
    reasoningEffort: null,
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    status: "running",
    workState: "working",
    summary: null,
    error: null,
    createdAt: now,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    turnCount: 1,
    changedFiles: [],
    pendingApprovals: [],
    timeline: [],
    ...overrides,
  };
}

describe("TaskStore, LocalEventBus, and delegate-wait", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists tasks atomically and indexes clientRequestId", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-store-"));
    tmpDirs.push(dir);

    const store = new TaskStore(dir);
    store.create(makeTask({ taskId: "task_a", clientRequestId: "req-1" }));
    store.update("task_a", (t) => {
      t.status = "completed";
      t.summary = "All done";
    });

    const reloaded = new TaskStore(dir);
    expect(reloaded.findByClientRequestId("req-1")?.taskId).toBe("task_a");
    expect(reloaded.get("task_a")?.summary).toBe("All done");
    expect(reloaded.get("task_a")?.workState).toBe("result_available");
  });

  it("wakes delegate-wait immediately over events.sock on completion or approval", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-bus-"));
    tmpDirs.push(dir);

    const store = new TaskStore(dir);
    const bus = new LocalEventBus(dir);
    await bus.start();
    store.onChange((t) => bus.publishTaskUpdate(t));

    try {
      if (process.platform === "win32") {
        expect(bus.socketPath).toMatch(/^\\\\\.\\pipe\\/);
        expect(fs.existsSync(bus.markerPath)).toBe(true);
      } else {
        const stat = fs.statSync(bus.socketPath);
        expect(stat.mode & 0o777).toBe(0o600);
      }

      store.create(makeTask({ taskId: "task_live" }));

      const waitPromise = waitForTasks({
        dataDir: dir,
        taskIds: ["task_live"],
        timeoutMs: 5_000,
      });

      setTimeout(() => {
        store.update("task_live", (t) => {
          t.pendingApprovals.push({
            approvalId: "apr_1",
            kind: "command",
            itemId: "item_1",
            turnId: "turn_1",
            title: "Run tests",
            command: "pnpm test",
            createdAt: new Date().toISOString(),
          });
          t.status = "waiting";
        });
      }, 60);

      const res = await waitPromise;
      expect(res.reason).toBe("approval_needed");
      expect(res.tasks[0]?.pendingApprovals).toHaveLength(1);
    } finally {
      await bus.close();
    }
  });

  it("returns immediately if task is already terminal", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-done-"));
    tmpDirs.push(dir);
    const store = new TaskStore(dir);
    store.create(
      makeTask({
        taskId: "task_done",
        status: "completed",
        workState: "result_available",
        summary: "Finished earlier",
      }),
    );

    const res = await waitForTasks({
      dataDir: dir,
      taskIds: ["task_done"],
      timeoutMs: 1_000,
    });
    expect(res.reason).toBe("all_settled");
    expect(res.tasks[0]?.summary).toBe("Finished earlier");
  });

  it("reconciles orphaned running/waiting tasks on restart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-reconcile-"));
    tmpDirs.push(dir);

    const store1 = new TaskStore(dir);
    store1.create(
      makeTask({
        taskId: "task_orphan",
        status: "waiting",
        workState: "waiting_for_approval",
        pendingApprovals: [
          {
            approvalId: "apr_orphan",
            kind: "command",
            itemId: "item_1",
            turnId: "turn_1",
            title: "Run cmd",
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    );

    const store2 = new TaskStore(dir);
    const reconciledCount = store2.reconcileStaleTasks();
    expect(reconciledCount).toBe(1);
    const reloaded = store2.get("task_orphan")!;
    expect(reloaded.status).toBe("interrupted");
    expect(reloaded.workState).toBe("result_available");
    expect(reloaded.pendingApprovals[0]?.resolvedDecision).toBe("cancel");
  });

  it("coalesces delta updates without spamming onChange and flushes cleanly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-delta-"));
    tmpDirs.push(dir);
    const store = new TaskStore(dir);
    let changeCount = 0;
    store.onChange(() => {
      changeCount++;
    });

    store.create(makeTask({ taskId: "task_delta" }));
    expect(changeCount).toBe(1);

    store.upsertTimelineEvent(
      "task_delta",
      {
        id: "item-msg_1",
        timestamp: new Date().toISOString(),
        kind: "message",
        title: "Assistant response",
        detail: "Hello ",
        status: "in_progress",
      },
      { isDelta: true },
    );
    store.upsertTimelineEvent(
      "task_delta",
      {
        id: "item-msg_1",
        timestamp: new Date().toISOString(),
        kind: "message",
        title: "Assistant response",
        detail: "World",
        status: "in_progress",
      },
      { isDelta: true },
    );

    // Deltas update in-memory state immediately without emitting bus changes per token
    expect(changeCount).toBe(1);
    expect(store.get("task_delta")?.timeline[0]?.detail).toBe("Hello World");

    // flushPending persists latest coalesced detail to disk immediately
    const flushed = store.flushPending();
    expect(flushed).toBe(1);
    const reloaded = new TaskStore(dir);
    expect(reloaded.get("task_delta")?.timeline[0]?.detail).toBe("Hello World");
  });

  it("reloads SettingsStore when settings.json is updated by another instance", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-settings-sync-"));
    tmpDirs.push(dir);

    const storeA = new SettingsStore(dir);
    const storeB = new SettingsStore(dir);

    storeA.update({
      provider: "codex",
      model: "gpt-6.2-sol",
      options: { reasoningEffort: "low" },
    });
    expect(storeB.get().providers.codex?.model).toBe("gpt-6.2-sol");

    // Simulate external update with distinct mtime even within same millisecond
    storeB.update({
      provider: "codex",
      model: "gpt-6.2-astra",
      options: { reasoningEffort: "ultra", serviceTier: "priority" },
    });
    const future = new Date(Date.now() + 2_000);
    fs.utimesSync(storeB.filePath, future, future);

    const latestA = storeA.get();
    expect(latestA.providers.codex?.model).toBe("gpt-6.2-astra");
    expect(latestA.providers.codex?.options).toEqual({
      reasoningEffort: "ultra",
      serviceTier: "priority",
    });
  });

  it("isolates per-PID event sockets, cleans dead-PID sockets, and wakes on live peer bus", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-multi-bus-"));
    tmpDirs.push(dir);

    const store = new TaskStore(dir);
    const liveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"]);
    const staleSock = path.join(dir, "events-999999999.sock");
    fs.writeFileSync(staleSock, "");

    const busA = new LocalEventBus(dir);
    const busB = new LocalEventBus(dir, { socketName: `events-${liveChild.pid}.sock` });
    await busA.start();
    await busB.start();

    try {
      expect(fs.existsSync(staleSock)).toBe(false);
      expect(fs.existsSync(busA.markerPath)).toBe(true);
      expect(fs.existsSync(busB.markerPath)).toBe(true);

      store.create(makeTask({ taskId: "task_win_b" }));
      const waitAutoDiscover = waitForTasks({
        dataDir: dir,
        taskIds: ["task_win_b"],
        timeoutMs: 5_000,
      });

      setTimeout(() => {
        store.update("task_win_b", (t) => {
          t.status = "completed";
          t.summary = "Woken via busB";
        });
        busB.publishTaskUpdate(store.get("task_win_b")!);
      }, 50);

      const res = await waitAutoDiscover;
      expect(res.reason).toBe("all_settled");
      expect(res.tasks[0]?.summary).toBe("Woken via busB");
    } finally {
      liveChild.kill("SIGKILL");
      await Promise.all([busA.close(), busB.close()]);
    }
  });

  it("syncs tasks across TaskStore instances without index overwrite and skips live foreign ownerPid on reconcile", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-multi-store-"));
    tmpDirs.push(dir);

    const storeA = new TaskStore(dir);
    const storeB = new TaskStore(dir);

    storeA.create(makeTask({ taskId: "task_from_a", clientRequestId: "req-a", ownerPid: 999_999_999 }));
    storeB.create(makeTask({ taskId: "task_from_b", clientRequestId: "req-b", ownerPid: process.pid }));

    expect(storeA.list().map((t) => t.taskId).sort()).toEqual(["task_from_a", "task_from_b"]);
    expect(storeB.list().map((t) => t.taskId).sort()).toEqual(["task_from_a", "task_from_b"]);
    expect(storeA.findByClientRequestId("req-b")?.taskId).toBe("task_from_b");

    const liveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"]);
    try {
      storeB.update("task_from_b", (t) => {
        t.ownerPid = liveChild.pid;
      });
      const reconciled = storeA.reconcileStaleTasks();
      expect(reconciled).toBe(1);
      expect(storeA.get("task_from_a")?.status).toBe("interrupted");
      expect(storeA.get("task_from_b")?.status).toBe("running");
    } finally {
      liveChild.kill("SIGKILL");
    }
  });

  it("enforces minTurn lock and caps changedFiles in waitForTasks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-wait-minturn-"));
    tmpDirs.push(dir);

    const store = new TaskStore(dir);
    const bus = new LocalEventBus(dir);
    await bus.start();
    store.onChange((t) => bus.publishTaskUpdate(t));

    try {
      store.create(
        makeTask({
          taskId: "task_turn_lock",
          status: "completed",
          workState: "result_available",
          turnCount: 1,
          summary: "Stale turn 1 summary",
        }),
      );

      let resolved = false;
      const waitPromise = waitForTasks({
        dataDir: dir,
        taskIds: ["task_turn_lock"],
        timeoutMs: 5_000,
        minTurn: 2,
      }).then((res) => {
        resolved = true;
        return res;
      });

      await new Promise((r) => setTimeout(r, 80));
      expect(resolved).toBe(false);

      // Start turn 2 (active) then complete it with 25 changed files
      store.update("task_turn_lock", (t) => {
        t.status = "running";
        t.turnCount = 2;
        t.summary = null;
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(resolved).toBe(false);

      const manyFiles = Array.from({ length: 25 }, (_, i) => ({
        path: `file_${i}.ts`,
        kind: "modify" as const,
      }));
      store.update("task_turn_lock", (t) => {
        t.status = "completed";
        t.changedFiles = manyFiles;
        t.summary = "Fresh turn 2 summary";
      });

      const res = await waitPromise;
      expect(res.reason).toBe("all_settled");
      expect(res.tasks[0]?.turnCount).toBe(2);
      expect(res.tasks[0]?.summary).toBe("Fresh turn 2 summary");
      expect(res.tasks[0]?.changedFilesCount).toBe(25);
      expect(res.tasks[0]?.changedFiles).toHaveLength(20);
      expect(res.tasks[0]?.changedFilesTruncated).toBe(true);
    } finally {
      await bus.close();
    }
  });

  it("preserves lossless messages, prioritizes evicting operational events, and settles reconciled status events", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-store-evict-"));
    tmpDirs.push(dir);
    const store = new TaskStore(dir);

    store.create(
      makeTask({
        taskId: "task_evict",
        ownerPid: 999_999_999,
        timeline: [
          {
            id: "status-start",
            seq: 1,
            timestamp: new Date().toISOString(),
            kind: "status",
            title: "Started",
            status: "in_progress",
          },
        ],
      }),
    );

    const longMessage = `MSG_START_${"M".repeat(5200)}_MSG_END`;
    const longCommand = `CMD_START_${"C".repeat(4500)}_CMD_END`;
    store.upsertTimelineEvent("task_evict", {
      id: "msg-early",
      timestamp: new Date().toISOString(),
      kind: "message",
      title: "Early long review",
      detail: longMessage,
      status: "completed",
    });
    for (let i = 0; i < 260; i++) {
      store.upsertTimelineEvent("task_evict", {
        id: `cmd-${i}`,
        timestamp: new Date().toISOString(),
        kind: "command",
        title: `cmd ${i}`,
        detail: i === 0 ? longCommand : `out ${i}`,
        status: "completed",
      });
    }

    const updated = store.get("task_evict")!;
    expect(updated.timeline).toHaveLength(250);
    const preservedMsg = updated.timeline.find((ev) => ev.id === "msg-early");
    expect(preservedMsg?.detail).toBe(longMessage);
    expect(updated.timeline.some((ev) => ev.id === "cmd-0")).toBe(false);

    store.upsertTimelineEvent("task_evict", {
      id: "cmd-last",
      timestamp: new Date().toISOString(),
      kind: "command",
      title: "long cmd",
      detail: longCommand,
      status: "in_progress",
    });
    const lastCmd = store.get("task_evict")!.timeline.find((ev) => ev.id === "cmd-last");
    expect(lastCmd?.detail).toContain("...[truncated");
    expect(lastCmd?.detail?.length).toBeLessThan(4100);

    store.reconcileStaleTasks();
    const afterReconcile = store.get("task_evict")!;
    expect(afterReconcile.status).toBe("interrupted");
    expect(afterReconcile.timeline.find((ev) => ev.id === "status-start")?.status).toBe("failed");
    expect(afterReconcile.timeline.find((ev) => ev.id === "cmd-last")?.status).toBe("failed");
  });

  it("supports heterogeneous per-task minTurns in waitForTasks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-wait-minturns-"));
    tmpDirs.push(dir);
    const store = new TaskStore(dir);
    const bus = new LocalEventBus(dir);
    await bus.start();
    store.onChange((t) => bus.publishTaskUpdate(t));

    try {
      store.create(
        makeTask({
          taskId: "task_a",
          status: "completed",
          workState: "result_available",
          turnCount: 1,
        }),
      );
      store.create(
        makeTask({
          taskId: "task_b",
          status: "completed",
          workState: "result_available",
          turnCount: 1,
        }),
      );

      let done = false;
      const waitPromise = waitForTasks({
        dataDir: dir,
        taskIds: ["task_a", "task_b"],
        timeoutMs: 5_000,
        minTurns: { task_a: 2, task_b: 1 },
      }).then((r) => {
        done = true;
        return r;
      });

      await new Promise((r) => setTimeout(r, 60));
      expect(done).toBe(false);

      store.update("task_a", (t) => {
        t.turnCount = 2;
        t.status = "completed";
      });

      const res = await waitPromise;
      expect(res.reason).toBe("all_settled");
      expect(res.tasks.map((t) => `${t.taskId}:${t.turnCount}`)).toEqual(["task_a:2", "task_b:1"]);
    } finally {
      await bus.close();
    }
  });

  it("preserves command title on isDelta timeline updates", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-delta-title-"));
    tmpDirs.push(dir);
    const store = new TaskStore(dir);
    store.create(makeTask({ taskId: "task_delta" }));

    store.upsertTimelineEvent("task_delta", {
      id: "item-cmd_1",
      timestamp: new Date().toISOString(),
      kind: "command",
      title: "/bin/zsh -lc 'pnpm test'",
      command: "/bin/zsh -lc 'pnpm test'",
      status: "in_progress",
    });

    store.upsertTimelineEvent(
      "task_delta",
      {
        id: "item-cmd_1",
        timestamp: new Date().toISOString(),
        kind: "command",
        title: "Command output",
        detail: "running tests...\n",
        status: "in_progress",
      },
      { isDelta: true },
    );

    const item = store.get("task_delta")!.timeline.find((e) => e.id === "item-cmd_1")!;
    expect(item.title).toBe("/bin/zsh -lc 'pnpm test'");
    expect(item.detail).toBe("running tests...\n");
  });

  it("emits summaryTruncated alongside fullSummaryPath in waitForTasks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-wait-trunc-"));
    tmpDirs.push(dir);
    const store = new TaskStore(dir);
    store.create(makeTask({ taskId: "task_trunc_wait", status: "completed", workState: "result_available" }));
    const hugeSummary = `HEAD_MARKER_${"Z".repeat(20_000)}_TAIL_MARKER`;
    store.update("task_trunc_wait", (t) => {
      t.summary = hugeSummary;
    });

    const res = await waitForTasks({
      dataDir: dir,
      taskIds: ["task_trunc_wait"],
      timeoutMs: 2_000,
    });
    expect(res.reason).toBe("all_settled");
    expect(res.tasks[0]?.fullSummaryPath).toBeTruthy();
    expect(res.tasks[0]?.summaryTruncated).toBe(true);
  });

  it("rejects unsafe traversal taskIds across TaskStore and waitForTasks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-safe-id-"));
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ taskId: "../settings" }));

    const store = new TaskStore(dir);
    expect(store.get("../settings")).toBeUndefined();
    expect(store.remove("../settings")).toBe(false);
    expect(store.update("../settings", (t) => { t.title = "x"; })).toBeUndefined();
    expect(() => store.create(makeTask({ taskId: "../evil" }))).toThrow(/invalid_task_id/);

    const waitRes = await waitForTasks({
      dataDir: dir,
      taskIds: ["../settings"],
      timeoutMs: 1_000,
    });
    expect(waitRes.reason).toBe("timeout");
    expect(waitRes.tasks).toEqual([]);
  });
});
