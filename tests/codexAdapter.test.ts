import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAdapter } from "../src/adapters/codex/CodexAdapter.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { TaskStore } from "../src/core/store.js";

const MOCK_SERVER_JS = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let activeTurn = null;
let turnStartCount = 0;
let modelListCount = 0;
let lastServiceTierUpdate = null;
let lastThreadName = null;
let unsubscribedThreads = [];
let unarchivedThreads = [];
let closedThreads = new Set();
let duplicateAutoResolvedResponses = 0;
let currentPrompt = "";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock-codex/0.172.0" } });
  } else if (msg.method === "account/read") {
    send({ id: msg.id, result: { account: { type: "chatgpt", planType: "pro" }, userId: "u_1", requiresOpenaiAuth: true } });
  } else if (msg.method === "config/read") {
    send({ id: msg.id, result: { config: { model_reasoning_summary: "detailed" } } });
  } else if (msg.method === "model/list") {
    modelListCount++;
    send({
      id: msg.id,
      result: {
        data: [
          {
            id: "gpt-5.4",
            model: "gpt-5.4",
            displayName: "GPT-5.4",
            description: "Mock Codex model",
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
            serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed" }]
          },
          {
            id: "gpt-6.2-astra",
            model: "gpt-6.2-astra",
            displayName: "GPT-6.2-Astra",
            description: "Most capable mock model",
            hidden: false,
            isDefault: false,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [
              { reasoningEffort: "low" },
              { reasoningEffort: "medium" },
              { reasoningEffort: "high" },
              { reasoningEffort: "xhigh" },
              { reasoningEffort: "max" },
              { reasoningEffort: "ultra" }
            ],
            serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed" }]
          }
        ],
        nextCursor: null
      }
    });
  } else if (msg.method === "thread/start") {
    const resolvedAlias = msg.params?.model === "gpt-6.2-astra" ? "gpt-6.2-sol" : (msg.params?.model || "gpt-5.4");
    if (String(msg.params?.cwd || "").endsWith("delayed-thread-cwd")) {
      setTimeout(() => {
        send({ id: msg.id, result: { thread: { id: "thr_delayed" }, model: resolvedAlias, reasoningEffort: "medium" } });
      }, 90);
      return;
    }
    send({ id: msg.id, result: { thread: { id: "thr_mock_1" }, model: resolvedAlias, reasoningEffort: "medium" } });
  } else if (msg.method === "thread/unarchive") {
    unarchivedThreads.push(msg.params?.threadId ?? "");
    send({ id: msg.id, result: {} });
  } else if (msg.method === "thread/resume") {
    const tid = msg.params?.threadId;
    if (tid === "thr_locked") {
      send({ id: msg.id, error: { code: -32600, message: "thread already has an active writer" } });
      return;
    }
    if (tid === "thr_missing") {
      send({ id: msg.id, error: { code: -32600, message: "thread not found: thr_missing" } });
      return;
    }
    if (tid === "thr_archived" && !unarchivedThreads.includes("thr_archived")) {
      send({ id: msg.id, error: { code: -32600, message: "session thr_archived is archived; run codex unarchive" } });
      return;
    }
    if (tid === "thr_closing" && !closedThreads.has("thr_closing")) {
      send({ id: msg.id, error: { code: -32600, message: "thread thr_closing is closing" } });
      return;
    }
    const resolvedAlias = msg.params?.model === "gpt-6.2-astra" ? "gpt-6.2-sol" : (msg.params?.model || "gpt-5.4");
    send({ id: msg.id, result: { model: resolvedAlias, reasoningEffort: "medium" } });
  } else if (msg.method === "thread/settings/update") {
    lastServiceTierUpdate = msg.params?.serviceTier ?? null;
    send({ id: msg.id, result: {} });
  } else if (msg.method === "thread/name/set") {
    lastThreadName = msg.params?.name ?? null;
    send({ id: msg.id, result: {} });
  } else if (msg.method === "thread/unsubscribe") {
    const tid = msg.params?.threadId ?? "";
    unsubscribedThreads.push(tid);
    if (tid === "thr_closing") {
      send({ id: msg.id, result: { status: "unsubscribing" } });
      setTimeout(() => {
        closedThreads.add("thr_closing");
        send({ method: "thread/closed", params: { threadId: "thr_closing" } });
      }, 35);
      return;
    }
    send({ id: msg.id, result: { status: "unsubscribed" } });
  } else if (msg.method === "turn/start") {
    turnStartCount++;
    const prompt = msg.params?.input?.[0]?.text ?? "";
    currentPrompt = prompt;
    const turnId = "turn_mock_1";
    const targetThreadId = msg.params?.threadId || "thr_mock_1";
    activeTurn = turnId;
    if (prompt.includes("DELAYED_TURN_START")) {
      setTimeout(() => {
        send({ id: msg.id, result: { turn: { id: turnId } } });
        send({ method: "turn/started", params: { threadId: targetThreadId, turn: { id: turnId } } });
      }, 80);
      return;
    }
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: "turn/started", params: { threadId: targetThreadId, turn: { id: turnId } } });

    if (prompt.includes("NEED_USER_INPUT")) {
      send({
        id: 9003,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "thr_mock_1",
          turnId,
          itemId: "item_input_1",
          isBlocking: true,
          autoResolutionMs: null,
          questions: [
            {
              id: "env",
              header: "Target environment",
              question: "Which target should be used?",
              isOther: true,
              isSecret: false,
              options: [{ label: "staging" }, { label: "prod" }]
            }
          ]
        }
      });
    } else if (prompt.includes("CRASH_WHILE_WAITING")) {
      send({
        id: 9004,
        method: "item/commandExecution/requestApproval",
        params: {
          kind: "command",
          threadId: "thr_mock_1",
          turnId,
          itemId: "item_crash",
          approvalId: "apr_crash",
          command: "echo crash",
          cwd: msg.params.cwd
        }
      });
      setTimeout(() => process.exit(1), 50);
    } else if (prompt.includes("NEED_APPROVAL")) {
      send({
        id: 9001,
        method: "item/commandExecution/requestApproval",
        params: {
          kind: "command",
          threadId: "thr_mock_1",
          turnId,
          itemId: "item_cmd_1",
          approvalId: "apr_mock_1",
          command: "echo approved-cmd",
          cwd: msg.params.cwd
        }
      });
    } else if (prompt.includes("HANG_FOR_CANCEL")) {
      // Wait for turn/interrupt
    } else if (prompt.includes("STEERABLE_TURN")) {
      // Wait for turn/steer
    } else if (prompt.includes("ECHO_RPC_PARAMS")) {
      const echoed = JSON.stringify({
        model: msg.params?.model,
        effort: msg.params?.effort,
        serviceTier: msg.params?.serviceTier,
        summary: msg.params?.summary,
        approvalPolicy: msg.params?.approvalPolicy,
        approvalsReviewer: msg.params?.approvalsReviewer,
        sandboxPolicy: msg.params?.sandboxPolicy,
        collaborationMode: msg.params?.collaborationMode,
        unsubscribedThreads,
        lastServiceTierUpdate,
        lastThreadName,
        duplicateAutoResolvedResponses,
        modelListCount
      });
      send({
        method: "turn/completed",
        params: {
          threadId: "thr_mock_1",
          turn: { id: turnId, status: "completed", error: null, items: [{ type: "agentMessage", id: "msg_echo", text: echoed }] }
        }
      });
    } else if (prompt.includes("MULTI_MSG_AND_DIFF")) {
      send({ method: "item/agentMessage/delta", params: { threadId: "thr_mock_1", turnId, itemId: "msg_1", delta: "First intermediate msg" } });
      send({ method: "item/agentMessage/delta", params: { threadId: "thr_mock_1", turnId, itemId: "msg_2", delta: "Final answer" } });
      send({ method: "turn/diff/updated", params: { threadId: "thr_mock_1", turnId, diff: "diff --git a/foo.ts b/foo.ts\\n--- a/foo.ts\\n+++ b/foo.ts\\n@@ -1 +1 @@\\n-old\\n+new\\n" } });
      send({
        method: "turn/completed",
        params: {
          threadId: "thr_mock_1",
          turn: { id: turnId, status: "completed", error: null, items: [] }
        }
      });
    } else if (prompt.includes("AUTO_RESOLVED_APPROVAL")) {
      send({
        id: 9002,
        method: "item/commandExecution/requestApproval",
        params: {
          kind: "command",
          threadId: "thr_mock_1",
          turnId,
          itemId: "item_cmd_2",
          approvalId: "apr_mock_2",
          command: "echo auto-resolved",
          cwd: msg.params.cwd
        }
      });
      setTimeout(() => {
        send({ method: "serverRequest/resolved", params: { threadId: "thr_mock_1", requestId: 9002 } });
        send({
          method: "turn/completed",
          params: {
            threadId: "thr_mock_1",
            turn: { id: turnId, status: "completed", error: null, items: [{ type: "agentMessage", id: "msg_r", text: "Auto resolved OK" }] }
          }
        });
      }, 60);
    } else if (prompt.includes("PROTOCOL_EVENTS_TEST")) {
      send({ method: "account/rateLimits/updated", params: { rateLimits: {} } });
      send({ method: "error", params: { threadId: "thr_mock_1", turnId, willRetry: true, error: { message: "Retry 1/3", additionalDetails: "HTTP 429 backing off", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } } } });
      send({ method: "turn/plan/updated", params: { threadId: "thr_mock_1", turnId, explanation: "Working", plan: [{ step: "Read", status: "completed" }, { step: "Verify", status: "in_progress" }] } });
      send({ method: "item/completed", params: { threadId: "thr_mock_1", turnId, item: { type: "collabAgentToolCall", id: "sub_1", tool: "spawnAgent", prompt: "Inspect tests", receiverThreadIds: ["thr_sub_1"], status: "completed" } } });
      send({ method: "item/completed", params: { threadId: "thr_mock_1", turnId, item: { type: "webSearch", id: "ws_1", query: "codex app server protocol", status: "completed" } } });
      send({ method: "item/completed", params: { threadId: "thr_mock_1", turnId, item: { type: "contextCompaction", id: "cmp_1" } } });
      send({ method: "item/completed", params: { threadId: "thr_mock_1", turnId, item: { type: "dynamicToolCall", id: "dyn_1", tool: "read_schema", status: "completed" } } });
      send({ method: "thread/tokenUsage/updated", params: { threadId: "thr_mock_1", tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 50, reasoningOutputTokens: 10, totalTokens: 150 }, last: { totalTokens: 120 }, modelContextWindow: 1000 } } });
      send({ method: "item/completed", params: { threadId: "thr_mock_1", turnId, item: { type: "agentMessage", id: "msg_final_ans", phase: "final_answer", text: "Final verdict text" } } });
      send({ method: "item/completed", params: { threadId: "thr_mock_1", turnId, item: { type: "agentMessage", id: "msg_commentary_tail", phase: "commentary", text: "Done checking." } } });
      send({ method: "turn/completed", params: { threadId: "thr_mock_1", turn: { id: turnId, status: "completed", error: null, items: [] } } });
    } else if (prompt.includes("USAGE_LIMIT_FAIL")) {
      send({ method: "error", params: { threadId: "thr_mock_1", turnId, willRetry: false, error: { message: "Rate limit", additionalDetails: "Quota reached", codexErrorInfo: "usageLimitExceeded" } } });
      send({ method: "turn/completed", params: { threadId: "thr_mock_1", turn: { id: turnId, status: "failed", error: { message: "Turn failed", codexErrorInfo: "other" }, items: [] } } });
    } else if (prompt.includes("ELICITATION_TEST")) {
      send({ id: 9005, method: "mcpServer/elicitation/request", params: { threadId: "thr_mock_1", turnId, serverName: "github", mode: "url", message: "Authorize access?", url: "https://github.com/login" } });
    } else if (prompt.includes("SESSION_ALLOWANCE_TEST")) {
      send({ id: 9006, method: "item/commandExecution/requestApproval", params: { threadId: "thr_mock_1", turnId, itemId: "item_s1", approvalId: "apr_s1", command: "ls", cwd: msg.params.cwd } });
    } else if (prompt.includes("FULL_ACCESS_MANAGED_NET")) {
      send({ id: 9008, method: "item/commandExecution/requestApproval", params: { threadId: "thr_mock_1", turnId, itemId: "item_fa1", approvalId: "apr_fa1", command: "curl https://example.com", cwd: msg.params.cwd } });
    } else if (prompt.includes("FILE_CHANGE_AND_COMMENTARY_DIFF")) {
      send({
        method: "item/started",
        params: {
          threadId: "thr_mock_1",
          turnId,
          item: { type: "fileChange", id: "fc_declined", status: "inProgress", changes: [{ path: "declined_file.ts", kind: "modify" }] }
        }
      });
      send({
        method: "item/completed",
        params: {
          threadId: "thr_mock_1",
          turnId,
          item: { type: "fileChange", id: "fc_declined", status: "declined", changes: [{ path: "declined_file.ts", kind: "modify" }] }
        }
      });
      send({
        method: "item/completed",
        params: {
          threadId: "thr_mock_1",
          turnId,
          item: { type: "fileChange", id: "fc_failed", status: "failed", changes: [{ path: "failed_file.ts", kind: "add" }] }
        }
      });
      send({
        method: "item/completed",
        params: {
          threadId: "thr_mock_1",
          turnId,
          item: { type: "fileChange", id: "fc_ok", status: "completed", changes: [{ path: "ok_file.ts", kind: "modify" }] }
        }
      });
      send({ method: "item/agentMessage/delta", params: { threadId: "thr_mock_1", turnId, itemId: "msg_final_early", delta: "Real final answer" } });
      send({ method: "item/agentMessage/delta", params: { threadId: "thr_mock_1", turnId, itemId: "msg_comm_late", delta: "Trailing commentary" } });
      send({ method: "item/completed", params: { threadId: "thr_mock_1", turnId, item: { type: "agentMessage", id: "msg_comm_late", phase: "commentary", text: "Trailing commentary" } } });
      send({
        method: "turn/diff/updated",
        params: {
          threadId: "thr_mock_1",
          turnId,
          diff: 'diff --git "a/\\\\344\\\\270\\\\255\\\\346\\\\226\\\\207 \\\\346\\\\252\\\\224\\\\346\\\\241\\\\210.ts" "b/\\\\344\\\\270\\\\255\\\\346\\\\226\\\\207 \\\\346\\\\252\\\\224\\\\346\\\\241\\\\210.ts"\\n'
        }
      });
      send({
        method: "turn/completed",
        params: {
          threadId: "thr_mock_1",
          turn: { id: turnId, status: "completed", error: null, items: [] }
        }
      });
    } else if (prompt.includes("PERMISSIONS_AND_UNKNOWN_REQ")) {
      send({
        id: 9010,
        method: "item/permissions/requestApproval",
        params: {
          threadId: "thr_mock_1",
          turnId,
          itemId: "item_perm_1",
          approvalId: "apr_perm_1",
          reason: "Need extra access",
          permissions: {
            fileSystem: {
              entries: [
                { access: "write", path: { type: "special", value: { kind: "project_roots", subpath: "src" } } },
                { access: "read", path: { type: "glob_pattern", pattern: "*.env" } }
              ]
            },
            network: { enabled: true }
          }
        }
      });
    } else if (prompt.includes("REROUTE_REVIEW_HOOK")) {
      send({ method: "model/rerouted", params: { threadId: "thr_mock_1", turnId, toModel: "gpt-6.2-sol" } });
      send({
        method: "item/autoApprovalReview/completed",
        params: {
          threadId: "thr_mock_1",
          turnId,
          targetItemId: "cmd_blocked",
          review: { status: "denied", rationale: "Dangerous rm command" }
        }
      });
      send({
        method: "hook/completed",
        params: {
          threadId: "thr_mock_1",
          turnId,
          run: {
            status: "stopped",
            eventName: "pre-commit",
            source: "lint",
            entries: [{ kind: "stop", text: "Lint check failed" }]
          }
        }
      });
      send({
        method: "turn/completed",
        params: {
          threadId: "thr_mock_1",
          turn: { id: turnId, status: "completed", error: null, items: [{ type: "agentMessage", id: "msg_rh", text: "Hook handled" }] }
        }
      });
    } else if (prompt.includes("APPROVAL_DETAILS_AND_EMPTY_PLAN")) {
      send({ method: "item/plan/delta", params: { threadId: targetThreadId, turnId, itemId: "plan_1", delta: "Step 1: Read code\\nStep 2: Verify" } });
      send({ method: "item/completed", params: { threadId: targetThreadId, turnId, item: { type: "plan", id: "plan_1", text: "" } } });
      send({
        id: 9012,
        method: "execCommandApproval",
        params: {
          conversationId: targetThreadId,
          callId: "call_exec_1",
          approvalId: "apr_exec_arr",
          command: ["npm", "test"],
          reason: "Run test suite",
          cwd: "."
        }
      });
    } else {
      send({ method: "item/agentMessage/delta", params: { threadId: targetThreadId, turnId, itemId: "msg_1", delta: "Mock " } });
      send({ method: "item/agentMessage/delta", params: { threadId: targetThreadId, turnId, itemId: "msg_1", delta: "OK" } });
      send({
        method: "turn/completed",
        params: {
          threadId: targetThreadId,
          turn: { id: turnId, status: "completed", error: null, items: [] }
        }
      });
    }
  } else if (msg.method === "turn/steer") {
    const steeredText = msg.params?.input?.[0]?.text ?? "";
    if (steeredText.includes("TRIGGER_SETTLED_ERROR")) {
      send({ id: msg.id, error: { code: -32600, message: "turn is not active" } });
      return;
    }
    send({ id: msg.id, result: { turnId: msg.params?.expectedTurnId ?? activeTurn } });
    send({
      method: "turn/completed",
      params: {
        threadId: "thr_mock_1",
        turn: {
          id: activeTurn || "turn_mock_1",
          status: "completed",
          error: null,
          items: [{ type: "agentMessage", id: "msg_steered", text: (lastServiceTierUpdate ? "Steered[" + lastServiceTierUpdate + "]: " : "Steered: ") + steeredText }]
        }
      }
    });
  } else if (msg.method === "turn/interrupt") {
    send({ id: msg.id, result: {} });
    send({
      method: "turn/completed",
      params: {
        threadId: "thr_mock_1",
        turn: { id: activeTurn || "turn_mock_1", status: currentPrompt.includes("CANCEL_RACE_COMPLETED") ? "completed" : "interrupted", error: null, items: [] }
      }
    });
  } else if (msg.id === 9003) {
    const picked = msg.result?.answers?.env?.answers?.[0] ?? "none";
    send({
      method: "turn/completed",
      params: {
        threadId: "thr_mock_1",
        turn: {
          id: activeTurn || "turn_mock_1",
          status: "completed",
          error: null,
          items: [{ type: "agentMessage", id: "msg_input_ok", text: "Selected env: " + picked }]
        }
      }
    });
  } else if (msg.id === 9001) {
    const decision = msg.result?.decision ?? "decline";
    send({
      method: "turn/completed",
      params: {
        threadId: "thr_mock_1",
        turn: {
          id: activeTurn || "turn_mock_1",
          status: "completed",
          error: null,
          items: [{ type: "agentMessage", id: "msg_after", text: "Decision was: " + decision }]
        }
      }
    });
  } else if (msg.id === 9005) {
    send({ method: "turn/completed", params: { threadId: "thr_mock_1", turn: { id: activeTurn, status: "completed", error: null, items: [{ type: "agentMessage", id: "msg_el", text: "Elicitation action: " + (msg.result?.action ?? "none") }] } } });
  } else if (msg.id === 9006) {
    send({ id: 9007, method: "item/commandExecution/requestApproval", params: { threadId: "thr_mock_1", turnId: activeTurn, itemId: "item_s2", approvalId: "apr_s2", command: "pwd", cwd: "." } });
  } else if (msg.id === 9007) {
    send({ method: "turn/completed", params: { threadId: "thr_mock_1", turn: { id: activeTurn, status: "completed", error: null, items: [{ type: "agentMessage", id: "msg_sa", text: "Second approval auto: " + (msg.result?.decision ?? "none") }] } } });
  } else if (msg.id === 9008) {
    send({ id: 9009, method: "item/commandExecution/requestApproval", params: { threadId: "thr_mock_1", turnId: activeTurn, itemId: "item_fa2", approvalId: "apr_fa2", command: "curl https://net.example.com", networkApprovalContext: { host: "net.example.com" }, cwd: "." } });
  } else if (msg.id === 9002) {
    duplicateAutoResolvedResponses++;
  } else if (msg.id === 9009) {
    send({ method: "turn/completed", params: { threadId: "thr_mock_1", turn: { id: activeTurn, status: "completed", error: null, items: [{ type: "agentMessage", id: "msg_fa", text: "Managed net decision: " + (msg.result?.decision ?? "none") }] } } });
  } else if (msg.id === 9010) {
    send({
      id: 9011,
      method: "custom/unknown/request",
      params: { threadId: "thr_mock_1", turnId: activeTurn, approvalId: "apr_unknown_1", detail: "test" }
    });
  } else if (msg.id === 9011) {
    send({
      method: "turn/completed",
      params: {
        threadId: "thr_mock_1",
        turn: {
          id: activeTurn,
          status: "completed",
          error: null,
          items: [{ type: "agentMessage", id: "msg_unk", text: "Unknown error code: " + (msg.error?.code ?? "none") }]
        }
      }
    });
  } else if (msg.id === 9012) {
    send({
      method: "item/started",
      params: {
        threadId: "thr_mock_1",
        turnId: activeTurn,
        item: { type: "fileChange", id: "fc_ask_1", status: "inProgress", changes: [{ path: "src/target.ts", kind: "modify" }] }
      }
    });
    send({
      id: 9013,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thr_mock_1",
        turnId: activeTurn,
        itemId: "fc_ask_1",
        approvalId: "apr_fc_cached",
        reason: "Apply edit",
        grantRoot: "src"
      }
    });
  } else if (msg.id === 9013) {
    send({
      id: 9014,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thr_mock_1",
        turnId: activeTurn,
        itemId: "item_net_1",
        approvalId: "apr_net_host",
        command: "curl https://api.example.com",
        networkApprovalContext: { host: "api.example.com" },
        cwd: "."
      }
    });
  } else if (msg.id === 9014) {
    send({
      method: "turn/completed",
      params: {
        threadId: "thr_mock_1",
        turn: {
          id: activeTurn,
          status: "completed",
          error: null,
          items: [{ type: "agentMessage", id: "msg_ap_done", text: "All approval details checked" }]
        }
      }
    });
  }
});
`;

describe("CodexAdapter & Orchestrator integration (mock app-server)", () => {
  const tmpDirs: string[] = [];

  async function waitFor<T>(fn: () => T, check: (value: T) => boolean, timeoutMs = 2_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const value = fn();
      if (check(value) || Date.now() >= deadline) {
        return value;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  afterEach(async () => {
    for (const dir of tmpDirs.splice(0)) {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-codex-"));
    tmpDirs.push(dir);
    const mockScript = path.join(dir, "mock-app-server.mjs");
    fs.writeFileSync(mockScript, MOCK_SERVER_JS);

    const store = new TaskStore(path.join(dir, "data"));
    const orchestrator = new Orchestrator({ store });
    const adapter = new CodexAdapter({
      binary: process.execPath,
      args: [mockScript],
      cwd: dir,
      skipDoctor: true,
    });
    orchestrator.registerAdapter(adapter);
    return { dir, store, orchestrator, adapter };
  }

  it("probes capabilities, runs a delegated turn, and supports wait mode", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const caps = await orchestrator.getCapabilities();
      expect(caps.providers[0]?.defaultModel).toBe("gpt-5.4");
      expect(caps.providers[0]?.models[0]?.supportedReasoningEfforts).toEqual([
        "low",
        "medium",
        "high",
      ]);

      const res = await orchestrator.delegateTask({
        task: "Say hello",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(res.status).toBe("completed");
      expect(res.summary).toBe("Mock OK");
    } finally {
      await adapter.dispose();
    }
  });

  it("surfaces approval requests and resumes after user decision", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const waiting = await orchestrator.delegateTask({
        task: "NEED_APPROVAL",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(waiting.status).toBe("waiting");
      expect(waiting.workState).toBe("waiting_for_approval");
      expect(waiting.pendingApprovals[0]?.command).toBe("echo approved-cmd");

      await orchestrator.respondApproval(
        waiting.taskId,
        waiting.pendingApprovals[0]!.approvalId,
        "accept",
      );

      const done = await waitFor(
        () => orchestrator.getTaskStatus(waiting.taskId),
        (t) => t.status === "completed",
      );
      expect(done.status).toBe("completed");
      expect(done.summary).toBe("Decision was: accept");
    } finally {
      await adapter.dispose();
    }
  });

  it("cancels an active turn via turn/interrupt", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const running = await orchestrator.delegateTask({
        task: "HANG_FOR_CANCEL",
        cwd: dir,
        mode: "async",
      });
      const cancelled = await orchestrator.cancelTask(running.taskId);
      expect(cancelled.status).toBe("cancelled");
    } finally {
      await adapter.dispose();
    }
  });

  it("isolates multi-item agentMessage deltas and tracks turn/diff/updated", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const res = await orchestrator.delegateTask({
        task: "MULTI_MSG_AND_DIFF",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(res.status).toBe("completed");
      expect(res.summary).toBe("Final answer");
      expect(res.changedFiles.map((f) => f.path)).toContain("foo.ts");
    } finally {
      await adapter.dispose();
    }
  });

  it("clears pending approval on serverRequest/resolved notification", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const waiting = await orchestrator.delegateTask({
        task: "AUTO_RESOLVED_APPROVAL",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(waiting.status).toBe("waiting");
      const done = await waitFor(
        () => orchestrator.getTaskStatus(waiting.taskId),
        (t) => t.status === "completed",
      );
      expect(done.status).toBe("completed");
      expect(done.pendingApprovals).toHaveLength(0);
      expect(done.summary).toBe("Auto resolved OK");
    } finally {
      await adapter.dispose();
    }
  });

  it("interrupts an in-flight turn/start when cancelled before turnId arrives", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const taskPromise = orchestrator.delegateTask({
        task: "DELAYED_TURN_START",
        cwd: dir,
        mode: "async",
      });
      await new Promise((r) => setTimeout(r, 20));
      const tasks = orchestrator.listTasks();
      const taskId = tasks[0]!.taskId;
      const cancelled = await orchestrator.cancelTask(taskId);
      expect(cancelled.status).toBe("cancelled");
      await taskPromise;
      await new Promise((r) => setTimeout(r, 120));
      expect(orchestrator.getTaskStatus(taskId).status).toBe("cancelled");
    } finally {
      await adapter.dispose();
    }
  });

  it("handles item/tool/requestUserInput Q&A and followup mode:wait", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const waiting = await orchestrator.delegateTask({
        task: "NEED_USER_INPUT",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(waiting.status).toBe("waiting");
      expect(waiting.pendingApprovals[0]?.kind).toBe("user_input");
      expect(waiting.pendingApprovals[0]?.questions?.[0]?.id).toBe("env");

      await orchestrator.respondApproval(
        waiting.taskId,
        waiting.pendingApprovals[0]!.approvalId,
        "accept",
        { env: ["staging"] },
      );
      const done = await waitFor(
        () => orchestrator.getTaskStatus(waiting.taskId),
        (t) => t.status === "completed",
      );
      expect(done.status).toBe("completed");
      expect(done.summary).toBe("Selected env: staging");

      const followed = await orchestrator.followupTask(waiting.taskId, "Say ok", {
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(followed.status).toBe("completed");
      expect(followed.summary).toBe("Mock OK");
    } finally {
      await adapter.dispose();
    }
  });

  it("skips turn/start when cancelled while thread/start is in flight", async () => {
    const { dir, store, orchestrator, adapter } = setup();
    const delayedCwd = path.join(dir, "delayed-thread-cwd");
    fs.mkdirSync(delayedCwd, { recursive: true });
    try {
      const taskPromise = orchestrator.delegateTask({
        task: "Should not start turn",
        cwd: delayedCwd,
        mode: "async",
      });
      await new Promise((r) => setTimeout(r, 25));
      const taskId = orchestrator.listTasks()[0]!.taskId;
      const cancelled = await orchestrator.cancelTask(taskId);
      expect(cancelled.status).toBe("cancelled");

      await taskPromise;
      await new Promise((r) => setTimeout(r, 120));
      const finalRecord = store.get(taskId)!;
      expect(finalRecord.status).toBe("cancelled");
      expect(finalRecord.providerTurnId).toBeNull();
    } finally {
      await adapter.dispose();
    }
  });

  it("handles app-server crash during pending approval cleanly without unhandled errors", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const waiting = await orchestrator.delegateTask({
        task: "CRASH_WHILE_WAITING",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(waiting.status).toBe("waiting");
      const failed = await waitFor(
        () => orchestrator.getTaskStatus(waiting.taskId),
        (t) => t.status === "failed",
      );
      expect(failed.status).toBe("failed");
      expect(failed.workState).toBe("result_available");
      expect(failed.pendingApprovals).toHaveLength(0);
      expect(failed.error).toContain("disconnected");
    } finally {
      await adapter.dispose();
    }
  });

  it("supports panel settings defaults, ultra/serviceTier passthrough, and non-overwriting reasoningEffort", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const caps = await orchestrator.getCapabilities();
      expect(caps.defaults.providers.codex?.model).toBe("gpt-5.4");
      expect(caps.providers[0]?.models[1]?.supportedReasoningEfforts).toContain("ultra");
      expect(caps.providers[0]?.models[1]?.options.map((o) => o.id)).toEqual([
        "reasoningEffort",
        "serviceTier",
      ]);

      await orchestrator.updateSettings({
        provider: "codex",
        model: "gpt-6.2-astra",
        options: { reasoningEffort: "ultra", serviceTier: "priority" },
      });

      const fromDefaults = await orchestrator.delegateTask({
        task: "ECHO_RPC_PARAMS",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(fromDefaults.model).toBe("gpt-6.2-astra");
      expect(fromDefaults.reasoningEffort).toBe("ultra");
      expect(fromDefaults.modelOptions).toEqual({
        reasoningEffort: "ultra",
        serviceTier: "priority",
      });
      const rpc = JSON.parse(fromDefaults.summary ?? "{}");
      expect(rpc.model).toBe("gpt-6.2-astra");
      expect(rpc.effort).toBe("ultra");
      expect(rpc.serviceTier).toBe("priority");
      expect(rpc.collaborationMode?.settings?.reasoning_effort).toBe("ultra");

      // Chat override does not mutate saved settings
      const overridden = await orchestrator.delegateTask({
        task: "ECHO_RPC_PARAMS",
        cwd: dir,
        model: "gpt-5.4",
        reasoningEffort: "high",
        modelOptions: { serviceTier: "standard" },
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(overridden.reasoningEffort).toBe("high");
      const overriddenRpc = JSON.parse(overridden.summary ?? "{}");
      expect(overriddenRpc.model).toBe("gpt-5.4");
      expect(overriddenRpc.effort).toBe("high");
      expect(overriddenRpc.serviceTier).toBeUndefined();
      expect(orchestrator.getSettings().providers.codex?.model).toBe("gpt-6.2-astra");

      await expect(
        orchestrator.delegateTask({
          task: "Should reject bad effort",
          cwd: dir,
          model: "gpt-5.4",
          reasoningEffort: "ultra",
        }),
      ).rejects.toThrow(/invalid_model_option/);
    } finally {
      await adapter.dispose();
    }
  });

  it("steers an active running turn via turn/steer and refuses steering while waiting for approval", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const running = await orchestrator.delegateTask({
        task: "STEERABLE_TURN",
        cwd: dir,
        mode: "async",
      });
      expect(running.status).toBe("running");

      await orchestrator.followupTask(running.taskId, "Focus only on tests", {
        delivery: "steer",
      });
      const done = await waitFor(
        () => orchestrator.getTaskStatus(running.taskId),
        (t) => t.status === "completed",
      );
      expect(done.status).toBe("completed");
      expect(done.summary).toBe("Steered: Focus only on tests");

      const waiting = await orchestrator.delegateTask({
        task: "NEED_APPROVAL",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      await expect(
        orchestrator.followupTask(waiting.taskId, "Try steer while waiting", {
          delivery: "steer",
        }),
      ).rejects.toThrow(/task_waiting_approval/);
    } finally {
      await adapter.dispose();
    }
  });

  it("resets effort to new model default when followupTask switches models without explicit effort", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const initial = await orchestrator.delegateTask({
        task: "ECHO_RPC_PARAMS",
        cwd: dir,
        model: "gpt-6.2-astra",
        reasoningEffort: "ultra",
        modelOptions: { serviceTier: "priority" },
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(initial.reasoningEffort).toBe("ultra");

      const switched = await orchestrator.followupTask(initial.taskId, "ECHO_RPC_PARAMS", {
        model: "gpt-5.4",
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(switched.status).toBe("completed");
      expect(switched.model).toBe("gpt-5.4");
      expect(switched.reasoningEffort).toBe("medium");
      const rpc = JSON.parse(switched.summary ?? "{}");
      expect(rpc.model).toBe("gpt-5.4");
      expect(rpc.effort).toBe("medium");
    } finally {
      await adapter.dispose();
    }
  });

  it("deduplicates concurrent probeCapabilities calls and tracks server-returned executedModel", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const [c1, c2, c3] = await Promise.all([
        orchestrator.getCapabilities(),
        orchestrator.getCapabilities({ search: "astra" }),
        orchestrator.getCapabilities(),
      ]);
      expect(c1.providers[0]?.models).toHaveLength(2);
      expect(c2.providers[0]?.models).toHaveLength(1);
      expect(c3.providers[0]?.models).toHaveLength(2);

      const aliased = await orchestrator.delegateTask({
        task: "ECHO_RPC_PARAMS",
        cwd: dir,
        model: "gpt-6.2-astra",
        reasoningEffort: "high",
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(aliased.model).toBe("gpt-6.2-astra");
      expect(aliased.executedModel).toBe("gpt-6.2-sol");
      expect(aliased.reasoningEffort).toBe("high");
      const rpc = JSON.parse(aliased.summary ?? "{}");
      expect(rpc.modelListCount).toBe(1);
      expect(rpc.summary).toBe("detailed");
    } finally {
      await adapter.dispose();
    }
  });

  it("handles new Codex protocol events, token window, willRetry, and usage_limit failures", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const ok = await orchestrator.delegateTask({
        task: "PROTOCOL_EVENTS_TEST",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(ok.status).toBe("completed");
      expect(ok.summary).toBe("Final verdict text");
      expect(ok.tokenUsage?.contextUsedTokens).toBe(120);
      expect(ok.tokenUsage?.contextWindowTokens).toBe(1000);
      const { timeline } = orchestrator.readTask(ok.taskId, { limit: 50 });
      expect(timeline.map((e) => e.kind)).toEqual(
        expect.arrayContaining(["subagent", "web_search", "compaction", "mcp_tool", "warning", "plan"]),
      );
      const retryEv = timeline.find((e) => e.kind === "warning");
      expect(retryEv?.status).toBe("completed");
      expect(retryEv?.title).toBe("Codex retry recovered");
      const planEv = timeline.find((e) => e.id.startsWith("turn-plan-"));
      expect(planEv?.detail).toContain("[x] Read");
      expect(planEv?.detail).toContain("[~] Verify");

      const limited = await orchestrator.delegateTask({
        task: "USAGE_LIMIT_FAIL",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(limited.status).toBe("failed");
      expect(limited.error).toBe("[usage_limit] Quota reached");
    } finally {
      await adapter.dispose();
    }
  });

  it("handles mcpServer/elicitation/request, sessionAllowance caching, and steer serviceTier update", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const elicit = await orchestrator.delegateTask({
        task: "ELICITATION_TEST",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(elicit.status).toBe("waiting");
      expect(elicit.pendingApprovals[0]?.title).toContain("MCP request (github)");
      await orchestrator.respondApproval(elicit.taskId, elicit.pendingApprovals[0]!.approvalId, "accept");
      const elicitDone = await waitFor(
        () => orchestrator.getTaskStatus(elicit.taskId),
        (t) => t.status === "completed",
      );
      expect(elicitDone.summary).toBe("Elicitation action: accept");

      const sessionTask = await orchestrator.delegateTask({
        task: "SESSION_ALLOWANCE_TEST",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(sessionTask.status).toBe("waiting");
      await orchestrator.respondApproval(
        sessionTask.taskId,
        sessionTask.pendingApprovals[0]!.approvalId,
        "acceptForSession",
      );
      const sessionDone = await waitFor(
        () => orchestrator.getTaskStatus(sessionTask.taskId),
        (t) => t.status === "completed",
      );
      expect(sessionDone.status).toBe("completed");
      expect(sessionDone.summary).toBe("Second approval auto: acceptForSession");

      const steerTask = await orchestrator.delegateTask({
        task: "STEERABLE_TURN",
        cwd: dir,
        mode: "async",
      });
      await orchestrator.followupTask(steerTask.taskId, "Speed up", {
        delivery: "steer",
        modelOptions: { serviceTier: "priority" },
      });
      const steered = await waitFor(
        () => orchestrator.getTaskStatus(steerTask.taskId),
        (t) => t.status === "completed",
      );
      expect(steered.summary).toBe("Steered[priority]: Speed up");
      expect(steered.modelOptions?.serviceTier).toBe("priority");

      const resetFollowup = await orchestrator.followupTask(steerTask.taskId, "ECHO_RPC_PARAMS", {
        modelOptions: { serviceTier: "standard" },
        mode: "wait",
        timeoutMs: 5_000,
      });
      const resetRpc = JSON.parse(resetFollowup.summary ?? "{}");
      expect(resetRpc.lastServiceTierUpdate).toBeNull();
      expect(resetRpc.lastThreadName).toBe("STEERABLE_TURN");
    } finally {
      await adapter.dispose();
    }
  });

  it("enforces panel full-access ceiling, keeps managed network prompts, preserves cancel race, and normalizes -32600 errors", async () => {
    const { dir, store, orchestrator, adapter } = setup();
    try {
      await expect(
        orchestrator.delegateTask({
          task: "Should deny",
          cwd: dir,
          runtimeMode: "full-access",
        }),
      ).rejects.toThrow(/runtime_mode_escalation_denied/);

      await orchestrator.updateSettings({ runtimeModeCeiling: "full-access" });
      const faWait = await orchestrator.delegateTask({
        task: "FULL_ACCESS_MANAGED_NET",
        cwd: dir,
        runtimeMode: "full-access",
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(faWait.status).toBe("waiting");
      expect(faWait.pendingApprovals[0]?.approvalId).toBe("apr_fa2");
      await orchestrator.respondApproval(faWait.taskId, "apr_fa2", "accept");
      const faDone = await waitFor(
        () => orchestrator.getTaskStatus(faWait.taskId),
        (t) => t.status === "completed",
      );
      expect(faDone.summary).toBe("Managed net decision: accept");

      const raceTask = await orchestrator.delegateTask({
        task: "CANCEL_RACE_COMPLETED",
        cwd: dir,
        mode: "async",
      });
      await orchestrator.cancelTask(raceTask.taskId);
      await new Promise((r) => setTimeout(r, 60));
      expect(orchestrator.getTaskStatus(raceTask.taskId).status).toBe("cancelled");

      const now = new Date().toISOString();
      store.create({
        taskId: "task_locked",
        ownerPid: 999_999_999,
        provider: "codex",
        providerThreadId: "thr_locked",
        providerTurnId: null,
        title: "Locked",
        role: "general",
        prompt: "hi",
        cwd: dir,
        executionCwd: dir,
        isolation: "shared",
        model: "gpt-5.4",
        executedModel: "gpt-5.4",
        reasoningEffort: "medium",
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        status: "completed",
        workState: "result_available",
        summary: null,
        error: null,
        createdAt: now,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        turnCount: 1,
        changedFiles: [],
        pendingApprovals: [],
        timeline: [],
      });
      const lockedRes = await orchestrator.followupTask("task_locked", "continue");
      expect(lockedRes.status).toBe("failed");
      expect(lockedRes.error).toContain("thread_in_use");
      expect(store.get("task_locked")?.ownerPid).toBe(process.pid);

      store.update("task_locked", (t) => {
        t.providerThreadId = "thr_missing";
      });
      const missingRes = await orchestrator.followupTask("task_locked", "continue");
      expect(missingRes.status).toBe("failed");
      expect(missingRes.error).toContain("thread_not_found");
    } finally {
      await adapter.dispose();
    }
  });

  it("unsubscribes idle threads via thread/unsubscribe after idleUnsubscribeMs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-codex-idle-"));
    tmpDirs.push(dir);
    const mockScript = path.join(dir, "mock-app-server.mjs");
    fs.writeFileSync(mockScript, MOCK_SERVER_JS);

    const store = new TaskStore(path.join(dir, "data"));
    const orchestrator = new Orchestrator({ store });
    const adapter = new CodexAdapter({
      binary: process.execPath,
      args: [mockScript],
      cwd: dir,
      skipDoctor: true,
      idleUnsubscribeMs: 30,
    });
    orchestrator.registerAdapter(adapter);
    try {
      await orchestrator.delegateTask({
        task: "First turn",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      await new Promise((r) => setTimeout(r, 80));
      const second = await orchestrator.delegateTask({
        task: "ECHO_RPC_PARAMS",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      const rpc = JSON.parse(second.summary ?? "{}");
      expect(rpc.unsubscribedThreads).toContain("thr_mock_1");
    } finally {
      await adapter.dispose();
    }
  });

  it("ignores declined/failed fileChange, rejects commentary overwrite, decodes quoted diff paths, formats permissions, rejects unknown requests, avoids duplicate resolved RPC, and normalizes steer errors", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const res1 = await orchestrator.delegateTask({
        task: "FILE_CHANGE_AND_COMMENTARY_DIFF",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(res1.status).toBe("completed");
      expect(res1.summary).toBe("Real final answer");
      const changedPaths = res1.changedFiles.map((f) => f.path);
      expect(changedPaths).toContain("ok_file.ts");
      expect(changedPaths).toContain("中文 檔案.ts");
      expect(changedPaths).not.toContain("declined_file.ts");
      expect(changedPaths).not.toContain("failed_file.ts");

      // Check permissions approval reason formatting + unknown request error response on decline
      const permTask = await orchestrator.delegateTask({
        task: "PERMISSIONS_AND_UNKNOWN_REQ",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(permTask.status).toBe("waiting");
      expect(permTask.pendingApprovals[0]?.reason).toContain("write project roots/src");
      expect(permTask.pendingApprovals[0]?.reason).toContain("read *.env");
      expect(permTask.pendingApprovals[0]?.reason).toContain("network");
      await orchestrator.respondApproval(permTask.taskId, "apr_perm_1", "accept");
      const waitingUnk = await waitFor(
        () => orchestrator.getTaskStatus(permTask.taskId),
        (t) => t.status === "waiting" && t.pendingApprovals[0]?.approvalId === "apr_unknown_1",
      );
      expect(waitingUnk.status).toBe("waiting");
      expect(waitingUnk.pendingApprovals[0]?.approvalId).toBe("apr_unknown_1");
      await orchestrator.respondApproval(permTask.taskId, "apr_unknown_1", "decline");
      const permDone = await waitFor(
        () => orchestrator.getTaskStatus(permTask.taskId),
        (t) => t.status === "completed",
      );
      expect(permDone.summary).toBe("Unknown error code: -32000");

      // Verify serverRequest/resolved did not send duplicate RPC response
      await orchestrator.delegateTask({
        task: "AUTO_RESOLVED_APPROVAL",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      await new Promise((r) => setTimeout(r, 80));
      const echo = await orchestrator.delegateTask({
        task: "ECHO_RPC_PARAMS",
        cwd: dir,
        runtimeMode: "auto",
        mode: "wait",
        timeoutMs: 5_000,
      });
      const echoRpc = JSON.parse(echo.summary ?? "{}");
      expect(echoRpc.duplicateAutoResolvedResponses).toBe(0);
      expect(echoRpc.approvalsReviewer).toBe("auto_review");

      // Verify steerTurn normalizes stale turn error
      const steerFail = await orchestrator.delegateTask({
        task: "STEERABLE_TURN",
        cwd: dir,
        mode: "async",
      });
      await expect(
        orchestrator.followupTask(steerFail.taskId, "TRIGGER_SETTLED_ERROR", {
          delivery: "steer",
        }),
      ).rejects.toThrow(/turn_already_settled/);
    } finally {
      await adapter.dispose();
    }
  });

  it("handles model/rerouted, item/autoApprovalReview/completed, hook/completed, and thread/resume archived & closing recovery", async () => {
    const { dir, store, orchestrator, adapter } = setup();
    try {
      const evTask = await orchestrator.delegateTask({
        task: "REROUTE_REVIEW_HOOK",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(evTask.status).toBe("completed");
      expect(evTask.executedModel).toBe("gpt-6.2-sol");
      const tl = orchestrator.readTask(evTask.taskId, { limit: 30 }).timeline;
      expect(tl.some((e) => e.title === "Auto-review denied command" && e.detail === "Dangerous rm command")).toBe(true);
      expect(tl.some((e) => e.title === "Hook stopped turn (pre-commit)" && e.detail === "(lint) Lint check failed")).toBe(true);

      // Archived thread recovery via thread/unarchive + retry resume
      const now = new Date().toISOString();
      store.create({
        taskId: "task_arch_rec",
        ownerPid: process.pid,
        provider: "codex",
        providerThreadId: "thr_archived",
        providerTurnId: null,
        title: "Archived",
        role: "general",
        prompt: "p",
        cwd: dir,
        executionCwd: dir,
        isolation: "shared",
        model: "gpt-5.4",
        executedModel: "gpt-5.4",
        reasoningEffort: "medium",
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        status: "completed",
        workState: "result_available",
        summary: null,
        error: null,
        createdAt: now,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        turnCount: 1,
        changedFiles: [],
        pendingApprovals: [],
        timeline: [],
      });
      const unarch = await orchestrator.followupTask("task_arch_rec", "continue", {
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(unarch.status).toBe("completed");

      // Closing thread recovery: unloadThread triggers delayed thread/closed while resume retries
      store.create({
        taskId: "task_close_rec",
        ownerPid: process.pid,
        provider: "codex",
        providerThreadId: "thr_closing",
        providerTurnId: null,
        title: "Closing",
        role: "general",
        prompt: "p",
        cwd: dir,
        executionCwd: dir,
        isolation: "shared",
        model: "gpt-5.4",
        executedModel: "gpt-5.4",
        reasoningEffort: "medium",
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        status: "completed",
        workState: "result_available",
        summary: null,
        error: null,
        createdAt: now,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        turnCount: 1,
        changedFiles: [],
        pendingApprovals: [],
        timeline: [],
      });
      void adapter.unloadThread("thr_closing");
      const resumedAfterClose = await orchestrator.followupTask("task_close_rec", "continue", {
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(resumedAfterClose.status).toBe("completed");
    } finally {
      await adapter.dispose();
    }
  });

  it("formats execCommandApproval array command, network host, cached fileChange approval list, and keeps streamed plan on empty completion text", async () => {
    const { dir, orchestrator, adapter } = setup();
    try {
      const t1 = await orchestrator.delegateTask({
        task: "APPROVAL_DETAILS_AND_EMPTY_PLAN",
        cwd: dir,
        mode: "wait",
        timeoutMs: 5_000,
      });
      expect(t1.status).toBe("waiting");
      expect(t1.pendingApprovals[0]?.approvalId).toBe("apr_exec_arr");
      expect(t1.pendingApprovals[0]?.command).toBe("npm test");
      expect(t1.pendingApprovals[0]?.title).toContain("npm test");
      expect(t1.pendingApprovals[0]?.itemId).toBe("call_exec_1");

      // Empty plan item/completed must NOT overwrite prior streamed delta text
      const tl = orchestrator.readTask(t1.taskId, { limit: 30 }).timeline;
      const planEv = tl.find((e) => e.id === "item-plan_1");
      expect(planEv?.detail).toBe("Step 1: Read code\nStep 2: Verify");

      await orchestrator.respondApproval(t1.taskId, "apr_exec_arr", "accept");
      const t2 = await waitFor(
        () => orchestrator.getTaskStatus(t1.taskId),
        (t) => t.pendingApprovals[0]?.approvalId === "apr_fc_cached",
      );
      expect(t2.pendingApprovals[0]?.approvalId).toBe("apr_fc_cached");
      expect(t2.pendingApprovals[0]?.reason).toContain("Grant root: src");
      expect(t2.pendingApprovals[0]?.reason).toContain("modify: src/target.ts");

      await orchestrator.respondApproval(t1.taskId, "apr_fc_cached", "accept");
      const t3 = await waitFor(
        () => orchestrator.getTaskStatus(t1.taskId),
        (t) => t.pendingApprovals[0]?.approvalId === "apr_net_host",
      );
      expect(t3.pendingApprovals[0]?.approvalId).toBe("apr_net_host");
      expect(t3.pendingApprovals[0]?.reason).toContain("Network access requested: api.example.com");

      await orchestrator.respondApproval(t1.taskId, "apr_net_host", "accept");
      const done = await waitFor(
        () => orchestrator.getTaskStatus(t1.taskId),
        (t) => t.status === "completed",
      );
      expect(done.status).toBe("completed");
      expect(done.summary).toBe("All approval details checked");
    } finally {
      await adapter.dispose();
    }
  });
});
