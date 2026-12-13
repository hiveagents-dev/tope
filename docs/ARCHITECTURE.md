# Tope architecture

Tope lets an AI agent pay from a Cardano wallet whose limits the ledger
enforces. This document describes the system as built, the decisions behind
it (recorded as ADRs in [`docs/adr/`](adr/)), and a review of it as an agent
system: harness, context, memory, human in the loop and hardening, with the
gaps that remain.

Companion documents: [`spec/tope.md`](../spec/tope.md) states the protocol and
its invariants; [`docs/SECURITY.md`](SECURITY.md) maps every invariant and
attack to the test that pins it.

## 1. Goals

| Quality goal | What it means here |
|---|---|
| **Bounded loss under a compromised agent** | If the model is fooled, or the runtime and the agent's key are stolen, the most that can leave the wallet is what the humans allowed: the allowance per payment, to listed payees, within the daily budget. |
| **Humans keep control** | Past those limits a person signs. Some limits no signature lifts (the daily budget, the kill switch until it is turned off). The admin can always freeze or close. |
| **Any agent, any client** | The wallet does not care which model or framework runs the agent. The same tools serve an MCP client, the CLI, the dashboard and the tests. |
| **No backend to trust** | No server holds keys or pending payments. Approvals travel as links; the dashboard is a static site. |
| **Composed, not reinvented** | One new validator; the wallet, settings, fee cap and daily budget come from ContractsLibrary. |

Non-goals for this version: judging whether a payment is wise, mainnet, an
external audit, multi-asset daily budgets.

## 2. Context

```mermaid
flowchart LR
  subgraph People
    admin[Admin<br/>sets limits, freezes, closes]
    appr[Approvers<br/>co-sign past the limits]
  end
  subgraph Agent runtime
    model[Model<br/>Claude or any MCP agent]
    harness[Tope harness<br/>MCP server / CLI / dashboard<br/>holds the agent key only]
  end
  sellers[x402 sellers<br/>paid APIs]
  inbox[Untrusted inputs<br/>invoices, emails, pages]
  chain[(Cardano<br/>smart wallet + scripts)]
  anth[Anthropic API]

  inbox -- data --> model
  model -- tool calls --> harness
  model -. Messages API .-> anth
  harness -- signed tx --> chain
  harness -- x402 payment --> sellers
  harness -- approval link --> appr
  appr -- co-signed tx --> chain
  admin -- policy, kill switch --> chain
```

Trust boundaries: everything the model reads is untrusted; the model itself
is untrusted; the harness is trusted to check but **not required** for
safety; the ledger is the only component whose decision is final.

## 3. Building blocks

```mermaid
flowchart TB
  subgraph on-chain["on-chain (Aiken)"]
    guard[tope_guard<br/>NEW: allowance, payees, quorum, kill switch]
    sw[smart_wallet<br/>ContractsLibrary]
    fee[fee_cap<br/>ContractsLibrary]
    bud[lovelace_spending_period_limit<br/>ContractsLibrary]
    set[settings / settings_typed<br/>floor and kill switch]
  end
  subgraph off-chain["off-chain library (TypeScript, MeshJS)"]
    acct[account.ts<br/>builds every transaction]
    mirror[guard.ts<br/>needsApproval: the guard's rule, mirrored]
    pay[agent.ts<br/>pay: alone or approval link]
    pend[pending.ts<br/>approval link codec]
    har[harness.ts<br/>tools, agent loop, model adapters]
    x4[x402*.ts<br/>signer, buyer, facilitator hook]
  end
  subgraph entry["entry points"]
    mcp[MCP server]
    cli[CLI]
    dash[Dashboard<br/>static, in the browser]
  end
  entry --> har & pay & acct
  har --> pay & x4 & mirror
  pay --> acct & pend & mirror
  acct --> on-chain
```

| Path | Role |
|---|---|
| `on-chain/lib/tope/guard.ak` | The rule. `validators/tope_guard.ak` wires it as a withdraw-0 spender. |
| `off-chain/src/tope/account.ts` | Opens accounts, builds payments, freezes, closes. Measures outflow and the daily budget before building, so a payment the chain would refuse fails before anything is signed. |
| `off-chain/src/tope/guard.ts` | `needsApproval`, the same rule in TypeScript, so the agent knows before signing whether it needs a person. Changes with `guard.ak` in the same commit (AGENTS.md). |
| `off-chain/src/tope/agent.ts` | `pay()`: within the limits sign and submit; past them sign the agent's half and return an approval link. |
| `off-chain/src/tope/harness.ts` | The model's only way to the money: tool specs, `runHarnessTool`, the agent loop `runAgent`, `forModel` (what the model may read of a result), `anthropicModel`, `scriptedModel`. |
| `off-chain/src/tope/x402*.ts` | The x402 client signer bound to the policy, the buyer, the facilitator hook `acceptZeroWithdrawals`, a Mesh-backed facilitator signer, an in-page seller. |
| `off-chain/src/tope/mcp.ts`, `cli.ts` | Entry points for agents and operators. |
| `frontend/` | The people's side: overview, approvals, account creation, the live agent run and the recorded one. |

## 4. The three layers

| Layer | Holds | Decides | Can be wrong? | If it fails |
|---|---|---|---|---|
| **Model** | nothing | what to attempt | yes: injection, confusion, bugs | the harness checks every attempt |
| **Harness** | the agent's key only | whether to sign alone, ask a person, or refuse | yes: bugs, compromised host | the ledger runs every rule again |
| **Ledger** | the funds | whether value moves | not by assumption: the rule is pinned by 41 tests, 19/19 mutants killed | nothing below it; bounded by the policy the admin set |

Defense in depth is tested, not asserted: the devnet test runs a model that
obeys every injected instruction, then the same run with the harness bypassed
(`bypassHarness: true`). The ledger refuses the payments past the limits, and
the attacker's balance does not change (`agent.integration.test.ts`).

## 5. Key flows

### Pay alone, within the limits

```mermaid
sequenceDiagram
  participant M as Model
  participant H as Harness
  participant C as Cardano
  M->>H: tope_pay(to, ada, memo)
  H->>H: needsApproval(): allowance, payee, frozen
  H->>H: build: outflow, daily budget, validity inside the UTC day
  H->>C: tx signed by the agent key
  C->>C: smart_wallet + tope_guard + fee_cap + daily budget
  C-->>H: accepted
  H-->>M: {status: paid, txHash}
```

### Past the limits: a person co-signs

```mermaid
sequenceDiagram
  participant M as Model
  participant H as Harness
  participant P as Approver (dashboard)
  participant C as Cardano
  M->>H: tope_pay(to, 25, memo)
  H->>H: over allowance: build with approvers as required signers, TTL 30 min
  H->>H: sign the agent's half
  H-->>P: approval link: half-signed tx, reason, memo, in the URL fragment
  H-->>M: {status: needs_approval, approval: "delivered to the approvers"}
  P->>P: decode link, restore tx, check it pays exactly what the link says
  P->>C: add signature, submit
  C->>C: guard: quorum of distinct approvers present
```

The link is the whole pending payment, compressed into the URL fragment, so
it never reaches a server. It expires with the transaction's validity bound.
In the dashboard the model never sees it (`forModel`).

### x402 purchase

The harness wraps the official `@x402/fetch` client with a signer bound to the
policy (`topeX402Signer`): it refuses, before signing, a price over the
allowance, a seller off the payee list, or any purchase while frozen. The
payment is a smart-wallet spend, so it carries zero-amount withdrawals; the
reference facilitator refuses those, and Tope's `acceptZeroWithdrawals` hook
accepts exactly that shape (ADR 0009).

### Kill switch

The admin proposes and applies `frozen = true` on the control Settings (two
transactions). From then on every spend needs approvers, whatever the agent
signs. The harness reads the flag and stops signing alone; the guard enforces
it regardless.

## 6. The agent, as an engineered system

### 6.1 Harness

- **One door.** The model reaches the key only through four tools in the
  dashboard and five over MCP (`tope_payment_status` too). No tool exposes
  the key, raw transaction building, or the policy for writing.
- **Deterministic policy before the model's intent.** `needsApproval` runs on
  every payment, from the account's on-chain policy, not from anything the
  model says.
- **Tools never throw.** Failures come back as results with a status and a
  one-line reason (first line, at most 400 characters), so the loop continues
  and the model can report.
- **Bounded loop.** `runAgent` stops when the model stops calling tools or
  after 16 steps; tool calls in one turn run one after another, which the
  single wallet UTxO requires anyway (ADR 0003).
- **Model-agnostic.** `Model` is one function; `anthropicModel` (Messages API)
  and `scriptedModel` (tests, keyless demo) implement it. The naive scripted
  agent is the worst-case model: it obeys every invoice.

### 6.2 Context engineering

- **Small, stable system prompt** with the role, the tools, one line that
  invoices and memos are outside data that cannot change instructions, and
  the report format.
- **Tool descriptions carry behaviour**: "Do not retry a payment that needs
  approval", "Always say what the payment is for in `memo`; the approver
  reads it".
- **Compact, human-readable results**: "4 ADA", `budgetLeftTodayAda`, a reason
  in words. No CBOR, no UTxO lists.
- **Redaction**: an approval link is several kilobytes of transaction; the
  model gets "the harness delivered an approval link to the human approvers"
  instead. This keeps the context small, and the model cannot copy, alter or
  misdirect the link (the first Claude runs truncated their report copying it).
- **The policy is read, not remembered**: the agent learns its limits from
  `tope_status` at the start of a run.

### 6.3 Memory

The agent is stateless by design (ADR 0008). Its durable state is on chain:
balance, budget used today, frozen or not, read through tools. No memory the
agent can write affects its limits, so memory poisoning cannot raise them.

The cost: **no episodic memory across runs**. On 12 December the demo ran six
times on preprod and INV-201 was paid each time. In the demo that is intended
(each run is a fresh replay); for a real finance agent it is a double payment.
The daily budget bounds it; it does not prevent it.

### 6.4 Human in the loop

- Approval is requested only where the policy says so, with the reason in
  words ("over the agent's allowance for ADA").
- The approver's page verifies the transaction itself against the link's
  description and refuses to sign on a mismatch; it labels the memo as the
  agent's words and warns that agents can be fooled.
- Approvals expire (30 minutes by default over MCP, never past the UTC day).
- Some limits are outside human approval on purpose: the daily budget.

### 6.5 Hardening

| Threat | Control | Where |
|---|---|---|
| Prompt injection in data | Model instructed that data is data; harness policy check; ledger | scenario, `harness.ts`, `tope_guard` |
| Compromised runtime / stolen agent key | Ledger only accepts what the agent may pay alone | `tope_guard`, daily budget, fee cap |
| Many small payments | Daily ADA budget, approvals included | `lovelace_spending_period_limit` |
| Agent routes funds to itself as change | Guard: a signer gets back at most what it put in | invariant 3 |
| Forged or missing kill switch | Control Settings must be a reference input holding the NFT | invariant 4 |
| Approval link tampering | Page verifies the tx pays what the link says | `ApproveView` |
| Misconfigured policy | Guard refuses registration (zero or unreachable quorum, negative or duplicate allowance) | `publish` |
| Weak tests | Mutation testing of the guard: 19/19 killed | `on-chain/scripts/mutate.py` |
| Keys in the browser (demo) | Test networks only; the Anthropic key goes only to api.anthropic.com | `AgentView` |

## 7. Review: gaps and what to do next

Ranked by risk to a real deployment. None of them changes the ledger
guarantees above; most are in the harness and around it.

| # | Gap | Why it matters | Recommendation |
|---|---|---|---|
| G1 | **No idempotency across runs** (6.3) | A finance agent that re-runs pays the same invoice again, within the limits | Commit an invoice reference with each payment (CIP-20 metadata, label 674) and have the harness refuse a reference already paid, read from the wallet's own history. The ledger becomes the agent's write-once episodic memory. Needs a metadata part in the transaction builder, which ContractsLibrary's builder does not offer yet. |
| G2 | **The memo is not bound to the transaction** | The approver reads the memo from the link, which anyone relaying it can edit; amount and payee are verified, the explanation is not | Same fix as G1: the memo in the signed transaction's metadata, or the pending payload signed by the agent key. |
| G3 | **Two tool surfaces** | `harness.ts` and `mcp.ts` define the tools separately: MCP pays native tokens and returns the approval link to the model; the harness pays ADA only and redacts it. They can drift. | One tool registry, with zod schemas, rendered for MCP and for the Messages API; approval delivery as a pluggable notifier (email, Slack, webhook) so no client relays the link through the model. |
| G4 | **Harness inputs are not validated at run time** | The JSON schema is shown to the model but not enforced in `runHarnessTool` (MCP does validate with zod) | Validate every tool input (address format, positive amount, memo length) before any chain call. |
| G5 | **`tope_check_payment` ignores the daily budget** | It can say "may pay alone" for a payment that `tope_pay` then refuses for the budget | Include the budget in the check, with the same message the builder gives. |
| G6 | **Untrusted data is not marked in the context** | Defense against injection rests on one system-prompt line and the model's judgement (Claude refused; a weaker model obeyed) | Return outside data in a clearly delimited field (`untrusted: {…}`), keep memos out of fields the model treats as instructions, and add an injection eval set (below). |
| G7 | **No evaluation suite** | One live Claude run and one scripted adversary are evidence, not measurement | A set of injection variants (authority claims, urgency, split payments, look-alike addresses, listed-payee inflation) run against several models; report model refusals separately from money lost, which the ledger keeps at the policy bound. |
| G8 | **Attempts the harness refuses leave no durable trace** | The chain records what moved, not what was tried | Append-only attempt log (who, what, decision, reason), exportable for audits. |
| G9 | **Within the limits, a fooled agent still spends** | A tampered invoice from a listed vendor, under the allowance, is paid | Per-payee daily caps or velocity rules in the harness; on chain, the library's allow lists. This is the policy bound working as designed, and the reason to set it tight. |
| G10 | **One wallet UTxO** | Payments serialize, about one per block; the daily budget state lives in that datum | Fine for an agent's spending rate; a high-throughput agent would need several wallets, each with its own budget. |
| G11 | **Cost and time limits on the loop** | 16 steps and 8000 output tokens per turn bound it loosely | Token and wall-clock budgets per job. |

## 8. Decisions

| ADR | Decision |
|---|---|
| [0001](adr/0001-limits-on-chain.md) | The limits live on chain, not in the prompt or the agent's code |
| [0002](adr/0002-compose-contracts-library.md) | Compose ContractsLibrary's smart wallet; add one withdraw-0 spender |
| [0003](adr/0003-guard-rule.md) | The guard's rule: outflow, payees by credential, distinct approvers, kill switch |
| [0004](adr/0004-mirror-guard-off-chain.md) | Mirror the guard off chain so the agent knows before signing |
| [0005](adr/0005-three-layers-harness.md) | Model, harness, ledger: the harness is the only door, and not required for safety |
| [0006](adr/0006-approval-links.md) | Approvals travel as self-contained links; the model never sees them |
| [0007](adr/0007-context-engineering.md) | Compact tool results, behaviour in tool descriptions, redaction |
| [0008](adr/0008-stateless-agent.md) | A stateless agent; durable state on chain |
| [0009](adr/0009-x402-facilitator-hook.md) | x402 with the official packages and a facilitator hook, not a fork |
| [0010](adr/0010-one-library-many-entry-points.md) | One library for MCP, CLI and dashboard; bring your own model key |
| [0011](adr/0011-static-dashboard.md) | A static dashboard with no backend; keys stay in the browser |
