import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;
const shikiStub = new URL("./src/lib/shikiStub.ts", import.meta.url).pathname;

export default defineConfig(() => ({
  plugins: [react(), tailwindcss()],

  // Keep unused highlighter grammars and theme catalogs out of the bundle.
  resolve: {
    alias: {
      "shiki/core": shikiStub,
      "shiki/langs": shikiStub,
      "shiki/textmate": shikiStub,
      "shiki/wasm": shikiStub,
      "shiki/engine/oniguruma": shikiStub,
      "shiki/engine/javascript": shikiStub,
      "@pierre/highlights/themes/loader": shikiStub,
      "@pierre/theming/themes": shikiStub,
    },
  },

  // Run highlighting in module workers.
  worker: { format: "es" as const },

  // Keep backend errors visible during development.
  clearScreen: false,
  // The desktop shell expects this exact port.
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // The backend has its own file watcher.
      ignored: ["**/src-tauri/**"],
    },
  },
}));
