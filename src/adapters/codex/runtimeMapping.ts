import { execFile } from "node:child_process";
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

/**
 * Checks whether the official `codex` CLI binary is installed in PATH using `codex --version`.
 * Authentication state is queried separately via app-server's official `account/read` RPC
 * (zero auth file access, and avoids slow network checks in `codex doctor`).
 */
export async function checkCodexCli(binary = "codex"): Promise<CodexCliInfo> {
  try {
    const { stdout } = await execFileAsync(binary, ["--version"], {
      timeout: 3_000,
      maxBuffer: 64 * 1024,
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
