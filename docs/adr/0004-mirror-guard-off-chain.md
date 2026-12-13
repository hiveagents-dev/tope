# 0004. Mirror the guard off chain so the agent knows before signing

Status: Accepted

## Context

If the agent only learns at submission that a payment needs a person, it
wastes a round trip, reports a failure instead of a pending approval, and
cannot tell the person why.

## Decision

`off-chain/src/tope/guard.ts` implements the same rule as `needsApproval`,
returning whether a person is needed and the reason in words. The harness,
the CLI, the MCP server and the x402 signer call it before signing. A change
to the rule changes `guard.ak`, `guard.ts`, both test files and the spec in
one commit (AGENTS.md).

## Options

- **Try and see.** Submit, read the script failure. Slow and opaque.
- **Evaluate the scripts locally before submitting.** Exact, but needs a full
  evaluator in every client, the browser included.
- **Mirror the rule (chosen).** Cheap, readable reasons; can drift.

## Consequences

- Drift is the risk: the TypeScript tests (`guard.test.ts`) and the Aiken
  tests encode the same cases; a divergence lets the ledger refuse what the
  harness signed, never the reverse.
- The builder also checks the daily budget and funds before signing, so a
  payment the chain would refuse fails early with a message.
