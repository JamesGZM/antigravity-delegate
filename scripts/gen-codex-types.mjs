#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const outDir = path.resolve(".generated/codex-ts");
fs.mkdirSync(outDir, { recursive: true });

console.error(`Generating Codex app-server TypeScript definitions into ${outDir}...`);
execFileSync("codex", ["app-server", "generate-ts", "--out", outDir], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
console.error("Done.");
