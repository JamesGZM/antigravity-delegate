import type { InteractionMode, RuntimeMode, TaskRole } from "./types.js";

const RUNTIME_MODE_ORDER: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

export function isRuntimeMode(value: unknown): value is RuntimeMode {
  return (
    value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
  );
}

export function runtimeModeRank(mode: RuntimeMode): number {
  return RUNTIME_MODE_ORDER.indexOf(mode);
}

export function interactionModeRank(mode: InteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * Default privilege profile per role, aligning with T3 Code's principle of least privilege:
 * - review / research start read-only in plan mode
 * - implementation / test / design / general run in workspace-write with approval on request
 */
export function defaultModesForRole(role: TaskRole): {
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
} {
  if (role === "review" || role === "research") {
    return {
      runtimeMode: "auto-accept-edits",
      interactionMode: "plan",
    };
  }
  return {
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
  };
}

/**
 * Enforces T3 Code's monotonic ceiling rule: a child task may never escalate
 * beyond the ceiling runtime mode.
 */
export function resolveRuntimeMode(
  ceilingMode: RuntimeMode,
  requested: RuntimeMode | "inherit" | undefined,
  supportedModes?: readonly RuntimeMode[],
): RuntimeMode {
  const inherited = requested === undefined || requested === "inherit";
  const candidate = inherited ? ceilingMode : requested;

  if (runtimeModeRank(candidate) > runtimeModeRank(ceilingMode)) {
    throw new Error(
      `runtime_mode_escalation_denied: Child runtime mode "${candidate}" is broader than ceiling "${ceilingMode}".`,
    );
  }

  if (!supportedModes || supportedModes.length === 0 || supportedModes.includes(candidate)) {
    return candidate;
  }

  if (!inherited) {
    throw new Error(
      `invalid_request: Provider does not support runtime mode "${candidate}". Supported: ${supportedModes.join(", ")}.`,
    );
  }

  const steppedDown = supportedModes
    .filter((m) => runtimeModeRank(m) <= runtimeModeRank(candidate))
    .sort((a, b) => runtimeModeRank(b) - runtimeModeRank(a))[0];

  return steppedDown ?? "approval-required";
}

export function resolveInteractionMode(
  ceilingMode: InteractionMode,
  requested: InteractionMode | "inherit" | undefined,
): InteractionMode {
  const candidate = requested === undefined || requested === "inherit" ? ceilingMode : requested;
  if (interactionModeRank(candidate) > interactionModeRank(ceilingMode)) {
    throw new Error(
      `interaction_mode_escalation_denied: Child interaction mode "${candidate}" is broader than ceiling "${ceilingMode}".`,
    );
  }
  return candidate;
}

export function formatTaskPrompt(task: string, role: TaskRole): string {
  const cleaned = sanitizeLoneSurrogates(task).trim();
  if (role === "general") {
    return cleaned;
  }
  if (role === "review") {
    return [
      "Act as the review sub-agent (independent quality gate) for this task.",
      "Stay read-only. Inspect the relevant diff/files directly and report concrete findings grouped by severity (Critical, Major, Minor) with exact file:line locations and actionable fixes. End with a clear verdict line: `Verdict: APPROVE` or `Verdict: REQUEST_CHANGES`.",
      "",
      cleaned,
    ].join("\n");
  }
  return `Act as the ${role} sub-agent for this task.\n\n${cleaned}`;
}

export function deriveTaskTitle(task: string, explicitTitle?: string): string {
  if (explicitTitle && explicitTitle.trim().length > 0) {
    return truncateCodePoints(explicitTitle.trim(), 120);
  }
  const firstLine = sanitizeLoneSurrogates(task)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return "Delegated task";
  }
  return firstLine.length > 72 ? `${truncateCodePoints(firstLine, 69)}...` : firstLine;
}

/**
 * Truncates text at UTF-16 code-point boundaries so valid surrogate pairs (such as
 * emoji) are never split in half and lone surrogates are replaced cleanly.
 */
export function truncateCodePoints(input: string, maxUnits: number): string {
  const cleaned = sanitizeLoneSurrogates(input);
  if (maxUnits <= 0) return "";
  if (cleaned.length <= maxUnits) return cleaned;
  let end = maxUnits;
  const lastUnit = cleaned.charCodeAt(end - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    end -= 1;
  }
  return cleaned.slice(0, end);
}

/**
 * Strips lone UTF-16 surrogates because Codex app-server rejects invalid JSON strings
 * containing unpaired surrogates.
 */
export function sanitizeLoneSurrogates(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i]! + input[i + 1]!;
        i++;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += input[i]!;
    }
  }
  return out;
}
