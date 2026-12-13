# 0005. Model, harness, ledger: the harness is the only door, and not required for safety

Status: Accepted

## Context

An agent framework usually gives the model a wallet tool that signs whatever
it is asked. The model is the least reliable component, and the runtime it
runs in can be compromised.

## Decision

Three layers. The **model** decides what to attempt and holds nothing. The
**harness** (`harness.ts`) is its only way to the money: it exposes a small
set of tools, checks each payment against the on-chain policy, signs alone
only within it, turns the rest into an approval link, and returns every
failure as a result, never an exception. The **ledger** re-runs every rule.
The harness holds the agent's key and no other.

To show that safety does not depend on the harness, the harness has a
`bypassHarness` mode that signs whatever the model asks with the agent's key
alone; the devnet test runs it and the ledger refuses.

## Consequences

- The tool surface is the attack surface: five tools, the same on every
  surface since ADR 0013; none writes policy or exposes the key.
- The loop is bounded (16 steps) and runs tool calls one after another.
- The model is pluggable (`Model` is one function): Claude through the
  Messages API, a scripted model for tests and a naive adversary that obeys
  every instruction.
