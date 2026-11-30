import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { buildCodexProcessEnv, resolveExecutableForSpawn } from "./runtimeMapping.js";

export const NO_SERVER_RESPONSE = Symbol("NO_SERVER_RESPONSE");

export class CodexRpcError extends Error {
  readonly method: string;
  readonly code?: number;
  readonly rpcMessage: string;

  constructor(method: string, code: number | undefined, rpcMessage: string) {
    super(`${method} RPC error${code !== undefined ? ` (${code})` : ""}: ${rpcMessage}`);
    this.name = "CodexRpcError";
    this.method = method;
    this.code = code;
    this.rpcMessage = rpcMessage;
  }
}

export interface JsonRpcRequestMessage {
  id: string | number;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotificationMessage {
  method: string;
  params?: unknown;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface CodexJsonRpcClientOptions {
  binary?: string;
  args?: string[];
  cwd?: string;
  clientInfo?: {
    name: string;
    title: string;
    version: string;
  };
  onNotification?: (notification: JsonRpcNotificationMessage) => void;
  onServerRequest?: (request: JsonRpcRequestMessage) => Promise<unknown>;
  onClose?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void;
}

const MAX_STDERR_LINES = 60;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class CodexJsonRpcClient {
  private readonly binary: string;
  private readonly args: string[];
  private readonly cwd: string;
  private readonly clientInfo: { name: string; title: string; version: string };
  private readonly onNotification?: (notification: JsonRpcNotificationMessage) => void;
  private readonly onServerRequest?: (request: JsonRpcRequestMessage) => Promise<unknown>;
  private readonly onClose?: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
  }) => void;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<string | number, PendingRequest>();
  private readonly stderrLines: string[] = [];
  private closed = false;

  constructor(options: CodexJsonRpcClientOptions = {}) {
    this.binary = options.binary ?? "codex";
    this.args = options.args ?? ["app-server", "--listen", "stdio://"];
    this.cwd = options.cwd ?? process.cwd();
    this.clientInfo = options.clientInfo ?? {
      name: "antigravity-delegate",
      title: "Antigravity Delegate",
      version: "0.1.0",
    };
    this.onNotification = options.onNotification;
    this.onServerRequest = options.onServerRequest;
    this.onClose = options.onClose;
  }

  get isConnected(): boolean {
    return this.proc !== null && !this.closed;
  }

  get stderrTail(): string {
    return this.stderrLines.join("\n");
  }

  async connect(): Promise<unknown> {
    if (this.proc && !this.closed) {
      return undefined;
    }

    this.closed = false;
    const env = buildCodexProcessEnv();
    const resolved = resolveExecutableForSpawn(this.binary, this.args, env);
    this.proc = spawn(resolved.command, resolved.args, {
      cwd: this.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: resolved.shell,
    });

    this.proc.stdin.on("error", () => {
      // Ignore EPIPE/write errors on exiting child; exit handler cleans up pending requests.
    });

    this.proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrLines.push(line);
        if (this.stderrLines.length > MAX_STDERR_LINES) {
          this.stderrLines.shift();
        }
      }
    });

    this.rl = readline.createInterface({
      input: this.proc.stdout,
      crlfDelay: Infinity,
    });

    this.rl.on("line", (line) => {
      this.handleLine(line);
    });

    this.proc.once("error", (err) => {
      this.handleExit(null, null, err);
    });

    this.proc.once("exit", (code, signal) => {
      this.handleExit(code, signal);
    });

    try {
      const initResult = await this.request("initialize", {
        clientInfo: this.clientInfo,
        capabilities: {
          experimentalApi: true,
        },
      });
      this.notify("initialized", {});
      return initResult;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ): void {
    if (this.closed) return;
    this.closed = true;
    this.rl?.close();
    this.rl = null;
    this.proc = null;

    const reason =
      spawnError?.message ??
      `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})` +
        (this.stderrLines.length > 0 ? `\n${this.stderrLines.slice(-6).join("\n")}` : "");

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${entry.method} failed: ${reason}`));
      this.pending.delete(id);
    }

    this.onClose?.({ code, signal, stderrTail: this.stderrTail });
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod) {
      const id = msg.id as string | number;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { code?: number; message?: string };
        entry.reject(
          new CodexRpcError(entry.method, errObj.code, errObj.message ?? "unknown error"),
        );
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      const req: JsonRpcRequestMessage = {
        id: msg.id as string | number,
        method: msg.method as string,
        params: msg.params,
      };
      void this.dispatchServerRequest(req);
      return;
    }

    if (hasMethod) {
      this.onNotification?.({
        method: msg.method as string,
        params: msg.params,
      });
    }
  }

  private async dispatchServerRequest(req: JsonRpcRequestMessage): Promise<void> {
    if (this.closed || !this.proc) return;

    if (!this.onServerRequest) {
      try {
        this.sendRaw({
          id: req.id,
          error: { code: -32601, message: `Unhandled server request: ${req.method}` },
        });
      } catch {
        // Transport already closed
      }
      return;
    }

    try {
      const result = await this.onServerRequest(req);
      if (this.closed || !this.proc) return;
      if (result === NO_SERVER_RESPONSE) return;
      this.sendRaw({ id: req.id, result: result ?? {} });
    } catch (error) {
      if (this.closed || !this.proc) return;
      const message = error instanceof Error ? error.message : String(error);
      try {
        this.sendRaw({
          id: req.id,
          error: { code: -32000, message },
        });
      } catch {
        // Transport already closed
      }
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.proc || this.closed || !this.proc.stdin.writable) {
      throw new Error("codex app-server stdin is not writable.");
    }
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  }

  notify(method: string, params?: unknown): void {
    this.sendRaw({
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    if (!this.proc || this.closed) {
      return Promise.reject(new Error(`Cannot send ${method}: client is not connected.`));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      try {
        this.sendRaw({
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async close(): Promise<void> {
    if (!this.proc) return;
    const proc = this.proc;
    const exitPromise =
      proc.exitCode === null && proc.signalCode === null
        ? new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(killTimer);
              clearTimeout(hardTimer);
              proc.off("close", done);
              resolve();
            };
            const killTimer = setTimeout(() => {
              try {
                proc.kill("SIGKILL");
              } catch {
                // Ignore if already exited
              }
            }, 1_000);
            const hardTimer = setTimeout(done, 1_500);
            proc.once("close", done);
          })
        : Promise.resolve();

    this.handleExit(null, "SIGTERM");
    try {
      proc.stdin.end();
      proc.kill("SIGTERM");
    } catch {
      // Ignore already exited
    }
    await exitPromise;
  }
}
