# 0012. The ledger is the agent's write-once memory of what it paid

Status: Accepted (13 December 2026). Closes the gap in [0008](0008-stateless-agent.md); amends [0006](0006-approval-links.md).

## Context

The agent keeps no memory between runs (ADR 0008), so it does not know what
it paid before: on preprod the demo's INV-201 was paid in each of six runs.
And the memo an approver reads travelled in the approval link, outside the
signed transaction, so whoever relayed the link could edit it.

Memory the agent can write is memory an injection can write. A local store
(a file, a database) would also differ between the MCP server, the CLI and a
browser.

## Decision

Every payment with a reference or a memo carries a CIP-20 message (metadata
label 674) inside the transaction the agent signs: `Tope payment`,
`ref:<reference>`, then the memo, in lines of at most 64 bytes that join back
exactly. References are 1 to 60 characters of `[A-Za-z0-9._:/#-]`, so
`ref:` and the reference fit one line. Memos are at most 1000 bytes. A
payment with neither (an x402 purchase) carries no message.

Before paying with a reference, `pay()` reads the wallet's own history (the
last 100 transactions, `addresses/{wallet}/transactions` then
`txs/{hash}/metadata`, falling back to the transaction CBOR; cached per hash)
and returns `{ status: "already_paid", reference, txHash }` instead of paying.
A match counts only if the transaction spent the wallet's NFT-bearing UTxO
and left it with less value, so a deposit with a forged message cannot mark a
reference paid. If the history cannot be read, the payment is refused.

The approval page reads the reference and memo from the restored
transaction, checks the auxiliary data against the hash the body commits to,
and blocks approval if the link's copy differs. Version-1 links without a
message still open, with the memo labelled unverified.

## Options

- **A local store per runtime.** Simple; differs between runtimes, can be
  edited or lost, and an injected agent can write to it.
- **An on-chain reference set checked by a validator.** The ledger would
  enforce uniqueness, but it needs state per reference and a new validator.
- **References in the transactions, checked by the harness (chosen).**
  Shared by every runtime that reads the chain, write-once, and auditable in
  any explorer.

## Consequences

- Re-running the agent pays nothing twice: the second run hears
  `already_paid` with the first payment's transaction.
- The memo is under the agent's signature; the approver sees what the agent
  signed, not what the relay sent.
- The check is in the harness: a compromised runtime could still pay a
  duplicate, within the policy bound (ARCHITECTURE G12).
- References older than the last 100 wallet transactions are not seen (G13).
- A payment waiting for approval is not on chain, so a second run asks for a
  second approval; both spend the same wallet UTxO, so at most one lands.
- Koios has no Blockfrost-style history endpoint; paying with a reference
  through it is refused.
