# 0008. A stateless agent; durable state on chain

Status: Accepted, with a known gap (no cross-run idempotency)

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
- Proposed next step: commit an invoice reference with each payment
  (CIP-20 metadata, label 674) and let the harness refuse a reference the
  wallet has already paid, reading the wallet's own history. The chain becomes
  a write-once memory the agent can read but not rewrite. ContractsLibrary's
  builder has no metadata part yet, so this needs a builder extension.
