#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const distPluginDir = path.resolve("dist", "plugin");
const targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", "antigravity-delegate");

if (!fs.existsSync(distPluginDir)) {
  console.error("dist/plugin does not exist. Run `pnpm run build` first.");
  process.exit(1);
}

fs.mkdirSync(path.dirname(targetDir), { recursive: true });
fs.rmSync(targetDir, { recursive: true, force: true });
fs.cpSync(distPluginDir, targetDir, { recursive: true });

console.error(`Installed antigravity-delegate plugin to: ${targetDir}`);
