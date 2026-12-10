// Library entry point: the framework-agnostic core, safe in a browser and in
// Node. The dashboard imports it from source; the CLI and the MCP server add
// Node-only helpers from ./tope/node.ts.
//
//   import { TopeAccount, createAccount, pay } from "tope-off-chain";
export * from "./common.js";
export * from "./settings.js";
export * from "./tope/index.js";
