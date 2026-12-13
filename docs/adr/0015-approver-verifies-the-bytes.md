# 0015. The approver's side believes only the signed bytes and measures everything leaving the wallet

Status: Accepted (13 December 2026). Amends [0006](0006-approval-links.md) and [0012](0012-ledger-memory.md).

## Context

A security review on 13 December found that the approval page checked only
that some output paid the named payee at least the named amount, read from
the request's own list of outputs, and then told the approver the transaction
"pays exactly this". The CLI checked the memo only.

An approver's signature lifts the per-payment allowance and the payee list.
The request comes from the agent's side, the side Tope assumes can be
compromised. An attacker holding the agent's key could send a request for
25 ADA to a listed vendor whose transaction also paid 70 ADA to the attacker;
a software wallet would sign it without showing the outputs. The loss would
be bounded by the daily budget, per day.

## Decision

`approval.ts` is the single check, used by the dashboard and the CLI:

- Nothing in a request is believed but the transaction's signed bytes. The
  request's lists of inputs and outputs are ignored and decoded again.
- What leaves the wallet is measured as `tope_guard` measures it: the
  wallet's current UTxO (read from the chain) minus the NFT-bearing output at
  the wallet's address. Per asset it must be at most what the request names;
  an asset the request does not name must not leave; the wallet's NFT must
  not leave.
- Every input is read from the chain. The named payee must gain at least
  what the request names (what it receives minus anything it put in), and no
  other address may gain anything: change returns at most what its own inputs
  held. This is the guard's rule for a signer's change, applied to every
  address, so a second payee is refused even when the agent's own inputs
  would fund it.
- A request that does not spend the wallet's current UTxO is out of date.
- The memo and reference are read from the transaction, under its body's
  hash, and must equal the request's copies.
- The page shows the total leaving the wallet and runs the check again at the
  moment of signing. Approval links are bounded in size and shape before use.

## Consequences

- An approver cannot be shown one payment and sign another, whatever wallet
  they use.
- A request built before any later wallet movement is reported as out of
  date rather than failing at submission.
- The check needs the chain (the wallet's current UTxO): an approver must be
  connected to verify, which the page already required to sign.
