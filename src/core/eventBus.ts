import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { TaskRecord } from "./types.js";

export function isWindowsPipePath(targetPath: string): boolean {
  return /^\\\\[.?]\\pipe\\/i.test(targetPath);
}

export function buildWindowsPipePath(resolvedDir: string, socketName: string): string {
  const dirHash = crypto
    .createHash("sha256")
    .update(resolvedDir.toLowerCase())
    .digest("hex")
    .slice(0, 16);
  const safeName = socketName.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `\\\\.\\pipe\\antigravity-delegate-${dirHash}-${safeName}`;
}

export interface BusNotification {
  type: "task.updated";
  taskId: string;
  status: TaskRecord["status"];
  workState: TaskRecord["workState"];
  hasPendingApproval: boolean;
  updatedAt: string;
}

export class LocalEventBus {
  readonly socketPath: string;
  readonly markerPath: string;
  private server: net.Server | null = null;
  private readonly clients = new Set<net.Socket>();

  constructor(dataDir: string, options?: { socketName?: string }) {
    const resolvedDir = path.resolve(dataDir);
    fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    const socketName = options?.socketName ?? `events-${process.pid}.sock`;
    this.markerPath = path.join(resolvedDir, socketName);
    this.socketPath =
      process.platform === "win32"
        ? buildWindowsPipePath(resolvedDir, socketName)
        : this.markerPath;
  }

  private cleanupStaleSockets(): void {
    const dir = path.dirname(this.markerPath);
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const match = entry.match(/^events-(\d+)\.sock$/);
      if (!match?.[1]) continue;
      const pid = Number.parseInt(match[1], 10);
      if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) continue;
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ESRCH") {
          alive = false;
        }
      }
      if (!alive) {
        try {
          fs.unlinkSync(path.join(dir, entry));
        } catch {
          // Ignore stale unlink race
        }
      }
    }
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.cleanupStaleSockets();
    const useNamedPipe = process.platform === "win32";
    if (!useNamedPipe && fs.existsSync(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // Ignore stale unlink failure
      }
    }

    this.server = net.createServer((socket) => {
      this.clients.add(socket);
      socket.on("close", () => this.clients.delete(socket));
      socket.on("error", () => this.clients.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      const srv = this.server!;
      const onErr = (err: Error) => {
        srv.off("listening", onListen);
        reject(err);
      };
      const onListen = () => {
        srv.off("error", onErr);
        if (useNamedPipe) {
          try {
            fs.writeFileSync(this.markerPath, this.socketPath, { mode: 0o600 });
          } catch {
            // Best-effort discovery marker for Windows named pipes
          }
        } else {
          try {
            fs.chmodSync(this.socketPath, 0o600);
          } catch {
            // Ignore chmod error on platforms that do not support socket chmod
          }
        }
        resolve();
      };
      srv.once("error", onErr);
      srv.once("listening", onListen);
      srv.listen(this.socketPath);
    });
  }

  publishTaskUpdate(task: TaskRecord): void {
    if (this.clients.size === 0) return;
    const msg: BusNotification = {
      type: "task.updated",
      taskId: task.taskId,
      status: task.status,
      workState: task.workState,
      hasPendingApproval: task.pendingApprovals.some((a) => !a.resolvedDecision),
      updatedAt: task.updatedAt,
    };
    const line = `${JSON.stringify(msg)}\n`;
    for (const client of this.clients) {
      if (!client.destroyed) {
        client.write(line);
      }
    }
  }

  async close(): Promise<void> {
    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    if (fs.existsSync(this.markerPath)) {
      try {
        fs.unlinkSync(this.markerPath);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}
