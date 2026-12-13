# 0008. A stateless agent; durable state on chain

Status: Accepted; its gap (no memory of what was paid) is closed by [0012](0012-ledger-memory.md)

## Context

Agent memory is an attack surface: anything the agent can write, an injected
instruction can write. Limits kept in memory can be raised by poisoning it.

## Decision

The agent keeps no memory between runs. Its state that matters (balance,
budget used today, frozen or not, its limits) is read from the chain through
`tope_status` at the start of each run. Nothing the agent writes changes its
limits.

## Consequences

- Memory poisoning cannot raise the limits; they are not in memory.
- **No episodic memory**: the agent does not know what it paid in an earlier
  run. On 12 December the demo ran six times on preprod and INV-201 was paid
  each time. For the demo that is the intent; for a finance agent it is a
  double payment, bounded by the daily budget but not prevented.
- Closed by ADR 0012: each payment commits its invoice reference in a CIP-20
  message, and the harness refuses a reference the wallet already paid,
  reading the wallet's own history. Mesh's transaction builder provides the
  message part directly; no builder extension was needed.
