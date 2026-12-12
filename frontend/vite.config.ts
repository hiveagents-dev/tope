import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The dashboard imports the off-chain library from source (../off-chain/src),
// so the browser runs the same Tope code the CLI and the MCP server run.
// Mesh needs Buffer and crypto in the browser, hence the polyfills.
export default defineConfig({
  // GitHub Pages serves the dashboard under /<repo>/; VITE_BASE sets that.
  base: process.env.VITE_BASE ?? "/",
  plugins: [react(), nodePolyfills({ include: ["buffer", "crypto", "stream", "util"] })],
  resolve: {
    alias: {
      "@tope": fileURLToPath(new URL("../off-chain/src/index.ts", import.meta.url)),
      // Library files under ../off-chain resolve packages from there; the
      // polyfill shims the plugin injects into them live here.
      ...Object.fromEntries(
        ["buffer", "global", "process"].map((shim) => [
          `vite-plugin-node-polyfills/shims/${shim}`,
          fileURLToPath(new URL(`./node_modules/vite-plugin-node-polyfills/shims/${shim}`, import.meta.url)),
        ]),
      ),
    },
    dedupe: [
      "@meshsdk/core",
      "@meshsdk/common",
      "@meshsdk/core-cst",
      "@meshsdk/provider",
      "@meshsdk/transaction",
      "@meshsdk/wallet",
      "@contracts-library/meshjs",
    ],
  },
  server: { fs: { allow: [".."] } },
  build: { target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
