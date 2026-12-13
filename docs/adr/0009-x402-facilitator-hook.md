# 0009. x402 with the official packages and a facilitator hook, not a fork

Status: Accepted

## Context

x402 (HTTP 402 payments) settles on Cardano through `@x402/cardano`. Its
reference facilitator refuses any transaction with withdrawals unless the
operator supplies a complete phase-1 validator. A ContractsLibrary smart
wallet always spends through withdraw-0 scripts, so out of the box no smart
wallet can pay an x402 seller. Measured on devnet over HTTP: "transaction
carries withdrawals; without a complete phase-1 validator only plain payments
are accepted".

## Decision

Use `@x402/core`, `@x402/fetch`, `@x402/express` and `@x402/cardano` 2.34.0
unmodified. On the buyer side, a client signer bound to the policy
(`topeX402Signer`) refuses before signing what the agent may not pay alone.
On the facilitator side, `acceptZeroWithdrawals` wraps the operator's signer
and accepts exactly one extra shape: withdrawals only, each of zero lovelace,
value conserved per asset, optionally every reward account registered and empty.

## Consequences

- Any facilitator operator can add smart-wallet support with one wrapper.
- The guard and the daily budget run on x402 payments like on any other.
- The demo's seller runs inside the page with the official resource-server
  code and no HTTP hop; the devnet test runs it over real HTTP.
- Masumi escrow is out of reach for now: it needs a key-hash buyer address.
