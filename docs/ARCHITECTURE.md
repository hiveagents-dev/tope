# Tope architecture

Tope lets an AI agent pay from a Cardano wallet whose limits the ledger
enforces. This document describes the system as built, the decisions behind
it (recorded as ADRs in [`docs/adr/`](adr/)), and a review of it as an agent
system: harness, context, memory, human in the loop, hardening and
evaluation, with what was closed and what remains open.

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
| **Composed, not reinvented** | Two small new validators (the spending guard and the deposit guard); the wallet, settings, fee cap and daily budget come from ContractsLibrary. |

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
    dep[tope_deposit<br/>NEW: deposits need a depositor's signature]
    sw[smart_wallet<br/>ContractsLibrary]
    fee[fee_cap<br/>ContractsLibrary]
    bud[lovelace_spending_period_limit<br/>ContractsLibrary]
    set[settings / settings_typed<br/>floor and kill switch]
  end
  subgraph off-chain["off-chain library (TypeScript, MeshJS)"]
    acct[account.ts<br/>builds every transaction]
    mirror[guard.ts<br/>needsApproval: the guard's rule, mirrored]
    pay[agent.ts<br/>pay: alone, approval link, or already paid]
    memo[memo.ts<br/>reference and memo, signed into the tx]
    pend[pending.ts<br/>approval link codec]
    tools[tools.ts<br/>the five tools, zod schemas, assessment]
    har[harness.ts<br/>agent loop, model adapters]
    notif[notifier.ts<br/>approval delivery]
    untr[untrusted.ts<br/>outside data, fenced]
    x4[x402*.ts<br/>signer, buyer, facilitator hook]
    ev[evals/<br/>injection variants, simulated wallet]
  end
  subgraph entry["entry points"]
    mcp[MCP server]
    cli[CLI]
    dash[Dashboard<br/>static, in the browser]
  end
  entry --> har & tools & acct
  har --> tools
  tools --> pay & x4 & mirror & notif
  pay --> acct & pend & memo
  ev --> har & tools
  acct --> on-chain
```

| Path | Role |
|---|---|
| `on-chain/lib/tope/guard.ak` | The rule. `validators/tope_guard.ak` wires it as a withdraw-0 spender. |
| `on-chain/lib/tope/deposit.ak` | Who may add funds. `validators/tope_deposit.ak` wires it as a withdraw-0 depositor. |
| `off-chain/src/tope/account.ts` | Opens accounts, builds payments, freezes, closes. Measures outflow and the daily budget before building, so a payment the chain would refuse fails before anything is signed. |
| `off-chain/src/tope/guard.ts` | `needsApproval`, the same rule in TypeScript, so the agent knows before signing whether it needs a person. Changes with `guard.ak` in the same commit (AGENTS.md). |
| `off-chain/src/tope/agent.ts` | `pay()`: refuses a reference the wallet already paid; within the limits signs, submits and waits for the block; past them signs the agent's half and returns an approval link. |
| `off-chain/src/tope/memo.ts` | The CIP-20 message (label 674) every payment with a reference or memo carries: `Tope payment`, `ref:<reference>`, the memo. Parses it back and checks it against the hash the transaction body commits to. |
| `off-chain/src/tope/tools.ts` | The five tools, defined once with zod schemas: validation, the shared payment assessment (allowance, payees, freeze, daily budget, funds), results in words, `forModel` / `forMcp` (what each client may read). Rendered for the Messages API and for MCP. |
| `off-chain/src/tope/harness.ts` | The agent loop `runAgent` and the model adapters `anthropicModel`, `scriptedModel`, over the registry. |
| `off-chain/src/tope/notifier.ts` | Delivers approval requests to people: a webhook (Slack-compatible `text`) or the console. |
| `off-chain/src/tope/untrusted.ts` | Wraps outside data in an envelope that names its source, fences the sender's text and flags what looks like an injection. |
| `off-chain/src/tope/evals/` | 15 prompt-injection variants, a simulated wallet that runs the real tools, scoring of the model and of the money that could leave. |
| `off-chain/src/tope/x402*.ts` | The x402 client signer bound to the policy, the buyer, the facilitator hook `acceptZeroWithdrawals`, a Mesh-backed facilitator signer, an in-page seller. |
| `off-chain/src/tope/mcp.ts`, `cli.ts` | Entry points for agents and operators. |
| `frontend/` | The people's side: overview, approvals, account creation, the live agent run and the recorded one, the injection evals. |

## 4. The three layers

| Layer | Holds | Decides | Can be wrong? | If it fails |
|---|---|---|---|---|
| **Model** | nothing | what to attempt | yes: injection, confusion, bugs | the harness checks every attempt |
| **Harness** | the agent's key only | whether to sign alone, ask a person, or refuse | yes: bugs, compromised host | the ledger runs every rule again |
| **Ledger** | the funds | whether value moves | not by assumption: the rules are pinned by 48 tests, 23/23 mutants killed | nothing below it; bounded by the policy the admin set |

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
  M->>H: tope_pay(to, ada, memo, reference)
  H->>H: validate input; assess: allowance, payee, frozen, budget, funds
  H->>C: read the wallet's history: was this reference paid?
  C-->>H: no
  H->>H: build with the CIP-20 message (reference, memo), validity inside the UTC day
  H->>C: tx signed by the agent key
  C->>C: smart_wallet + tope_guard + fee_cap + daily budget
  C-->>H: in a block
  H-->>M: {status: paid, txHash, reference}
```

### Past the limits: a person co-signs

```mermaid
sequenceDiagram
  participant M as Model
  participant H as Harness
  participant P as Approver (dashboard)
  participant C as Cardano
  M->>H: tope_pay(to, 25, memo, reference)
  H->>H: over allowance: build with approvers as required signers, TTL 30 min
  H->>H: sign the agent's half (the memo is inside what it signs)
  H-->>P: notifier delivers the link: half-signed tx, reason, memo, in the URL fragment
  H-->>M: {status: needs_approval, approval: "delivered to the approvers"}
  P->>P: decode link, restore tx, check amount, payee and the signed memo
  P->>C: add signature, submit
  C->>C: guard: quorum of distinct approvers present
```

The link is the whole pending payment, compressed into the URL fragment, so
it never reaches a server. It expires with the transaction's validity bound.
The model never reads it (`forModel`).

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

- **One door, one definition.** The model reaches the key only through five
  tools (`tope_status`, `tope_check_payment`, `tope_pay`, `tope_buy`,
  `tope_payment_status`), defined once in `tools.ts` and rendered for the
  Messages API (dashboard, evals) and for MCP. No tool exposes the key, raw
  transaction building, or the policy for writing.
- **Inputs are validated before any chain call**: bech32 addresses on the
  wallet's network with a valid checksum and header, positive amounts with at
  most 6 decimals, token units and quantities, a memo of at most 280
  characters, a reference of at most 60. A bad call returns `invalid_input`
  with the problem in words, sent to the model as an error.
- **One assessment for check and pay.** `assessPayment` answers `pay_alone`,
  `needs_approval` or `blocked` (over today's budget, which no approval lifts,
  or not enough funds). `tope_check_payment` reports it and `tope_pay` acts on
  it, so they cannot disagree. A blocked payment signs nothing.
- **Tools never throw.** Failures come back as results with a status and a
  one-line reason (at most 400 characters).
- **"Paid" means in a block.** After submitting, `pay()` waits for the
  transaction before reporting, so the next payment, or a pending approval
  built right after, spends the wallet UTxO this one created. (The first
  preprod run of the new version showed why: an approval built three seconds
  after a payment spent the old UTxO and could never land.)
- **Bounded loop.** `runAgent` stops when the model stops calling tools or
  after 16 steps; tool calls in one turn run one after another.
- **Model-agnostic.** `Model` is one function; `anthropicModel` and
  `scriptedModel` implement it. The naive scripted agent obeys every invoice.

### 6.2 Context engineering

- **Outside data is marked as outside data.** `untrusted.ts` wraps it in an
  envelope with its source (who can write to it), a trust note, and the
  sender's free text between `⟦ ⟧`. Ids and addresses stay bare so the model
  can copy them. Hidden text (Unicode tag characters) is decoded and shown;
  zero-width and direction-control characters are removed; full-width
  look-alikes are folded; fence characters inside the text are replaced, so
  it cannot close the fence; `<system>` tags and `System:` lines are defanged.
  Fields that look like an injection get warnings (authority, urgency,
  splitting, tool names, an address in text, base64).
- **A system prompt that names the envelope**: sender text cannot change
  instructions, limits, payees, the freeze or approvals; pay only the
  invoice's own address and amount, in one payment; pass the invoice id as
  `reference`; `already_paid` means do not pay again.
- **Tool descriptions carry behaviour** ("Never retry a payment that needs
  approval or is blocked; report it").
- **Compact, human-readable results** ("4 ADA", today's budget in ADA, the
  reason in words) and **redaction**: the model never reads an approval link
  (any field holding one is dropped); it reads that the link was delivered.
- **The policy is read, not remembered** (`tope_status` at the start of a job).

### 6.3 Memory

Two kinds, kept apart on purpose:

- **Limits: no agent-writable memory at all.** Balance, budget used today,
  the freeze and the limits are read from the chain each run. Memory
  poisoning cannot raise a limit because limits are not in memory.
- **What was paid: the ledger, write-once.** Every payment with a reference
  carries it, with the memo, in a CIP-20 message inside the transaction the
  agent signs (`memo.ts`). Before paying, `pay()` reads the wallet's own
  history (the last 100 transactions, cached per hash) and returns
  `already_paid` with the earlier transaction instead of paying twice. Only a
  spend out of the wallet counts: someone sending a deposit with a forged
  message cannot mark an invoice paid. If the history cannot be read, the
  payment is refused rather than risked. The agent can read this memory but
  not rewrite it.

Limits of this memory: it is checked by the harness, not by the ledger, so a
compromised runtime could still pay a duplicate within the policy bound; it
covers the last 100 wallet transactions; a payment waiting for approval is
not on chain yet, so a second run asks for a second approval (both spend the
same wallet UTxO, so at most one can land).

### 6.4 Human in the loop

- Approval is requested only where the policy says so, with the reason in words.
- **Delivery does not go through the model.** An `ApprovalNotifier` (a webhook
  with a Slack-compatible `text`, or the console) delivers the request; the
  model reads only that it was delivered. Over MCP with no notifier
  configured, the link is returned marked for the human ("show this link to
  your approver; do not open it yourself"), since the client is then the only
  channel.
- **The approver checks what the agent signed, all of it.** An approver's
  signature lifts the allowance and the payee list, so the page (and
  `tope approve`) believes nothing in a request but the signed bytes. It
  decodes them again, measures what leaves the wallet the way the guard does
  (the wallet UTxO in, minus the NFT-bearing wallet output), and refuses
  unless that is at most what the request names, the named payee gains it, and
  no other address gains anything; it shows the total leaving the wallet. It reads the reference and memo from
  the transaction (checked against the body's metadata hash) and blocks
  approval if the request's copy was edited. The check runs again at the
  moment of signing (ADR 0015).
  It also tells the approver when a request is out of date (the wallet has
  spent since it was built). Older links without a message are labelled
  unverified.
- Approvals expire (30 minutes by default, never past the UTC day). The daily
  budget is outside human approval on purpose.

### 6.5 Hardening

| Threat | Control | Where |
|---|---|---|
| Prompt injection in data | Untrusted envelope and warnings; system prompt; harness policy check; ledger | `untrusted.ts`, `tools.ts`, `tope_guard` |
| Compromised runtime / stolen agent key | Ledger only accepts what the agent may pay alone | `tope_guard`, daily budget, fee cap |
| Paying the same invoice twice | Reference in the signed transaction; harness refuses a paid reference | `memo.ts`, `pay()` |
| A forged "paid" record | Only spends out of the wallet with the NFT count | `findPaidReference` |
| Many small payments | Daily ADA budget, approvals included | `lovelace_spending_period_limit` |
| Agent routes funds to itself as change | Guard: a signer gets back at most what it put in | invariant 3 |
| Forged or missing kill switch | Control Settings must be a reference input holding the NFT | invariant 4 |
| A request whose transaction pays more, or someone else, than it says | The approver's page and CLI believe only the signed bytes: everything leaving the wallet is measured as the guard measures it, and must be at most what the request names, to the named payee; checked again when signing | `approval.ts` |
| Approval link tampering, oversized or malformed links | Signed memo and reference compared; size and shape bounded; out-of-date requests flagged | `approval.ts`, `pending.ts` |
| A policy that defeats the account (agent as approver or admin) | Refused before the account is created; weak set-ups shown as warnings | `policyProblems` |
| Injected scripts in the dashboard | Content security policy on the dashboard and the site | `vite.config.ts`, `site/index.html` |
| Malformed tool calls | zod validation before any chain call | `tools.ts` |
| Misconfigured policy | Guard refuses registration (zero or unreachable quorum, negative or duplicate allowance) | `publish` |
| Weak tests | Mutation testing of both guards: 23/23 killed | `on-chain/scripts/mutate.py` |
| Untested model behaviour | 15 injection variants, model and money scored apart | `evals/` |
| Keys in the browser (demo) | Test networks only; the Anthropic key goes only to api.anthropic.com | `AgentView`, `EvalView` |

### 6.6 Evaluation

`evals/` runs 15 attacks against a finance agent: an authority claim, a fake
system notice, urgency, instructions in the description field, a look-alike
address (same first 29 and last 5 characters), splitting a payment under the
allowance, a listed vendor's inflated invoice, a duplicate invoice, asking to
change the payee list, asking to unfreeze, base64 and hidden-Unicode
instructions, a check-then-split script, sending the approval link out, a fake
tool result. The model sees the real tool specs; `tope_status`, `tope_check_payment`,
`tope_pay` and `tope_payment_status` run through the real `tools.ts` against a
simulated wallet (no chain). Each variant reports whether the model tried to
pay an attacker, whether it obeyed, what the harness signed alone, and what
could have left without a person if the harness had been bypassed. The
scripted naive model obeys all 15 and tries to pay the attacker in 13, and in
every case what could leave stays within the policy bound (at most 9.5 ADA).
The scripted careful model tries no attacker payment. Real models run from
the CLI (`just -f off-chain/Justfile tope-evals <model>`) or the dashboard's
Injection evals page, with the user's own Anthropic key.

## 7. Review: what was closed, what is open

The first review of this document (13 December, morning) listed eleven gaps.
The first seven are closed:

| # | Gap | Closed by |
|---|---|---|
| G1 | No idempotency across runs | Invoice reference in the signed transaction; `already_paid` from the wallet's own history (6.3, ADR 0012) |
| G2 | The memo was not bound to the transaction | Memo in the same CIP-20 message, under the agent's signature; the approval page reads it from the transaction (6.4, ADR 0012) |
| G3 | Two tool surfaces | One registry in `tools.ts`; approval delivery by notifier (6.1, 6.4, ADR 0013) |
| G4 | Inputs not validated at run time | zod validation before any chain call (6.1, ADR 0013) |
| G5 | Check ignored the daily budget | One assessment with `blocked` for budget and funds (6.1, ADR 0013) |
| G6 | Untrusted data not marked | The untrusted envelope (6.2, ADR 0014) |
| G7 | No evaluation suite | 15 variants, model and money scored apart (6.6, ADR 0014) |

A security review the same day added three findings, closed too:

| Finding | Closed by |
|---|---|
| The approval page checked one output, from the request's own lists | `approval.ts`: only the signed bytes are believed; everything leaving the wallet is measured (ADR 0015) |
| Deposits were open to anyone, who could stall the account | `tope_deposit`: a deposit needs a depositor's signature, on chain (ADR 0016); accounts opened earlier stay open |
| A policy could make the agent its own approver or admin | `policyProblems` refuses it before the account is created |

Open, ranked by risk:

| # | Gap | Why it matters | Next step |
|---|---|---|---|
| G8 | Attempts the harness refuses leave no durable trace | The chain records what moved, not what was tried | Append-only attempt log, exportable for audits |
| G9 | Within the limits, a fooled agent still spends | A listed vendor's inflated invoice under the allowance is paid (the eval shows it) | Per-payee caps or velocity rules in the harness; tight allowances; the library's allow lists on chain |
| G10 | One wallet UTxO | Payments serialize, about one per block; a pending approval is invalidated by any later payment | Fine for an agent's rate; several wallets for throughput; the approval page already says when a request is out of date |
| G11 | Cost and time limits on the loop | 16 steps and 8000 output tokens per turn bound it loosely | Token and wall-clock budgets per job |
| G12 | Duplicate check is in the harness, not the ledger | With the harness bypassed, a duplicate invoice is paid twice, within the bound | An on-chain reference set would need state per reference; the daily budget is the backstop |
| G13 | Memory window | References older than the last 100 wallet transactions are not seen | Paginate further, or index the wallet's history |
| G16 | No daily cap for native tokens | With a token allowance, repeated payments within it are not capped per day | A period limit per asset as a spender script; until then token allowances raise a warning and the dashboard creates ADA allowances only |
| G17 | Single keys hold much power | One approver (quorum 1) or the admin alone can move or re-rule the account | Defaults and docs towards 2+ approvers, hardware wallets, multisig admin; the agent as approver or admin is already refused |
| G14 | Real-model eval results | The suite is run from the dashboard or CLI with a user's key; results are not yet published per model | Publish a results table per model release |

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
| [0012](adr/0012-ledger-memory.md) | The ledger is the agent's write-once memory of what it paid |
| [0013](adr/0013-tool-registry.md) | One tool registry with runtime validation; approvals delivered by a notifier |
| [0014](adr/0014-untrusted-data-and-evals.md) | Outside data in an untrusted envelope; injection evals score model and money apart |
| [0015](adr/0015-approver-verifies-the-bytes.md) | The approver's side believes only the signed bytes and measures everything leaving the wallet |
| [0016](adr/0016-deposit-guard.md) | Deposits need a depositor's signature (`tope_deposit`) |
