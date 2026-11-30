import { describe, expect, it } from "vitest";
import {
  defaultModesForRole,
  formatTaskPrompt,
  resolveInteractionMode,
  resolveRuntimeMode,
  sanitizeLoneSurrogates,
  truncateCodePoints,
} from "../src/core/runtimeModes.js";
import { mapCodexRuntimePolicy } from "../src/adapters/codex/runtimeMapping.js";

describe("runtimeModes & Codex policy mapping", () => {
  it("enforces monotonic runtimeMode ceiling including opt-in full-access", () => {
    expect(resolveRuntimeMode("auto", "inherit")).toBe("auto");
    expect(resolveRuntimeMode("auto-accept-edits", "approval-required")).toBe("approval-required");
    expect(resolveRuntimeMode("full-access", "full-access")).toBe("full-access");
    expect(() => resolveRuntimeMode("approval-required", "auto-accept-edits")).toThrow(
      /runtime_mode_escalation_denied/,
    );
    expect(() => resolveRuntimeMode("auto-accept-edits", "auto")).toThrow(
      /runtime_mode_escalation_denied/,
    );
    expect(() => resolveRuntimeMode("auto", "full-access")).toThrow(
      /runtime_mode_escalation_denied/,
    );
  });

  it("enforces monotonic interactionMode ceiling", () => {
    expect(resolveInteractionMode("plan", "inherit")).toBe("plan");
    expect(resolveInteractionMode("default", "plan")).toBe("plan");
    expect(() => resolveInteractionMode("plan", "default")).toThrow(
      /interaction_mode_escalation_denied/,
    );
  });

  it("picks least-privilege defaults per role without forcing supervised approval prompts on read-only", () => {
    expect(defaultModesForRole("review")).toEqual({
      runtimeMode: "auto-accept-edits",
      interactionMode: "plan",
    });
    expect(defaultModesForRole("research")).toEqual({
      runtimeMode: "auto-accept-edits",
      interactionMode: "plan",
    });
    expect(defaultModesForRole("implementation")).toEqual({
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
    });
  });

  it("decouples plan readOnly sandbox from approvalPolicy and uses granular policy for full-access", () => {
    const modes = ["approval-required", "auto-accept-edits", "auto"] as const;
    for (const r of modes) {
      for (const i of ["plan", "default"] as const) {
        const policy = mapCodexRuntimePolicy(r, i, "/tmp/repo");
        expect(policy.sandboxPolicy.type).not.toBe("dangerFullAccess");
        expect(JSON.stringify(policy)).not.toContain("dangerously");
      }
    }
    expect(mapCodexRuntimePolicy("auto-accept-edits", "plan", "/tmp/repo")).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxMode: "read-only",
      sandboxPolicy: {
        type: "readOnly",
        networkAccess: false,
      },
    });
    expect(mapCodexRuntimePolicy("approval-required", "plan", "/tmp/repo")).toEqual({
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandboxMode: "read-only",
      sandboxPolicy: {
        type: "readOnly",
        networkAccess: false,
      },
    });
    expect(mapCodexRuntimePolicy("auto", "plan", "/tmp/repo")).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandboxMode: "read-only",
      sandboxPolicy: {
        type: "readOnly",
        networkAccess: false,
      },
    });

    const fullDefault = mapCodexRuntimePolicy("full-access", "default", "/tmp/repo");
    expect(fullDefault).toEqual({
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
      sandboxPolicy: { type: "dangerFullAccess" },
    });
    expect(JSON.stringify(fullDefault)).not.toContain("dangerously");
    expect(fullDefault.approvalPolicy).not.toBe("never");

    const fullPlan = mapCodexRuntimePolicy("full-access", "plan", "/tmp/repo");
    expect(fullPlan.sandboxMode).toBe("read-only");
    expect(fullPlan.sandboxPolicy).toEqual({ type: "readOnly", networkAccess: false });
  });

  it("sanitizes lone UTF-16 surrogates and truncates without splitting surrogate pairs", () => {
    const valid = "Hello 😀 world";
    expect(sanitizeLoneSurrogates(valid)).toBe(valid);
    const broken = "bad\uD800pair\uDC00end";
    expect(sanitizeLoneSurrogates(broken)).toBe("bad\uFFFDpair\uFFFDend");
    expect(truncateCodePoints("ab😀cd", 3)).toBe("ab");
    expect(truncateCodePoints("ab😀cd", 4)).toBe("ab😀");
    expect(formatTaskPrompt("Check bug", "review")).toMatch(/^Act as the review sub-agent/);
    expect(formatTaskPrompt("Check bug", "review")).toContain("Verdict: APPROVE");
    expect(formatTaskPrompt("Check bug", "general")).toBe("Check bug");
  });
});
