import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { InteractionMode, RuntimeMode } from "../../core/types.js";

const execFileAsync = promisify(execFile);

export type CodexAskForApproval =
  | "untrusted"
  | "on-request"
  | {
      granular: {
        mcp_elicitations: boolean;
        request_permissions: boolean;
        rules: boolean;
        sandbox_approval: boolean;
        skill_approval: boolean;
      };
    };
export type CodexApprovalsReviewer = "user" | "auto_review";
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type CodexSandboxPolicy =
  | { type: "readOnly"; networkAccess: boolean }
  | {
      type: "workspaceWrite";
      writableRoots: string[];
      networkAccess: boolean;
      excludeTmpdirEnvVar: boolean;
      excludeSlashTmp: boolean;
    }
  | { type: "dangerFullAccess" };

export interface CodexTurnRuntimePolicy {
  approvalPolicy: CodexAskForApproval;
  approvalsReviewer: CodexApprovalsReviewer;
  sandboxMode: CodexSandboxMode;
  sandboxPolicy: CodexSandboxPolicy;
}

/**
 * Pure mapping from runtimeMode/interactionMode to official Codex app-server
 * approvalPolicy and sandboxPolicy. Never emits `--dangerously-bypass-approvals-and-sandbox`
 * or `approvalPolicy: "never"`; `full-access` uses T3 Code's granular policy and
 * stays clamped to read-only when `interactionMode === "plan"`.
 */
export function mapCodexRuntimePolicy(
  runtimeMode: RuntimeMode,
  interactionMode: InteractionMode,
  cwd: string,
): CodexTurnRuntimePolicy {
  let base: CodexTurnRuntimePolicy;
  switch (runtimeMode) {
    case "approval-required":
      base = {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxMode: "read-only",
        sandboxPolicy: {
          type: "readOnly",
          networkAccess: false,
        },
      };
      break;
    case "auto-accept-edits":
      base = {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxMode: "workspace-write",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
      break;
    case "auto":
      base = {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxMode: "workspace-write",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
      break;
    case "full-access":
      base = {
        approvalPolicy: {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        },
        approvalsReviewer: "user",
        sandboxMode: "danger-full-access",
        sandboxPolicy: {
          type: "dangerFullAccess",
        },
      };
      break;
  }

  if (interactionMode === "plan") {
    return {
      ...base,
      sandboxMode: "read-only",
      sandboxPolicy: {
        type: "readOnly",
        networkAccess: false,
      },
    };
  }

  return base;
}

export function buildCodexProcessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "antigravity-delegate",
  };
}

export interface CodexCliInfo {
  available: boolean;
  cliVersion?: string;
  errorMessage?: string;
}

export interface ResolvedSpawnCommand {
  command: string;
  args: string[];
  shell: boolean;
}

const WIN_BATCH_EXT_RE = /\.(?:cmd|bat)$/i;
const WIN_EXECUTABLE_EXTENSIONS = [".exe", ".cmd", ".bat", ".com"] as const;

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Extracts the target JS entrypoint from a standard npm-generated `.cmd` shim
 * so it can be spawned directly with Node (`shell: false`), avoiding `cmd.exe`
 * wrapper processes and Node 22+ `EINVAL` spawn errors on Windows.
 */
export function parseNpmCmdShim(cmdFilePath: string): string | null {
  try {
    const content = fs.readFileSync(cmdFilePath, "utf8");
    const match = content.match(/["']%(?:~?dp0)%[\\/]([^"'\r\n]+\.(?:[cm]?js))["']/i);
    if (!match?.[1]) return null;
    const relTarget = match[1].replace(/[\\/]+/g, path.sep);
    const scriptPath = path.resolve(path.dirname(cmdFilePath), relTarget);
    return isExistingFile(scriptPath) ? scriptPath : null;
  } catch {
    return null;
  }
}

function resolveMatchedWindowsFile(filePath: string, args: string[]): ResolvedSpawnCommand {
  if (WIN_BATCH_EXT_RE.test(filePath)) {
    const jsEntrypoint = parseNpmCmdShim(filePath);
    if (jsEntrypoint) {
      return {
        command: process.execPath,
        args: [jsEntrypoint, ...args],
        shell: false,
      };
    }
    return { command: filePath, args, shell: true };
  }
  return { command: filePath, args, shell: false };
}

/**
 * Resolves an executable command across platforms. On Windows, bare npm CLI names
 * (such as `codex`) resolve to `.cmd` shims that fail under `execFile`/`spawn`
 * without a shell; npm JS shims are unwrapped to `process.execPath` directly.
 */
export function resolveExecutableForSpawn(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedSpawnCommand {
  if (platform !== "win32") {
    return { command: binary, args, shell: false };
  }

  const hasSeparator = binary.includes("/") || binary.includes("\\");
  const hasKnownExt = /\.(?:exe|cmd|bat|com)$/i.test(binary);

  if (hasSeparator) {
    if (isExistingFile(binary)) {
      return resolveMatchedWindowsFile(binary, args);
    }
    if (!hasKnownExt) {
      for (const ext of WIN_EXECUTABLE_EXTENSIONS) {
        const candidate = `${binary}${ext}`;
        if (isExistingFile(candidate)) {
          return resolveMatchedWindowsFile(candidate, args);
        }
      }
    }
    return { command: binary, args, shell: false };
  }

  const rawPath = env.PATH ?? env.Path ?? "";
  const pathDirs = rawPath
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const candidateExts = hasKnownExt ? [""] : WIN_EXECUTABLE_EXTENSIONS;

  for (const dir of pathDirs) {
    for (const ext of candidateExts) {
      const candidate = path.join(dir, `${binary}${ext}`);
      if (isExistingFile(candidate)) {
        return resolveMatchedWindowsFile(candidate, args);
      }
    }
  }

  return { command: binary, args, shell: false };
}

/**
 * Checks whether the official `codex` CLI binary is installed in PATH using `codex --version`.
 * Authentication state is queried separately via app-server's official `account/read` RPC
 * (zero auth file access, and avoids slow network checks in `codex doctor`).
 */
export async function checkCodexCli(binary = "codex"): Promise<CodexCliInfo> {
  try {
    const resolved = resolveExecutableForSpawn(binary, ["--version"]);
    const { stdout } = await execFileAsync(resolved.command, resolved.args, {
      timeout: 3_000,
      maxBuffer: 64 * 1024,
      shell: resolved.shell,
    });
    const match = stdout.trim().match(/(\d+\.\d+\.\d+(?:[-+.\w]*)?)/);
    return {
      available: true,
      cliVersion: match?.[1] ?? (stdout.trim() || undefined),
    };
  } catch (error) {
    const err = error as { code?: string; message?: string };
    if (err.code === "ENOENT") {
      return {
        available: false,
        errorMessage: `Codex CLI binary "${binary}" was not found in PATH. Install official Codex CLI and run \`codex login\`.`,
      };
    }
    return {
      available: false,
      errorMessage: err.message ?? "Failed to execute Codex CLI.",
    };
  }
}
