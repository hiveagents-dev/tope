import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The dashboard imports the off-chain library from source (../off-chain/src),
// so the browser runs the same Tope code the CLI and the MCP server run.
// Mesh needs Buffer and crypto in the browser, hence the polyfills.
export default defineConfig({
  plugins: [react(), nodePolyfills({ include: ["buffer", "crypto", "stream", "util"] })],
  resolve: {
    alias: {
      "@tope": fileURLToPath(new URL("../off-chain/src/index.ts", import.meta.url)),
    },
    dedupe: ["@meshsdk/core", "@contracts-library/meshjs"],
  },
  server: { fs: { allow: [".."] } },
  build: { target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
