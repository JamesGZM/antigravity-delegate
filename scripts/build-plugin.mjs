#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

const rootDir = path.resolve(".");
const distPluginDir = path.join(rootDir, "dist", "plugin");
const binDir = path.join(distPluginDir, "bin");
const uiDir = path.join(distPluginDir, "ui");

fs.rmSync(distPluginDir, { recursive: true, force: true });
fs.mkdirSync(binDir, { recursive: true });
fs.mkdirSync(uiDir, { recursive: true });

console.error("1/3 Building single-file MCP App UI with Vite...");
const viteBin = path.join(rootDir, "node_modules", "vite", "bin", "vite.js");
if (fs.existsSync(viteBin)) {
  execFileSync(process.execPath, [viteBin, "build"], {
    cwd: rootDir,
    stdio: "inherit",
  });
} else {
  execFileSync("pnpm", ["exec", "vite", "build"], {
    cwd: rootDir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

console.error("2/3 Bundling server.mjs and delegate-wait.mjs with esbuild...");
const esbuildBanner = {
  js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
};

await Promise.all([
  esbuild.build({
    entryPoints: [path.join(rootDir, "src", "server", "index.ts")],
    outfile: path.join(binDir, "server.mjs"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    sourcemap: false,
    banner: esbuildBanner,
  }),
  esbuild.build({
    entryPoints: [path.join(rootDir, "src", "cli", "delegate-wait.ts")],
    outfile: path.join(binDir, "delegate-wait.mjs"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    sourcemap: false,
    banner: esbuildBanner,
  }),
]);

console.error("3/3 Copying plugin metadata and docs...");
fs.cpSync(path.join(rootDir, "plugin-meta"), distPluginDir, { recursive: true });
for (const docFile of ["README.md", "LICENSE", "NOTICE"]) {
  const src = path.join(rootDir, docFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(distPluginDir, docFile));
  }
}

console.error(`Plugin bundle built at: ${distPluginDir}`);
