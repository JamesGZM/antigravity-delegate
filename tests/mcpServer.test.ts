import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderAdapter } from "../src/core/adapter.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { TaskStore } from "../src/core/store.js";
import { APP_RESOURCE_URI, createDelegateMcpServer } from "../src/server/index.js";

describe("MCP Server registration & UI metadata", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("exposes model tools, app-only visibility, Antigravity entrypoints, and ui:// resource", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-"));
    tmpDirs.push(dir);
    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({ store });
    const server = createDelegateMcpServer({
      orchestrator,
      loadAppHtml: async () => "<!doctype html><html><body>ok</body></html>",
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));

      expect(byName.has("orchestrator_capabilities")).toBe(true);
      expect(byName.has("delegate_task")).toBe(true);
      expect(byName.has("task_diff")).toBe(true);
      expect(byName.has("open_delegate_panel")).toBe(true);

      const diffAnnotations = byName.get("task_diff")?.annotations as Record<string, unknown>;
      expect(diffAnnotations?.readOnlyHint).toBe(true);

      const delegateMeta = byName.get("delegate_task")?._meta as Record<string, unknown>;
      expect((delegateMeta?.ui as { resourceUri?: string })?.resourceUri).toBe(APP_RESOURCE_URI);

      const panelMeta = byName.get("open_delegate_panel")?._meta as Record<string, unknown>;
      expect(panelMeta?.["com.google.antigravity/ui"]).toEqual({
        entrypoints: [
          { type: "aux_pane", title: "Delegate" },
          { type: "global", title: "Delegate" },
        ],
      });

      for (const appOnlyTool of [
        "app_respond_approval",
        "app_get_capabilities",
        "app_get_settings",
        "app_update_settings",
      ]) {
        const meta = byName.get(appOnlyTool)?._meta as Record<string, unknown>;
        expect((meta?.ui as { visibility?: string[] })?.visibility).toEqual(["app"]);
      }

      const updateRes = await client.callTool({
        name: "app_update_settings",
        arguments: {
          provider: "codex",
          runtimeModeCeiling: "full-access",
          model: "gpt-6.2-astra",
          options: { reasoningEffort: "ultra", serviceTier: "priority" },
        },
      });
      expect(updateRes.isError).not.toBe(true);
      const settingsRes = await client.callTool({ name: "app_get_settings", arguments: {} });
      const settingsContent = settingsRes.content as Array<{ text: string }>;
      const settingsJson = JSON.parse(settingsContent[0]!.text) as {
        settings: {
          runtimeModeCeiling: string;
          providers: { codex: { model: string; options: Record<string, unknown> } };
        };
      };
      expect(settingsJson.settings.runtimeModeCeiling).toBe("full-access");
      expect(settingsJson.settings.providers.codex.model).toBe("gpt-6.2-astra");
      expect(settingsJson.settings.providers.codex.options).toEqual({
        reasoningEffort: "ultra",
        serviceTier: "priority",
      });

      const pluginJson = JSON.parse(
        fs.readFileSync(path.resolve("plugin-meta/plugin.json"), "utf8"),
      ) as { name: string };
      const mcpConfig = JSON.parse(
        fs.readFileSync(path.resolve("plugin-meta/mcp_config.json"), "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      const serverKeys = Object.keys(mcpConfig.mcpServers);
      expect(serverKeys.length).toBeGreaterThan(0);
      for (const serverKey of serverKeys) {
        for (const tool of tools) {
          const qualified = `mcp_${pluginJson.name}_${serverKey}_${tool.name}`;
          expect(qualified).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
        }
      }

      const res = await client.readResource({ uri: APP_RESOURCE_URI });
      expect(res.contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
      expect((res.contents[0] as { text?: string })?.text).toContain("<!doctype html>");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps read-only shared reviews free of dirty workspace changedFiles and compacts follow-up payloads", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-review-"));
    tmpDirs.push(dir);

    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    fs.writeFileSync(path.join(repoDir, "tracked.txt"), "base\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, encoding: "utf8" });

    // Simulate a dirty workspace with 25 uncommitted files before running a read-only review.
    fs.writeFileSync(path.join(repoDir, "tracked.txt"), "modified\n");
    for (let i = 0; i < 25; i++) {
      fs.writeFileSync(path.join(repoDir, `dirty_${i}.txt`), `dirty ${i}\n`);
    }

    const hugeSummary = `LARGE_TURN1_SUMMARY_${"A".repeat(5500)}`;
    const hugeEventDetail = `LARGE_EVENT_DETAIL_${"B".repeat(4200)}`;
    let turnNumber = 0;

    const mockAdapter: ProviderAdapter = {
      id: "codex",
      displayName: "Codex",
      async probeCapabilities() {
        return {
          provider: "codex",
          displayName: "Codex",
          available: true,
          authenticated: true,
          authMessage: "Authenticated",
          supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
          supportedInteractionModes: ["plan", "default"],
          defaultModel: "gpt-5.4",
          models: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              description: "Test model",
              isDefault: true,
              supportedReasoningEfforts: ["medium", "high"],
              defaultReasoningEffort: "high",
              options: [],
            },
          ],
        };
      },
      async startTurn(input, onEvent) {
        turnNumber += 1;
        const currentTurn = turnNumber;
        onEvent({
          type: "thread.ready",
          providerThreadId: input.providerThreadId ?? "thread_mock_1",
          executedModel: "gpt-5.4",
          reasoningEffort: "high",
        });
        onEvent({ type: "turn.started", providerTurnId: `turn_mock_${currentTurn}` });

        if (currentTurn === 1) {
          onEvent({
            type: "timeline.upsert",
            event: {
              id: "cmd-large-1",
              timestamp: new Date().toISOString(),
              kind: "command",
              title: "/bin/zsh -lc 'echo check'",
              command: `/bin/zsh -lc '${"x".repeat(300)}'`,
              detail: hugeEventDetail,
              status: "completed",
            },
          });
          onEvent({
            type: "timeline.upsert",
            event: {
              id: "msg-large-1",
              timestamp: new Date().toISOString(),
              kind: "message",
              title: "Assistant response",
              detail: hugeSummary,
              status: "completed",
            },
          });
          setTimeout(() => {
            onEvent({
              type: "turn.finished",
              status: "completed",
              summary: hugeSummary,
            });
          }, 15);
        }

        return {
          providerThreadId: input.providerThreadId ?? "thread_mock_1",
          providerTurnId: `turn_mock_${currentTurn}`,
        };
      },
      async interruptTurn() {},
      async respondApproval() {
        return false;
      },
      async dispose() {},
    };

    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({
      store,
      waitScriptPath: path.join(dir, "delegate-wait.mjs"),
    });
    orchestrator.registerAdapter(mockAdapter);

    const server = createDelegateMcpServer({
      orchestrator,
      loadAppHtml: async () => "<!doctype html><html><body>ok</body></html>",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const turn1Res = await client.callTool({
        name: "delegate_task",
        arguments: {
          task: "Review dirty workspace read-only",
          cwd: repoDir,
          role: "review",
          isolation: "shared",
          mode: "wait",
          timeoutMs: 5000,
        },
      });
      expect(turn1Res.isError).not.toBe(true);
      const turn1Sc = turn1Res.structuredContent as {
        task: { taskId: string; changedFiles: unknown[]; changedFilesCount: number };
      };
      const taskId = turn1Sc.task.taskId;

      const statusRes = await client.callTool({ name: "task_status", arguments: { taskId } });
      const statusSc = statusRes.structuredContent as {
        task: { changedFiles: unknown[]; changedFilesCount: number };
      };
      expect(statusSc.task.changedFiles).toEqual([]);
      expect(statusSc.task.changedFilesCount).toBe(0);

      const diffRes = await client.callTool({ name: "task_diff", arguments: { taskId } });
      const diffSc = diffRes.structuredContent as {
        files: unknown[];
        scope: string;
        workspaceChangedFilesCount: number;
      };
      expect(diffSc.files).toEqual([]);
      expect(diffSc.scope).toBe("task");
      expect(diffSc.workspaceChangedFilesCount).toBeGreaterThanOrEqual(25);

      const statusAfterDiff = await client.callTool({ name: "task_status", arguments: { taskId } });
      const statusAfterDiffSc = statusAfterDiff.structuredContent as {
        task: { changedFiles: unknown[]; changedFilesCount: number };
      };
      expect(statusAfterDiffSc.task.changedFiles).toEqual([]);
      expect(statusAfterDiffSc.task.changedFilesCount).toBe(0);

      const followupRes = await client.callTool({
        name: "task_followup",
        arguments: {
          taskId,
          prompt: "Follow-up Round 2 check",
          mode: "async",
        },
      });
      expect(followupRes.isError).not.toBe(true);
      const followupSc = followupRes.structuredContent as {
        task: {
          summary: string | null;
          recentEvents: Array<{ detail?: string; command?: string }>;
          watchCommand?: string;
        };
        viewMode: string;
      };
      expect(followupSc.viewMode).toBe("inline");
      expect(followupSc.task.summary).toBeNull();
      expect(followupSc.task.recentEvents.length).toBeLessThanOrEqual(3);
      for (const ev of followupSc.task.recentEvents) {
        if (ev.detail !== undefined) {
          expect(ev.detail.length).toBeLessThanOrEqual(260);
        }
        if (ev.command !== undefined) {
          expect(ev.command.length).toBeLessThanOrEqual(210);
        }
      }

      const textContent = (followupRes.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(Buffer.byteLength(textContent, "utf8")).toBeLessThan(2000);
      const parsedText = JSON.parse(textContent) as Record<string, unknown>;
      expect(typeof parsedText.watchCommand).toBe("string");
      expect(parsedText.watchCommand as string).toContain("--min-turn 2");
      expect("recentEvents" in parsedText).toBe(false);
      expect(textContent).not.toContain("LARGE_TURN1_SUMMARY_");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("tracks baselineDirtyFiles on writable shared tasks, budgets task_read, and preserves lossless overflow summaries", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-shared-"));
    tmpDirs.push(dir);

    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    fs.writeFileSync(path.join(repoDir, "base.txt"), "base\n");
    execFileSync("git", ["add", "base.txt"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, encoding: "utf8" });

    // Pre-existing dirty files before writable task starts
    fs.writeFileSync(path.join(repoDir, "base.txt"), "dirty base\n");
    fs.writeFileSync(path.join(repoDir, "pre_dirty_1.txt"), "dirty 1\n");
    fs.writeFileSync(path.join(repoDir, "pre_dirty_2.txt"), "dirty 2\n");

    const normalSummary = `NORMAL_6KB_REVIEW_${"中".repeat(1800)}\nVerdict: REQUEST_CHANGES`;
    const hugeCjkBody = `${"審".repeat(6500)}\nEND_MARKER_Verdict: APPROVE`;
    const hugeTimelineText = `ITEM_START_${"X".repeat(1400)}_ITEM_END`;
    let turnNumber = 0;

    const mockAdapter: ProviderAdapter = {
      id: "codex",
      displayName: "Codex",
      async probeCapabilities() {
        return {
          provider: "codex",
          displayName: "Codex",
          available: true,
          authenticated: true,
          authMessage: "Authenticated",
          supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
          supportedInteractionModes: ["plan", "default"],
          defaultModel: "gpt-5.4",
          models: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              description: "Test model",
              isDefault: true,
              supportedReasoningEfforts: ["medium", "high"],
              defaultReasoningEffort: "high",
              options: [],
            },
          ],
        };
      },
      async startTurn(input, onEvent) {
        turnNumber += 1;
        const currentTurn = turnNumber;
        onEvent({
          type: "thread.ready",
          providerThreadId: input.providerThreadId ?? "thread_shared_1",
          executedModel: "gpt-5.4",
          reasoningEffort: "high",
        });
        onEvent({ type: "turn.started", providerTurnId: `turn_shared_${currentTurn}` });

        if (currentTurn === 1) {
          onEvent({
            type: "timeline.upsert",
            event: {
              id: "cmd-test-1",
              timestamp: new Date().toISOString(),
              kind: "command",
              title: "pnpm test",
              command: "pnpm test",
              detail: "All tests ran cleanly",
              exitCode: 0,
              status: "completed",
            },
          });
          onEvent({
            type: "timeline.upsert",
            event: {
              id: "msg-test-1",
              timestamp: new Date().toISOString(),
              kind: "message",
              title: "Assistant response",
              detail: hugeTimelineText,
              status: "completed",
            },
          });
          setTimeout(() => {
            onEvent({
              type: "turn.finished",
              status: "completed",
              summary: normalSummary,
            });
          }, 15);
        } else if (currentTurn === 2) {
          // Writable turn creates a new file without files.changed event and returns >18 KB CJK summary
          fs.writeFileSync(path.join(repoDir, "created_by_child.txt"), "child output\n");
          setTimeout(() => {
            onEvent({
              type: "turn.finished",
              status: "completed",
              summary: `HEAD_MARKER_${hugeCjkBody}`,
            });
          }, 15);
        }

        return {
          providerThreadId: input.providerThreadId ?? "thread_shared_1",
          providerTurnId: `turn_shared_${currentTurn}`,
        };
      },
      async interruptTurn() {},
      async respondApproval() {
        return false;
      },
      async dispose() {},
    };

    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({
      store,
      waitScriptPath: path.join(dir, "delegate-wait.mjs"),
    });
    orchestrator.registerAdapter(mockAdapter);

    const server = createDelegateMcpServer({
      orchestrator,
      loadAppHtml: async () => "<!doctype html><html><body>ok</body></html>",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Turn 1: writable shared role ("test") touching 0 files
      const turn1Res = await client.callTool({
        name: "delegate_task",
        arguments: {
          task: "Run tests on dirty repo without editing files",
          cwd: repoDir,
          role: "test",
          isolation: "shared",
          mode: "wait",
          timeoutMs: 5000,
        },
      });
      expect(turn1Res.isError).not.toBe(true);
      const turn1Sc = turn1Res.structuredContent as {
        task: {
          taskId: string;
          changedFiles: unknown[];
          changedFilesCount: number;
          recentEvents: Array<{ id: string; kind: string; status?: string }>;
        };
      };
      const taskId = turn1Sc.task.taskId;
      expect(turn1Sc.task.changedFiles).toEqual([]);
      expect(turn1Sc.task.changedFilesCount).toBe(0);
      const startEvent = turn1Sc.task.recentEvents.find((e) => e.id.startsWith("status-start-"));
      expect(startEvent?.status).toBe("completed");

      const diff1Res = await client.callTool({ name: "task_diff", arguments: { taskId } });
      const diff1Sc = diff1Res.structuredContent as {
        files: unknown[];
        scope: string;
        workspaceChangedFilesCount: number;
      };
      expect(diff1Sc.files).toEqual([]);
      expect(diff1Sc.scope).toBe("task");
      expect(diff1Sc.workspaceChangedFilesCount).toBeGreaterThanOrEqual(3);

      // Normal ~6 KB CJK summary is returned verbatim without truncation
      const status1Res = await client.callTool({ name: "task_status", arguments: { taskId } });
      const status1Text = JSON.parse(
        (status1Res.content as Array<{ type: string; text: string }>)[0]!.text,
      ) as { summary: string; summaryTruncated?: boolean; fullSummaryPath?: string };
      expect(status1Text.summary).toBe(normalSummary);
      expect(status1Text.summaryTruncated).toBeUndefined();
      expect(status1Text.fullSummaryPath).toBeUndefined();

      // task_read default view:'messages' excludes command items and pages truncated items
      const readMsgRes = await client.callTool({
        name: "task_read",
        arguments: { taskId, maxCharsPerItem: 500 },
      });
      const readMsgSc = readMsgRes.structuredContent as {
        view: string;
        items: Array<{
          id: string;
          kind: string;
          text: string;
          textTruncated: boolean;
          nextTextOffset: number | null;
        }>;
      };
      expect(readMsgSc.view).toBe("messages");
      expect(readMsgSc.items.some((it) => it.kind === "command")).toBe(false);
      const truncatedItem = readMsgSc.items.find((it) => it.id === "msg-test-1");
      expect(truncatedItem?.textTruncated).toBe(true);
      expect(truncatedItem?.nextTextOffset).toBe(500);

      const page2Res = await client.callTool({
        name: "task_read",
        arguments: {
          taskId,
          itemId: "msg-test-1",
          textOffset: truncatedItem!.nextTextOffset!,
          maxCharsPerItem: 1200,
        },
      });
      const page2Sc = page2Res.structuredContent as {
        items: Array<{ text: string; textTruncated: boolean }>;
      };
      expect(page2Sc.items[0]?.text).toContain("ITEM_END");
      expect(page2Sc.items[0]?.textTruncated).toBe(false);

      const readActivityRes = await client.callTool({
        name: "task_read",
        arguments: { taskId, view: "activity" },
      });
      const readActivitySc = readActivityRes.structuredContent as {
        items: Array<{ kind: string }>;
      };
      expect(readActivitySc.items.some((it) => it.kind === "command")).toBe(true);

      // Turn 2: creates one new file & produces >18 KB CJK summary -> lossless overflow file + head/tail preview
      const turn2Res = await client.callTool({
        name: "task_followup",
        arguments: {
          taskId,
          prompt: "Write created_by_child.txt and return long report",
          mode: "wait",
          timeoutMs: 5000,
        },
      });
      expect(turn2Res.isError).not.toBe(true);
      const turn2Sc = turn2Res.structuredContent as {
        task: {
          changedFiles: Array<{ path: string }>;
          changedFilesCount: number;
          summary: string | null;
          fullSummaryPath?: string | null;
        };
      };
      expect(turn2Sc.task.changedFiles.map((f) => f.path)).toEqual(["created_by_child.txt"]);
      expect(turn2Sc.task.changedFilesCount).toBe(1);
      expect(turn2Sc.task.fullSummaryPath).toBeTruthy();
      expect(fs.existsSync(turn2Sc.task.fullSummaryPath!)).toBe(true);
      const diskFullSummary = fs.readFileSync(turn2Sc.task.fullSummaryPath!, "utf8");
      expect(diskFullSummary).toBe(`HEAD_MARKER_${hugeCjkBody}`);
      expect(turn2Sc.task.summary).toContain("HEAD_MARKER_");
      expect(turn2Sc.task.summary).toContain("END_MARKER_Verdict: APPROVE");

      const status2Text = JSON.parse(
        (
          (await client.callTool({ name: "task_status", arguments: { taskId } }))
            .content as Array<{ type: string; text: string }>
        )[0]!.text,
      ) as { summary: string; summaryTruncated?: boolean; fullSummaryPath?: string };
      expect(status2Text.fullSummaryPath).toBe(turn2Sc.task.fullSummaryPath);
      expect(status2Text.summaryTruncated).toBe(true);
      expect(status2Text.summary).toContain("END_MARKER_Verdict: APPROVE");

      const diff2Res = await client.callTool({ name: "task_diff", arguments: { taskId } });
      const diff2Text = (diff2Res.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(diff2Text.startsWith("scope: task | isGitRepo: true")).toBe(true);
      expect(diff2Text).toContain("created_by_child.txt");
      expect(() => JSON.parse(diff2Text)).toThrow();

      const rawTask = store.get(taskId)!;
      const followupEv = rawTask.timeline.find((e) => e.id.startsWith("followup-"));
      expect(followupEv?.status).toBe("completed");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("enforces runtime ceiling step-down, refreshes baselineDirtyFiles, rejects unknown models, keeps newest in task_read, and guards stale finalizeTurn", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-guards-"));
    tmpDirs.push(dir);

    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    fs.writeFileSync(path.join(repoDir, "init.txt"), "init\n");
    execFileSync("git", ["add", "init.txt"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, encoding: "utf8" });

    const startedRuntimeModes: string[] = [];
    let emitTurn1Late: () => void = () => {
      throw new Error("Turn 3 callback not armed");
    };
    let currentTurnCount = 0;

    const mockAdapter: ProviderAdapter = {
      id: "codex",
      displayName: "Codex",
      async probeCapabilities() {
        return {
          provider: "codex",
          displayName: "Codex",
          available: true,
          authenticated: true,
          authMessage: "Authenticated",
          supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
          supportedInteractionModes: ["plan", "default"],
          defaultModel: "gpt-5.4",
          models: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              description: "Test model",
              isDefault: true,
              supportedReasoningEfforts: ["medium", "high"],
              defaultReasoningEffort: "high",
              options: [],
            },
          ],
        };
      },
      async startTurn(input, onEvent) {
        currentTurnCount += 1;
        const turnNo = currentTurnCount;
        startedRuntimeModes.push(input.runtimeMode);
        onEvent({
          type: "thread.ready",
          providerThreadId: input.providerThreadId ?? "thr_guard",
          executedModel: "gpt-5.4",
        });
        onEvent({ type: "turn.started", providerTurnId: `turn_g_${turnNo}` });

        if (turnNo === 1) {
          onEvent({
            type: "timeline.upsert",
            event: {
              id: "msg-old",
              timestamp: new Date().toISOString(),
              kind: "message",
              title: "Old",
              detail: `OLD_MSG_${"A".repeat(1500)}`,
              status: "completed",
            },
          });
          onEvent({
            type: "timeline.upsert",
            event: {
              id: "msg-mid",
              timestamp: new Date().toISOString(),
              kind: "message",
              title: "Mid",
              detail: `😀_${"B".repeat(1500)}`,
              status: "completed",
            },
          });
          onEvent({
            type: "timeline.upsert",
            event: {
              id: "msg-new",
              timestamp: new Date().toISOString(),
              kind: "message",
              title: "New",
              detail: "NEWEST_MSG",
              status: "completed",
            },
          });
          setTimeout(() => {
            onEvent({
              type: "turn.finished",
              status: "completed",
              summary: "Turn 1 done",
            });
          }, 15);
        } else if (turnNo === 2) {
          fs.writeFileSync(path.join(repoDir, "turn2_child_file.txt"), "by child\n");
          setTimeout(() => {
            onEvent({
              type: "turn.finished",
              status: "completed",
              summary: "Turn 2 done",
            });
          }, 15);
        } else if (turnNo === 3) {
          emitTurn1Late = () => {
            onEvent({
              type: "turn.finished",
              status: "completed",
              summary: "STALE_TURN_3_OVERWRITE",
            });
          };
        }

        return {
          providerThreadId: input.providerThreadId ?? "thr_guard",
          providerTurnId: `turn_g_${turnNo}`,
        };
      },
      async interruptTurn() {},
      async respondApproval() {
        return false;
      },
      async dispose() {},
    };

    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({ store });
    orchestrator.registerAdapter(mockAdapter);
    orchestrator.updateSettings({ provider: "codex", runtimeModeCeiling: "full-access" });

    const server = createDelegateMcpServer({
      orchestrator,
      loadAppHtml: async () => "<!doctype html><html><body>ok</body></html>",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Reject explicit unadvertised model before creating task
      const badModelRes = await client.callTool({
        name: "delegate_task",
        arguments: {
          task: "Try unknown model",
          cwd: repoDir,
          role: "implementation",
          target: { model: "nonexistent-model-xyz" },
        },
      });
      expect(badModelRes.isError).toBe(true);
      expect((badModelRes.content as Array<{ text: string }>)[0]!.text).toContain("invalid_model");

      // 2. Start Turn 1 with full-access
      const turn1Res = await client.callTool({
        name: "delegate_task",
        arguments: {
          task: "Implement feature",
          cwd: repoDir,
          role: "implementation",
          isolation: "shared",
          runtimeMode: "full-access",
          mode: "wait",
          timeoutMs: 5000,
        },
      });
      expect(turn1Res.isError).not.toBe(true);
      const taskId = (turn1Res.structuredContent as { task: { taskId: string } }).task.taskId;
      expect(startedRuntimeModes[0]).toBe("full-access");

      // 3. Verify readTaskForModel newest-first packing & surrogate-pair textOffset snap
      const tightRead = orchestrator.readTaskForModel(taskId, {
        view: "messages",
        maxBytes: 2_048,
        maxCharsPerItem: 1_500,
      });
      expect(tightRead.items.some((it) => it.text === "NEWEST_MSG")).toBe(true);
      expect(tightRead.earlierOffset).not.toBeNull();

      const surrogateRead = orchestrator.readTaskForModel(taskId, {
        itemId: "msg-mid",
        textOffset: 1, // lands directly on low surrogate of 😀
        maxCharsPerItem: 100,
      });
      expect(surrogateRead.items[0]?.text.startsWith("_")).toBe(true);

      // Oversized title in readTaskForModel must be capped at 200 chars
      store.upsertTimelineEvent(taskId, {
        id: "huge-title-ev",
        timestamp: new Date().toISOString(),
        kind: "status",
        title: "T".repeat(500),
        status: "completed",
      });
      const cappedTitleRead = orchestrator.readTaskForModel(taskId, { itemId: "huge-title-ev" });
      expect(cappedTitleRead.items[0]?.title.length).toBe(200);

      // 4. Between Turn 1 and Turn 2: lower ceiling to "auto" AND main agent creates a dirty file
      orchestrator.updateSettings({ provider: "codex", runtimeModeCeiling: "auto" });
      fs.writeFileSync(path.join(repoDir, "edited_by_parent_between_turns.txt"), "parent edit\n");

      const turn2Res = await client.callTool({
        name: "task_followup",
        arguments: {
          taskId,
          prompt: "Continue in Turn 2",
          mode: "wait",
          timeoutMs: 5000,
        },
      });
      expect(turn2Res.isError).not.toBe(true);
      expect(startedRuntimeModes[1]).toBe("auto");
      const turn2Sc = turn2Res.structuredContent as {
        task: { runtimeMode: string; changedFiles: Array<{ path: string }> };
      };
      expect(turn2Sc.task.runtimeMode).toBe("auto");
      expect(turn2Sc.task.changedFiles.map((f) => f.path)).toEqual(["turn2_child_file.txt"]);

      // 5. Turn 3 active -> cancel -> Turn 4 active -> late Turn 3 event must NOT overwrite Turn 4
      await client.callTool({
        name: "task_followup",
        arguments: { taskId, prompt: "Start Turn 3", mode: "async" },
      });
      await client.callTool({ name: "task_cancel", arguments: { taskId } });
      expect(
        store.get(taskId)!.timeline.some((e) => e.title === "Follow-up turn #3" && e.status === "declined"),
      ).toBe(true);

      await client.callTool({
        name: "task_followup",
        arguments: { taskId, prompt: "Start Turn 4", mode: "async" },
      });
      emitTurn1Late();
      await new Promise((r) => setTimeout(r, 40));
      const latestTask = store.get(taskId)!;
      expect(latestTask.turnCount).toBe(4);
      expect(latestTask.status).toBe("running");
      expect(latestTask.summary).toBeNull();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("skips worktree creation on invalid model, settles orphan tools, handles abs touchedFiles on baseline refresh, falls back retired models, and logs followup failure event", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-polish-"));
    tmpDirs.push(dir);

    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    fs.writeFileSync(path.join(repoDir, "init.txt"), "init\n");
    execFileSync("git", ["add", "init.txt"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, encoding: "utf8" });

    let advertiseRetiredModel = true;
    let throwOnFollowup = false;
    let turnNo = 0;

    const mockAdapter: ProviderAdapter = {
      id: "codex",
      displayName: "Codex",
      async probeCapabilities() {
        return {
          provider: "codex",
          displayName: "Codex",
          available: true,
          authenticated: true,
          authMessage: "Authenticated",
          supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
          supportedInteractionModes: ["plan", "default"],
          defaultModel: "gpt-current",
          models: [
            {
              id: "gpt-current",
              displayName: "GPT Current",
              description: "Current model",
              isDefault: true,
              supportedReasoningEfforts: ["medium", "high"],
              defaultReasoningEffort: "medium",
              options: [],
            },
            ...(advertiseRetiredModel
              ? [
                  {
                    id: "gpt-legacy",
                    displayName: "GPT Legacy",
                    description: "Retired later",
                    isDefault: false,
                    supportedReasoningEfforts: ["low"],
                    defaultReasoningEffort: "low",
                    options: [],
                  },
                ]
              : []),
          ],
        };
      },
      async startTurn(input, onEvent) {
        turnNo += 1;
        const t = turnNo;
        if (t === 3 && throwOnFollowup) {
          throw new Error("rpc_start_boom");
        }
        onEvent({
          type: "thread.ready",
          providerThreadId: input.providerThreadId ?? "thr_polish",
          executedModel: input.model ?? "gpt-current",
        });
        onEvent({ type: "turn.started", providerTurnId: `turn_p_${t}` });

        if (t === 1) {
          const absChildFile = path.join(repoDir, "turn1_abs.txt");
          fs.writeFileSync(absChildFile, "turn1 touched\n");
          // Note: files.changed uses absolute path, while listWorkspaceChangedPaths uses repo-relative path
          onEvent({
            type: "files.changed",
            files: [{ path: absChildFile, kind: "add" }],
          });
          // Orphaned in_progress command without item/completed
          onEvent({
            type: "timeline.upsert",
            event: {
              id: "orphan-cmd-1",
              timestamp: new Date().toISOString(),
              kind: "command",
              title: "hanging cmd",
              status: "in_progress",
            },
          });
          setTimeout(() => {
            onEvent({
              type: "turn.finished",
              status: "completed",
              summary: "Turn 1 complete",
            });
          }, 15);
        } else if (t === 2) {
          setTimeout(() => {
            onEvent({
              type: "turn.finished",
              status: "completed",
              summary: `Turn 2 ran on ${input.model}`,
            });
          }, 15);
        }

        return {
          providerThreadId: input.providerThreadId ?? "thr_polish",
          providerTurnId: `turn_p_${t}`,
        };
      },
      async interruptTurn() {},
      async respondApproval() {
        return false;
      },
      async dispose() {},
    };

    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({ store });
    orchestrator.registerAdapter(mockAdapter);

    // 1. Invalid target.model with isolation:'worktree' must fail BEFORE creating any worktree dir
    await expect(
      orchestrator.delegateTask({
        task: "Should not create worktree",
        cwd: repoDir,
        role: "implementation",
        isolation: "worktree",
        model: "totally-missing-model",
      }),
    ).rejects.toThrow(/invalid_model/);
    expect(fs.existsSync(path.join(dir, "worktrees"))).toBe(false);

    // 2. Turn 1 on gpt-legacy creates turn1_abs.txt (reported via abs path) and leaves orphan-cmd-1 in_progress
    const turn1 = await orchestrator.delegateTask({
      task: "Turn 1 legacy",
      cwd: repoDir,
      role: "implementation",
      isolation: "shared",
      model: "gpt-legacy",
      mode: "wait",
      timeoutMs: 5000,
    });
    expect(turn1.status).toBe("completed");
    expect(turn1.changedFiles.map((f) => f.path)).toEqual(["turn1_abs.txt"]);
    const orphanAfterTurn1 = store.get(turn1.taskId)!.timeline.find((e) => e.id === "orphan-cmd-1");
    expect(orphanAfterTurn1?.status).toBe("declined");

    // 3. Retire gpt-legacy from catalog, follow up WITHOUT specifying model -> falls back to gpt-current,
    //    and refreshed baselineDirtyFiles excludes turn1_abs.txt so Turn 2 keeps turn1_abs.txt in changedFiles
    advertiseRetiredModel = false;
    const turn2 = await orchestrator.followupTask(turn1.taskId, "Continue after model retirement", {
      mode: "wait",
      timeoutMs: 5000,
    });
    expect(turn2.status).toBe("completed");
    expect(turn2.model).toBe("gpt-current");
    expect(turn2.summary).toBe("Turn 2 ran on gpt-current");
    expect(store.get(turn1.taskId)!.baselineDirtyFiles).not.toContain("turn1_abs.txt");

    // Explicit invalid override still fails on followup
    await expect(
      orchestrator.followupTask(turn1.taskId, "Try bad override", { model: "still-bad-model" }),
    ).rejects.toThrow(/invalid_model/);

    // 4. followup startTurn failure settles in_progress status and appends an error timeline event
    throwOnFollowup = true;
    const turn3Fail = await orchestrator.followupTask(turn1.taskId, "Trigger start failure");
    expect(turn3Fail.status).toBe("failed");
    expect(turn3Fail.error).toContain("rpc_start_boom");
    const tl = store.get(turn1.taskId)!.timeline;
    expect(tl.some((e) => e.kind === "error" && e.title === "Failed to start follow-up turn")).toBe(true);
    expect(tl.some((e) => e.title === "Follow-up turn #3" && e.status === "failed")).toBe(true);
  });

  it("deduplicates files.changed paths relative to repoRoot when running in a git subdirectory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-subdir-"));
    tmpDirs.push(dir);

    const repoDir = path.join(dir, "repo");
    const subDir = path.join(repoDir, "packages", "sub");
    fs.mkdirSync(subDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    fs.writeFileSync(path.join(subDir, "sub_file.txt"), "v1\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, encoding: "utf8" });

    const absTarget = path.join(subDir, "sub_file.txt");
    const mockAdapter: ProviderAdapter = {
      id: "codex",
      displayName: "Codex",
      async probeCapabilities() {
        return {
          provider: "codex",
          displayName: "Codex",
          available: true,
          authenticated: true,
          authMessage: "Authenticated",
          supportedRuntimeModes: ["auto-accept-edits", "auto"],
          supportedInteractionModes: ["plan", "default"],
          defaultModel: "gpt-5.4",
          models: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              description: "Test",
              isDefault: true,
              supportedReasoningEfforts: ["medium"],
              defaultReasoningEffort: "medium",
              options: [],
            },
          ],
        };
      },
      async startTurn(input, onEvent) {
        onEvent({ type: "thread.ready", providerThreadId: "thr_sub" });
        onEvent({ type: "turn.started", providerTurnId: "turn_sub_1" });
        fs.writeFileSync(absTarget, "v2\n");
        onEvent({
          type: "files.changed",
          files: [{ path: absTarget, kind: "modify" }],
        });
        setTimeout(() => {
          onEvent({ type: "turn.finished", status: "completed", summary: "Edited sub_file" });
        }, 15);
        return { providerThreadId: "thr_sub", providerTurnId: "turn_sub_1" };
      },
      async interruptTurn() {},
      async respondApproval() {
        return false;
      },
      async dispose() {},
    };

    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({ store });
    orchestrator.registerAdapter(mockAdapter);

    const res = await orchestrator.delegateTask({
      task: "Edit file in subdirectory",
      cwd: subDir,
      role: "implementation",
      isolation: "shared",
      mode: "wait",
      timeoutMs: 5000,
    });
    expect(res.status).toBe("completed");
    expect(res.changedFiles.map((f) => f.path)).toEqual(["packages/sub/sub_file.txt"]);
    expect(res.changedFilesCount).toBe(1);
  });

  it("guards concurrent followupTask, blocks applyWorktree while active, supports wait on steer, and waits for pending finalizations", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-locks-"));
    tmpDirs.push(dir);

    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    fs.writeFileSync(path.join(repoDir, "app.txt"), "v1\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, encoding: "utf8" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, encoding: "utf8" });

    let probeDelayMs = 0;
    const mockAdapter: ProviderAdapter = {
      id: "codex",
      displayName: "Codex",
      async probeCapabilities() {
        if (probeDelayMs > 0) {
          await new Promise((r) => setTimeout(r, probeDelayMs));
        }
        return {
          provider: "codex",
          displayName: "Codex",
          available: true,
          authenticated: true,
          authMessage: "Authenticated",
          supportedRuntimeModes: ["auto-accept-edits", "auto"],
          supportedInteractionModes: ["plan", "default"],
          defaultModel: "gpt-5.4",
          models: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              description: "Test",
              isDefault: true,
              supportedReasoningEfforts: ["medium"],
              defaultReasoningEffort: "medium",
              options: [],
            },
          ],
        };
      },
      async startTurn(_input, onEvent) {
        onEvent({ type: "thread.ready", providerThreadId: "thr_lock" });
        onEvent({ type: "turn.started", providerTurnId: "turn_lock_1" });
        return { providerThreadId: "thr_lock", providerTurnId: "turn_lock_1" };
      },
      async steerTurn(input) {
        // Complete shortly after steer
        setTimeout(() => {
          orchestrator["handleAdapterEvent"](input.taskId, {
            type: "turn.finished",
            status: "completed",
            summary: "Steer waited OK",
          });
        }, 25);
      },
      async interruptTurn() {},
      async respondApproval() {
        return false;
      },
      async dispose() {},
    };

    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({ store });
    orchestrator.registerAdapter(mockAdapter);

    // 1. Worktree active task cannot be applied before finishing
    const wtTask = await orchestrator.delegateTask({
      task: "Active wt",
      cwd: repoDir,
      role: "implementation",
      isolation: "worktree",
      mode: "async",
    });
    await expect(orchestrator.applyWorktree(wtTask.taskId)).rejects.toThrow(/task_active/);

    // 2. Steer supports mode:'wait'
    const steered = await orchestrator.followupTask(wtTask.taskId, "Finish now", {
      delivery: "steer",
      mode: "wait",
      timeoutMs: 5_000,
    });
    expect(steered.status).toBe("completed");
    expect(steered.summary).toBe("Steer waited OK");

    // 3. Concurrent followupTask on the same task rejects the second call immediately
    probeDelayMs = 80;
    const p1 = orchestrator.followupTask(wtTask.taskId, "First followup");
    const p2 = orchestrator.followupTask(wtTask.taskId, "Second concurrent followup");
    await expect(p2).rejects.toThrow(/task_followup_in_progress/);
    await p1;

    // 4. waitForPendingFinalizations waits until async finalizeTurn updates store
    orchestrator["handleAdapterEvent"](wtTask.taskId, {
      type: "turn.finished",
      status: "completed",
      summary: "Finalized cleanly",
    });
    await orchestrator.waitForPendingFinalizations(2_000);
    expect(orchestrator.getTaskStatus(wtTask.taskId).summary).toBe("Finalized cleanly");
  });

  it("clears stale providerTurnId on followupTask and preserves cancelled status if startTurn fails after cancel", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-cancel-race-"));
    tmpDirs.push(dir);

    let turnNo = 0;
    let rejectPendingStart: (err: Error) => void = () => {
      throw new Error("rejectPendingStart not armed");
    };
    const interruptCalls: Array<{ threadId: string | null; turnId: string | null }> = [];

    const mockAdapter: ProviderAdapter = {
      id: "codex",
      displayName: "Codex",
      async probeCapabilities() {
        return {
          provider: "codex",
          displayName: "Codex",
          available: true,
          authenticated: true,
          authMessage: "Authenticated",
          supportedRuntimeModes: ["auto-accept-edits", "auto"],
          supportedInteractionModes: ["plan", "default"],
          defaultModel: "gpt-5.4",
          models: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              description: "Test",
              isDefault: true,
              supportedReasoningEfforts: ["medium"],
              defaultReasoningEffort: "medium",
              options: [],
            },
          ],
        };
      },
      async startTurn(input, onEvent) {
        turnNo += 1;
        if (turnNo === 1) {
          onEvent({ type: "thread.ready", providerThreadId: "thr_race" });
          onEvent({ type: "turn.started", providerTurnId: "turn_1" });
          setTimeout(() => {
            onEvent({ type: "turn.finished", status: "completed", summary: "Turn 1 done" });
          }, 15);
          return { providerThreadId: "thr_race", providerTurnId: "turn_1" };
        }
        // Turn 2 hangs in startTurn until test cancels and rejects
        return new Promise((_resolve, reject) => {
          rejectPendingStart = reject;
        });
      },
      async interruptTurn(input) {
        interruptCalls.push({ threadId: input.providerThreadId, turnId: input.providerTurnId });
      },
      async respondApproval() {
        return false;
      },
      async dispose() {},
    };

    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({ store });
    orchestrator.registerAdapter(mockAdapter);

    const t1 = await orchestrator.delegateTask({
      task: "Turn 1",
      cwd: dir,
      mode: "wait",
      timeoutMs: 5_000,
    });
    expect(store.get(t1.taskId)?.providerTurnId).toBe("turn_1");

    const followupPromise = orchestrator.followupTask(t1.taskId, "Turn 2 hanging");
    const deadline = Date.now() + 2_000;
    while (store.get(t1.taskId)?.status !== "starting" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    // While Turn 2 is still starting, providerTurnId must have been reset to null
    expect(store.get(t1.taskId)?.providerTurnId).toBeNull();
    await orchestrator.cancelTask(t1.taskId);
    expect(interruptCalls[0]?.turnId).toBeNull();

    rejectPendingStart(new Error("rpc aborted by disconnect"));
    const settled = await followupPromise;
    expect(settled.status).toBe("cancelled");
    expect(settled.error).toBeNull();
  });

  it("tolerates stringified JSON objects/arrays for target, modelOptions, and paths while preserving JSON schema", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-json-coerce-"));
    tmpDirs.push(dir);

    const startInputs: Array<{
      model?: string | null;
      modelOptions?: Record<string, unknown>;
    }> = [];

    const mockAdapter: ProviderAdapter = {
      id: "codex",
      displayName: "Codex",
      async probeCapabilities() {
        return {
          provider: "codex",
          displayName: "Codex",
          available: true,
          authenticated: true,
          authMessage: "Authenticated",
          supportedRuntimeModes: ["auto-accept-edits", "auto"],
          supportedInteractionModes: ["plan", "default"],
          defaultModel: "gpt-5.4",
          models: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              description: "Test",
              isDefault: true,
              supportedReasoningEfforts: ["medium"],
              defaultReasoningEffort: "medium",
              options: [],
            },
          ],
        };
      },
      async startTurn(input, onEvent) {
        startInputs.push({
          model: input.model,
          modelOptions: input.modelOptions as Record<string, unknown> | undefined,
        });
        const turnNum = startInputs.length;
        onEvent({
          type: "thread.ready",
          providerThreadId: "thr_coerce",
          executedModel: input.model ?? undefined,
        });
        onEvent({ type: "turn.started", providerTurnId: `turn_${turnNum}` });
        setTimeout(() => {
          onEvent({ type: "turn.finished", status: "completed", summary: `Done ${turnNum}` });
        }, 10);
        return { providerThreadId: "thr_coerce", providerTurnId: `turn_${turnNum}` };
      },
      async interruptTurn() {},
      async respondApproval() {
        return false;
      },
      async dispose() {},
    };

    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({ store });
    orchestrator.registerAdapter(mockAdapter);

    const server = createDelegateMcpServer({
      orchestrator,
      loadAppHtml: async () => "<!doctype html><html><body>ok</body></html>",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));

      const delegateSchema = byName.get("delegate_task")?.inputSchema as {
        properties?: Record<string, { type?: string }>;
        required?: string[];
      };
      expect(delegateSchema.properties?.target?.type).toBe("object");
      expect(delegateSchema.required ?? []).not.toContain("target");

      const followupSchema = byName.get("task_followup")?.inputSchema as {
        properties?: Record<string, { type?: string }>;
        required?: string[];
      };
      expect(followupSchema.properties?.modelOptions?.type).toBe("object");
      expect(followupSchema.required ?? []).not.toContain("modelOptions");

      const diffSchema = byName.get("task_diff")?.inputSchema as {
        properties?: Record<string, { type?: string }>;
        required?: string[];
      };
      expect(diffSchema.properties?.paths?.type).toBe("array");
      expect(diffSchema.required ?? []).not.toContain("paths");

      // Double-serialized JSON string for target
      const delegateRes = await client.callTool({
        name: "delegate_task",
        arguments: {
          task: "Test stringified target",
          cwd: dir,
          mode: "wait",
          timeoutMs: 5_000,
          target: JSON.stringify({
            provider: "codex",
            model: "gpt-5.4",
            modelOptions: { serviceTier: "priority" },
          }),
        },
      });
      expect(delegateRes.isError).not.toBe(true);
      expect(startInputs[0]).toEqual({
        model: "gpt-5.4",
        modelOptions: { serviceTier: "priority" },
      });

      const taskId = (delegateRes.structuredContent as { task: { taskId: string } }).task.taskId;

      // Double-serialized JSON string for modelOptions on task_followup
      const followupRes = await client.callTool({
        name: "task_followup",
        arguments: {
          taskId,
          prompt: "Follow-up with stringified modelOptions",
          mode: "wait",
          timeoutMs: 5_000,
          modelOptions: JSON.stringify({ serviceTier: "priority" }),
        },
      });
      expect(followupRes.isError).not.toBe(true);
      expect(startInputs[1]).toEqual({
        model: "gpt-5.4",
        modelOptions: { serviceTier: "priority" },
      });

      // Double-serialized JSON array string for paths on task_diff
      const diffRes = await client.callTool({
        name: "task_diff",
        arguments: {
          taskId,
          paths: JSON.stringify(["tracked.txt"]),
        },
      });
      expect(diffRes.isError).not.toBe(true);

      // Malformed JSON string must still fail input validation cleanly
      const badTargetRes = await client.callTool({
        name: "delegate_task",
        arguments: {
          task: "Bad JSON target",
          cwd: dir,
          target: "{bad",
        },
      });
      expect(badTargetRes.isError).toBe(true);
      expect((badTargetRes.content as Array<{ text?: string }>)[0]?.text).toContain("-32602");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("caps app_get_task payload size, keeps text summary compact, guards traversal taskIds, and reports resumable flag", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-mcp-budget-"));
    tmpDirs.push(dir);

    let failStart = true;
    const mockAdapter: ProviderAdapter = {
      id: "codex",
      displayName: "Codex",
      async probeCapabilities() {
        return {
          provider: "codex",
          displayName: "Codex",
          available: true,
          authenticated: true,
          authMessage: "Authenticated",
          supportedRuntimeModes: ["auto-accept-edits", "auto"],
          supportedInteractionModes: ["plan", "default"],
          defaultModel: "gpt-5.4",
          models: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              description: "Test",
              isDefault: true,
              supportedReasoningEfforts: ["medium"],
              defaultReasoningEffort: "medium",
              options: [],
            },
          ],
        };
      },
      async startTurn(_input, onEvent) {
        if (failStart) {
          throw new Error("codex start failure before thread");
        }
        onEvent({ type: "thread.ready", providerThreadId: "thr_ok" });
        onEvent({ type: "turn.started", providerTurnId: "turn_ok" });
        for (let i = 0; i < 30; i++) {
          onEvent({
            type: "timeline.upsert",
            event: {
              id: `msg-${i}`,
              timestamp: new Date().toISOString(),
              kind: "message",
              title: `Assistant message ${i}`,
              detail: `MSG_${i}_${"X".repeat(35_000)}`,
              status: "completed",
            },
          });
        }
        setTimeout(() => {
          onEvent({
            type: "turn.finished",
            status: "completed",
            summary: `FINAL_${"Y".repeat(25_000)}`,
          });
        }, 10);
        return { providerThreadId: "thr_ok", providerTurnId: "turn_ok" };
      },
      async interruptTurn() {},
      async respondApproval() {
        return false;
      },
      async dispose() {},
    };

    const store = new TaskStore(dir);
    const orchestrator = new Orchestrator({ store });
    orchestrator.registerAdapter(mockAdapter);

    const server = createDelegateMcpServer({
      orchestrator,
      loadAppHtml: async () => "<!doctype html><html><body>ok</body></html>",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Failed-before-thread task is not resumable
      const failedRes = await client.callTool({
        name: "delegate_task",
        arguments: { task: "Fail early", cwd: dir, mode: "wait", timeoutMs: 2_000 },
      });
      const failedTask = (failedRes.structuredContent as { task: { status: string; resumable?: boolean } }).task;
      expect(failedTask.status).toBe("failed");
      expect(failedTask.resumable).toBe(false);

      // Large multi-message task
      failStart = false;
      const okRes = await client.callTool({
        name: "delegate_task",
        arguments: { task: "Large UI timeline", cwd: dir, mode: "wait", timeoutMs: 5_000 },
      });
      const okTask = (okRes.structuredContent as { task: { taskId: string; resumable?: boolean } }).task;
      expect(okTask.resumable).toBe(true);

      const getRes = await client.callTool({
        name: "app_get_task",
        arguments: { taskId: okTask.taskId, limit: 150 },
      });
      expect(getRes.isError).not.toBe(true);
      const textPart = (getRes.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(textPart.length).toBeLessThan(200);
      const payloadBytes = Buffer.byteLength(JSON.stringify(getRes), "utf8");
      expect(payloadBytes).toBeLessThan(700_000);
      const getSc = getRes.structuredContent as {
        timeline: Array<{ detail?: string }>;
        hasMore: boolean;
      };
      expect(getSc.hasMore).toBe(true);
      expect(getSc.timeline.length).toBeLessThan(30);
      expect(getSc.timeline.at(-1)?.detail).toContain("truncated for UI");

      // Path traversal attempt on task_status must cleanly return task_not_found
      const traversalRes = await client.callTool({
        name: "task_status",
        arguments: { taskId: "../settings" },
      });
      expect(traversalRes.isError).toBe(true);
      expect((traversalRes.content as Array<{ text?: string }>)[0]?.text).toContain("task_not_found");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
