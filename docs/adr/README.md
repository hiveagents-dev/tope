# Architecture decision records

Each record states one decision, the context that forced it, the options
weighed and what follows from it. Format: Michael Nygard's ADR, with an
"Options" section. The decisions were taken while Tope was built (December
2026) and recorded on 13 December 2026; [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md)
puts them together.

| # | Decision | Status |
|---|---|---|
| [0001](0001-limits-on-chain.md) | The limits live on chain, not in the prompt or the agent's code | Accepted |
| [0002](0002-compose-contracts-library.md) | Compose ContractsLibrary's smart wallet; add one withdraw-0 spender | Accepted |
| [0003](0003-guard-rule.md) | The guard's rule: outflow, payees by credential, distinct approvers, kill switch | Accepted |
| [0004](0004-mirror-guard-off-chain.md) | Mirror the guard off chain so the agent knows before signing | Accepted |
| [0005](0005-three-layers-harness.md) | Model, harness, ledger: the harness is the only door, and not required for safety | Accepted |
| [0006](0006-approval-links.md) | Approvals travel as self-contained links; the model never sees them | Accepted |
| [0007](0007-context-engineering.md) | Compact tool results, behaviour in tool descriptions, redaction | Accepted |
| [0008](0008-stateless-agent.md) | A stateless agent; durable state on chain | Accepted; gap closed by 0012 |
| [0009](0009-x402-facilitator-hook.md) | x402 with the official packages and a facilitator hook, not a fork | Accepted |
| [0010](0010-one-library-many-entry-points.md) | One library for MCP, CLI and dashboard; bring your own model key | Accepted |
| [0011](0011-static-dashboard.md) | A static dashboard with no backend; keys stay in the browser | Accepted |
| [0012](0012-ledger-memory.md) | The ledger is the agent's write-once memory of what it paid | Accepted |
| [0013](0013-tool-registry.md) | One tool registry with runtime validation; approvals delivered by a notifier | Accepted |
| [0014](0014-untrusted-data-and-evals.md) | Outside data in an untrusted envelope; injection evals score model and money apart | Accepted |
| [0015](0015-approver-verifies-the-bytes.md) | The approver's side believes only the signed bytes and measures everything leaving the wallet | Accepted |
| [0016](0016-deposit-guard.md) | Deposits need a depositor's signature (`tope_deposit`) | Accepted |

A new decision gets the next number. A decision that replaces another marks
the old one "Superseded by NNNN" and links both ways.
