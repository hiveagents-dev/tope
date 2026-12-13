import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The dashboard imports the off-chain library from source (../off-chain/src),
// so the browser runs the same Tope code the CLI and the MCP server run.
// Mesh needs Buffer and crypto in the browser, hence the polyfills.
// A content security policy for the built dashboard. The page holds keys in
// the browser (a chain provider key, on test networks an agent key and the
// visitor's Anthropic key), so a script injected into it must not run: only
// the page's own bundled scripts may. `wasm-unsafe-eval` is for the Cardano
// serialization library's WebAssembly. Connections stay open to any https
// host because the chain provider is the visitor's choice. Applied at build
// only: the dev server injects inline scripts of its own.
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const csp = () => ({
  name: "tope-csp",
  apply: "build" as const,
  transformIndexHtml: (html: string) =>
    html.replace(
      "<head>",
      `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />\n    <meta name="referrer" content="no-referrer" />`,
    ),
});

export default defineConfig({
  // GitHub Pages serves the dashboard under /<repo>/; VITE_BASE sets that.
  base: process.env.VITE_BASE ?? "/",
  plugins: [react(), nodePolyfills({ include: ["buffer", "crypto", "stream", "util"] }), csp()],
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
