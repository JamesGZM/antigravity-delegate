import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { isWindowsPipePath } from "../core/eventBus.js";
import { isSafeTaskId, isTerminalStatus, type TaskRecord } from "../core/types.js";

function parseTaskTokens(raw: string, taskIds: string[], minTurns: Record<string, number>): void {
  for (const token of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const match = token.match(/^(.+):(\d+)$/);
    if (match?.[1] && match[2]) {
      const id = match[1].trim();
      const turn = Number.parseInt(match[2], 10);
      if (id) {
        taskIds.push(id);
        if (Number.isFinite(turn) && turn > 0) {
          minTurns[id] = turn;
        }
        continue;
      }
    }
    taskIds.push(token);
  }
}

function parseArgs(argv: string[]): {
  dataDir: string;
  taskIds: string[];
  timeoutMs: number;
  socketPath?: string;
  minTurn?: number;
  minTurns?: Record<string, number>;
} {
  let dataDir = "";
  const taskIds: string[] = [];
  const minTurns: Record<string, number> = {};
  let timeoutMs = 600_000;
  let socketPath: string | undefined;
  let minTurn: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i]!;
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--task-id" && argv[i + 1]) {
      parseTaskTokens(argv[++i]!, taskIds, minTurns);
    } else if (arg.startsWith("--task-id=")) {
      parseTaskTokens(arg.slice("--task-id=".length), taskIds, minTurns);
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Math.max(1_000, Number.parseInt(argv[++i]!, 10) || 600_000);
    } else if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = Math.max(1_000, Number.parseInt(arg.slice("--timeout-ms=".length), 10) || 600_000);
    } else if (arg === "--socket" && argv[i + 1]) {
      socketPath = argv[++i]!;
    } else if (arg.startsWith("--socket=")) {
      socketPath = arg.slice("--socket=".length);
    } else if (arg === "--min-turn" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i]!, 10);
      if (Number.isFinite(parsed) && parsed > 0) minTurn = parsed;
    } else if (arg.startsWith("--min-turn=")) {
      const parsed = Number.parseInt(arg.slice("--min-turn=".length), 10);
      if (Number.isFinite(parsed) && parsed > 0) minTurn = parsed;
    }
  }

  if (!dataDir || taskIds.length === 0) {
    throw new Error(
      "Usage: delegate-wait --data-dir <dir> --task-id <id[:turn],...> [--min-turn <n>] [--timeout-ms <ms>] [--socket <path>]",
    );
  }

  return {
    dataDir: path.resolve(dataDir),
    taskIds: Array.from(new Set(taskIds)),
    timeoutMs,
    ...(socketPath
      ? { socketPath: isWindowsPipePath(socketPath) ? socketPath : path.resolve(socketPath) }
      : {}),
    ...(minTurn !== undefined ? { minTurn } : {}),
    ...(Object.keys(minTurns).length > 0 ? { minTurns } : {}),
  };
}

function readTaskSnapshots(dataDir: string, taskIds: string[]): TaskRecord[] {
  const results: TaskRecord[] = [];
  for (const id of taskIds) {
    if (!isSafeTaskId(id)) continue;
    const file = path.join(dataDir, "tasks", `${id}.json`);
    if (!fs.existsSync(file)) continue;
    try {
      results.push(JSON.parse(fs.readFileSync(file, "utf8")) as TaskRecord);
    } catch {
      // Ignore partial read during atomic rename
    }
  }
  return results;
}

function evaluateState(
  tasks: TaskRecord[],
  expectedIds: string[],
  minTurn?: number,
  minTurns?: Record<string, number>,
): {
  done: boolean;
  reason: "all_settled" | "approval_needed" | "timeout";
} {
  const turnReady = (t: TaskRecord): boolean => {
    const required = minTurns?.[t.taskId] ?? minTurn;
    return required === undefined || t.turnCount >= required;
  };
  if (tasks.some((t) => turnReady(t) && t.pendingApprovals.some((a) => !a.resolvedDecision))) {
    return { done: true, reason: "approval_needed" };
  }
  if (
    tasks.length >= expectedIds.length &&
    tasks.every((t) => isTerminalStatus(t.status) && turnReady(t))
  ) {
    return { done: true, reason: "all_settled" };
  }
  return { done: false, reason: "timeout" };
}

const MAX_WAIT_CHANGED_FILES = 20;

function formatOutput(tasks: TaskRecord[], reason: string) {
  return {
    reason,
    tasks: tasks.map((t) => ({
      taskId: t.taskId,
      title: t.title,
      status: t.status,
      workState: t.workState,
      turnCount: t.turnCount,
      isolation: t.isolation,
      summary: t.summary,
      ...(t.fullSummaryPath ? { fullSummaryPath: t.fullSummaryPath, summaryTruncated: true } : {}),
      error: t.error,
      changedFilesCount: t.changedFiles.length,
      changedFiles: t.changedFiles.slice(0, MAX_WAIT_CHANGED_FILES),
      ...(t.changedFiles.length > MAX_WAIT_CHANGED_FILES ? { changedFilesTruncated: true } : {}),
      pendingApprovals: t.pendingApprovals.filter((a) => !a.resolvedDecision),
    })),
  };
}

function discoverEventSockets(dataDir: string, explicitSocketPath?: string): string[] {
  if (explicitSocketPath) {
    if (isWindowsPipePath(explicitSocketPath) || fs.existsSync(explicitSocketPath)) {
      return [explicitSocketPath];
    }
  }
  const found: string[] = [];
  try {
    for (const entry of fs.readdirSync(dataDir)) {
      if (!/^events(?:-\d+)?\.sock$/.test(entry)) continue;
      const entryPath = path.join(dataDir, entry);
      if (process.platform === "win32") {
        try {
          const target = fs.readFileSync(entryPath, "utf8").trim();
          if (isWindowsPipePath(target)) {
            found.push(target);
          }
        } catch {
          // Ignore unreadable marker file
        }
      } else {
        found.push(entryPath);
      }
    }
  } catch {
    // Ignore dir read failure
  }
  return found;
}

export async function waitForTasks(options: {
  dataDir: string;
  taskIds: string[];
  timeoutMs: number;
  socketPath?: string;
  minTurn?: number;
  minTurns?: Record<string, number>;
}): Promise<{ reason: string; tasks: ReturnType<typeof formatOutput>["tasks"] }> {
  const { dataDir, taskIds, timeoutMs, socketPath, minTurn, minTurns } = options;

  const initial = readTaskSnapshots(dataDir, taskIds);
  const initialEval = evaluateState(initial, taskIds, minTurn, minTurns);
  if (initialEval.done) {
    return formatOutput(initial, initialEval.reason);
  }

  const sockPaths = discoverEventSockets(dataDir, socketPath);

  return new Promise((resolve) => {
    let settled = false;
    const sockets: net.Socket[] = [];
    const rls: readline.Interface[] = [];

    const finish = (tasks: TaskRecord[], reason: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearInterval(fallbackPoll);
      for (const rl of rls) {
        rl.close();
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      resolve(formatOutput(tasks, reason));
    };

    const checkNow = () => {
      const snap = readTaskSnapshots(dataDir, taskIds);
      const ev = evaluateState(snap, taskIds, minTurn, minTurns);
      if (ev.done) {
        finish(snap, ev.reason);
      }
    };

    const timeoutTimer = setTimeout(() => {
      finish(readTaskSnapshots(dataDir, taskIds), "timeout");
    }, timeoutMs);

    // Low-frequency fallback check handles socket absence or missed events before connect.
    const fallbackPoll = setInterval(checkNow, 1_500);

    for (const sp of sockPaths) {
      if (!isWindowsPipePath(sp) && !fs.existsSync(sp)) continue;
      const socket = net.createConnection(sp);
      socket.on("error", () => {
        // Fallback interval remains active
      });
      socket.on("close", checkNow);
      const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
      rl.on("line", (line) => {
        try {
          const msg = JSON.parse(line) as { taskId?: string };
          if (msg.taskId && taskIds.includes(msg.taskId)) {
            checkNow();
          }
        } catch {
          // Ignore malformed line
        }
      });
      sockets.push(socket);
      rls.push(rl);
    }

    // Re-check immediately after attaching socket listener to close any race window.
    checkNow();
  });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const result = await waitForTasks(opts);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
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
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
