import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseNpmCmdShim,
  resolveExecutableForSpawn,
} from "../src/adapters/codex/runtimeMapping.js";
import { buildWindowsPipePath, isWindowsPipePath } from "../src/core/eventBus.js";
import { quoteWatchArg } from "../src/core/orchestrator.js";

describe("Windows cross-platform compatibility helpers", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("identifies Windows named pipe paths and builds deterministic per-dir pipe names", () => {
    expect(isWindowsPipePath("\\\\.\\pipe\\antigravity-delegate-123")).toBe(true);
    expect(isWindowsPipePath("\\\\?\\pipe\\foo")).toBe(true);
    expect(isWindowsPipePath("/tmp/events-1.sock")).toBe(false);
    expect(isWindowsPipePath("C:\\temp\\events-1.sock")).toBe(false);

    const pipeA1 = buildWindowsPipePath("C:\\Users\\Demo\\Data", "events-42.sock");
    const pipeA2 = buildWindowsPipePath("c:\\users\\demo\\data", "events-42.sock");
    const pipeB = buildWindowsPipePath("C:\\Users\\Demo\\Other", "events-42.sock");

    expect(pipeA1).toMatch(/^\\\\\.\\pipe\\antigravity-delegate-[0-9a-f]{16}-events-42\.sock$/);
    expect(pipeA1).toBe(pipeA2);
    expect(pipeA1).not.toBe(pipeB);
  });

  it("unwraps npm .cmd shims and resolves Windows executables without cmd.exe when possible", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-win-shim-"));
    tmpDirs.push(dir);

    const jsDir = path.join(dir, "node_modules", "@openai", "codex", "bin");
    fs.mkdirSync(jsDir, { recursive: true });
    const jsEntry = path.join(jsDir, "codex.js");
    fs.writeFileSync(jsEntry, "console.log('codex');\n");

    const npmCmd = path.join(dir, "codex.cmd");
    fs.writeFileSync(
      npmCmd,
      '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    );

    const customCmd = path.join(dir, "custom.cmd");
    fs.writeFileSync(customCmd, "@ECHO off\r\necho custom\r\n");

    const nativeExe = path.join(dir, "tool.exe");
    fs.writeFileSync(nativeExe, "");

    expect(parseNpmCmdShim(npmCmd)).toBe(jsEntry);
    expect(parseNpmCmdShim(customCmd)).toBeNull();

    const env = { PATH: dir } as NodeJS.ProcessEnv;

    expect(resolveExecutableForSpawn("codex", ["app-server"], env, "win32")).toEqual({
      command: process.execPath,
      args: [jsEntry, "app-server"],
      shell: false,
    });

    expect(resolveExecutableForSpawn("custom", ["--flag"], env, "win32")).toEqual({
      command: customCmd,
      args: ["--flag"],
      shell: true,
    });

    expect(resolveExecutableForSpawn("tool", ["--version"], env, "win32")).toEqual({
      command: nativeExe,
      args: ["--version"],
      shell: false,
    });

    expect(resolveExecutableForSpawn("codex", ["app-server"], env, "linux")).toEqual({
      command: "codex",
      args: ["app-server"],
      shell: false,
    });
  });

  it("quotes watchCommand arguments for Windows without escaping backslashes", () => {
    expect(quoteWatchArg("\\\\.\\pipe\\test", "win32")).toBe('"\\\\.\\pipe\\test"');
    expect(quoteWatchArg("C:\\Users\\me\\data dir", "win32")).toBe('"C:\\Users\\me\\data dir"');
    expect(quoteWatchArg("/tmp/data dir", "linux")).toBe('"/tmp/data dir"');
  });
});
