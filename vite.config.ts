import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig({
  root: path.resolve("src/ui"),
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: path.resolve("dist/plugin/ui"),
    emptyOutDir: true,
    target: "es2022",
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    rollupOptions: {
      input: path.resolve("src/ui/app.html"),
    },
  },
});
