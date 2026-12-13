# 0010. One library for MCP, CLI and dashboard; bring your own model key

Status: Accepted, to be revised (two tool surfaces today)

## Context

Agent builders use different clients: Claude Desktop or Code over MCP,
scripts, or a browser. Each entry point that reimplements payments is another
place for the rules to drift.

## Decision

All entry points call the same TypeScript library from source: the dashboard
imports `off-chain/src` directly (Vite aliases), the MCP server and the CLI
run it with `tsx`. The model is the user's choice; in the browser the user's
own Anthropic key goes straight to the Messages API from their page, with
Anthropic's direct browser access header.

## Consequences

- One `pay()`, one `needsApproval`, one transaction builder everywhere.
- The tool definitions are still written twice, in `harness.ts` and `mcp.ts`:
  MCP pays native tokens and returns the approval link to the client; the
  harness pays ADA only and redacts the link. To be replaced by one registry
  with runtime schemas (ARCHITECTURE G3, G4).
- A key in the browser is only as safe as the page; acceptable on test
  networks, not for production, where a server-side proxy should hold it.
