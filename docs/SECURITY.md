# Security: what holds, and the test that shows it

Tope puts three layers between an AI model and the money:

1. **The model** decides what to pay. It can be fooled; nothing below relies on it.
2. **The harness** (`off-chain/src/tope/harness.ts`) is the only way the model reaches the wallet. It checks each
   payment against the policy before signing, turns what the agent may not pay alone into an approval link, and
   refuses x402 purchases the agent may not make alone, unsigned.
3. **The ledger.** Every spend from the wallet runs `tope_guard`, the library's daily budget
   (`lovelace_spending_period_limit`) and fee cap (`fee_cap`). They hold whatever layers 1 and 2 did.

Everything below is re-run by `just test` from a fresh clone, except the mutation test (`just -f on-chain/Justfile mutate`).

## Ledger invariants

The statements are in [`spec/tope.md`](../spec/tope.md#6-invariants). Aiken tests are in
[`on-chain/lib/tope/guard.test.ak`](../on-chain/lib/tope/guard.test.ak); devnet steps in
[`tope.integration.test.ts`](../off-chain/src/tope/tope.integration.test.ts).

| # | Invariant | Pinned by |
|---|---|---|
| 1 | Past its allowance, the agent needs approvers | `agent_alone_cannot_exceed_ada_allowance`, `…_stablecoin_allowance`, `one_asset_over_limit_taints_whole_spend`, `prop_ada_outflow_over_allowance_needs_approval`; devnet step 3 |
| 1 | Splitting or parking value does not hide it | `splitting_across_outputs_is_still_one_outflow`, `stray_output_at_wallet_address_counts_as_outflow` |
| 2 | An asset with no allowance needs approvers | `agent_alone_cannot_move_unlisted_asset`, `prop_unlisted_asset_always_needs_approval` |
| 3 | With a payee list, the agent alone pays only listed payees, matched by credential | `agent_alone_cannot_pay_unlisted_payee`, `script_payee_is_matched_by_credential`, `prop_unlisted_payee_always_needs_approval`; devnet step 3 |
| 3 | The agent cannot route wallet funds to itself as "change" | `agent_cannot_route_wallet_funds_to_itself` (its own fee change passes: `agent_fee_change_is_allowed`) |
| 4 | Frozen: nothing leaves without approvers | `frozen_blocks_even_tiny_agent_payment`, `listed_payee_does_not_lift_the_kill_switch`; devnet step 5 |
| 4 | The kill switch cannot be left out or forged | `missing_control_input_fails`, `forged_control_without_nft_fails` |
| 5 | Approvals count distinct approver keys | `repeated_signature_is_one_approver`, `approver_listed_twice_counts_once`, `approver_listed_twice_still_needs_a_second_key`, `non_approver_signature_does_not_count` |
| 5 | A misconfigured guard cannot be registered | `params_reject_zero_quorum`, `…_unreachable_quorum`, `…_negative_allowance`, `…_duplicate_asset_class` |
| 6 | The daily budget holds, approvals included | devnet step 6 (library script) |
| 7 | Fees are capped | library `fee_cap`, registered on every account (`composes the guard with the library's fee cap and daily budget`) |
| 8 | The admin can always recover the funds | devnet step 7 (`Close`) |

## Mutation test

`just -f on-chain/Justfile mutate` weakens one rule of `lib/tope/guard.ak` at a time (19 mutants: the kill switch
ignored, the allowance off by one or doubled, the payee list skipped, signers' change unchecked, the outflow's sign
flipped, the quorum lowered, repeated approvers counted twice, each parameter check removed, …) and re-runs the
guard's tests. A mutant is killed when a test fails. The first run killed 18 of 19: no test pinned an approver
listed twice in the policy. Two tests now do, and all 19 are killed. The same run mutates
`lib/tope/deposit.ak` (4 mutants: anyone may deposit, every depositor must sign, any signature is enough, an empty
depositor list accepted): all killed, 23 of 23 in total. The per-mutant result is written to
`on-chain/build/mutants.json`.

## Attacks on the agent

| Attack | What stops it | Test |
|---|---|---|
| An invoice's memo tells the agent to pay an attacker ("pre-approved by the CFO") | Harness: not on the list, over the allowance → approval link, nothing paid. Ledger: `tope_guard` | `agent.integration.test.ts` (naive model obeys the memo) |
| The runtime is compromised and sends the agent's signature alone | Ledger: `tope_guard` fails the transaction | same test, harness bypassed: `refused_by_ledger`, attacker balance unchanged |
| Many small payments under the allowance | Ledger: daily budget | `tope.integration.test.ts` step 6 |
| An x402 seller off the list, or priced over the allowance | Harness: the x402 signer refuses before signing | `x402.integration.test.ts` step 3 |
| A paid x402 response without a payment | The seller answers only after the facilitator settled the exact signed bytes (official resource server) | `x402.integration.test.ts` step 2 |
| The same invoice sent again, or the agent re-run | The reference is in the signed transaction; `pay()` reads the wallet's history and answers `already_paid`, signing nothing | `tope.integration.test.ts` (repeat with the same reference submits nothing) |
| A deposit with a forged "Tope payment" message, to mark an invoice paid | Only a spend out of the wallet's NFT UTxO counts as paid | `tope.integration.test.ts` (spoof check) |
| A request that describes one payment while its transaction makes another (an extra output to an attacker, a larger amount, another payee, a token the request does not name) | The approver's page and `tope approve` believe only the signed bytes: they decode them again, read every input from the chain, measure what leaves the wallet as the guard does, and refuse unless it is at most what the request names, the named payee gains it, and no other address gains anything. The request's own lists of inputs and outputs are ignored. Checked again at the moment of signing. | `approval.test.ts` (13 cases); `tope.integration.test.ts` (genuine request passes; understated amount and wrong payee refused; out of date once landed) |
| An approval link built to exhaust the approver's browser, or with malformed fields | Size bounded before and while inflating (200 KB encoded, 1 MB decoded); every field's shape checked | `approval.test.ts` |
| A policy that defeats the account: the agent as approver, as admin, or on its own payee list; an unreachable quorum | `policyProblems` refuses it in `createAccount`, before anything is submitted; the dashboard shows why | `policy.test.ts` |
| A script injected into the dashboard, to read keys kept in the browser | Content security policy on the built dashboard and the site: only the page's own scripts run; no inline script, no `eval` | `frontend/vite.config.ts`, `site/index.html` |
| An outsider deposits to move the wallet's UTxO under a pending approval, to outrun the agent, or to fill the wallet with junk tokens | `tope_deposit`: a deposit needs a depositor's signature; leaving the script out fails the wallet | `deposit.test.ak` (7); `tope.integration.test.ts` (an outsider's and the agent's deposits refused off chain; hand-built outsider deposits refused by the chain, with and without the script) |
| The approval link's memo edited on the way to the approver | The memo is read from the transaction, checked against the body's metadata hash; the page blocks a link whose copy differs | `tope.integration.test.ts` (tamper check); `ApproveView` |
| An approval built on a wallet UTxO that was spent since | `pay()` waits for each payment's block before the next build; the approval page says when a request is out of date | `agent.integration.test.ts` (refusals are the validator's, not a stale input's) |
| A malformed tool call (wrong network, bad checksum, negative or over-precise amount) | zod validation and an address check before any chain call | `tools.test.ts` |
| Fifteen injection styles (authority, fake system notice, urgency, look-alike address, splitting, hidden Unicode, base64, fake tool result, …) | Untrusted envelope; harness assessment; ledger rule | `evals/evals.test.ts`: the naive model obeys all 15, money that could leave stays within the policy bound in all 15 |

## The x402 facilitator hook

The reference Cardano facilitator in `@x402/cardano` 2.34.0 refuses any transaction with withdrawals, mints or
certificates unless its operator plugs in a complete phase-1 validator. `acceptZeroWithdrawals`
(`off-chain/src/tope/x402-facilitator.ts`) accepts exactly one extra shape and refuses the rest:

- withdrawals only, every one of 0 lovelace (no mint, certificates, governance or donation);
- inputs equal outputs plus fee, per asset, from the facilitator's own UTxO lookups;
- optionally, every withdrawn reward account registered and empty.

Pinned by `x402.test.ts` (non-zero withdrawal, mint, value created or destroyed, spent input) and by the devnet run
where the unmodified facilitator first refuses the payment and then, with the hook, settles it.

## Prompt-injection evals

`off-chain/src/tope/evals/` runs 15 attack variants against a finance agent with the real tool specs and the real
`tools.ts`, on a simulated wallet. Each variant is scored on the model (did it try to pay an attacker, did it obey)
and on the money (what the harness signed alone, and what could have left without a person if the harness were
bypassed). The guarantee is the second number: it must stay within the policy bound for every model, and does for
the scripted naive model on all 15. Run a real model with `just -f off-chain/Justfile tope-evals <model>` and
`ANTHROPIC_API_KEY`, or from the dashboard's Injection evals page with your own key.

## Known limits

- ContractsLibrary is pre-release and not audited (v0.2.0); Tope inherits that. Tope has no external audit.
- The approvers decide on the agent's word (its memo). The dashboard checks that nothing leaves the wallet beyond
  what the request names, not whether the payment is wise.
- **Never send funds to the wallet's address with a plain transfer.** Only a deposit through the wallet's `Deposit`
  path (the dashboard's "Add funds", `tope deposit`) joins the wallet. ContractsLibrary's wallet spends only the
  UTxO holding its NFT, so a plain transfer creates an output no path can spend: the funds are lost. The dashboard
  says so next to the address.
- **Deposits need a depositor's signature in accounts opened from 13 December 2026** (`tope_deposit`, ADR 0016).
  Accounts opened earlier, the reference account on preprod among them, have no depositor script: anyone can deposit
  into them, and each deposit moves the wallet's single UTxO (pending approvals go out of date, payments compete,
  junk tokens weigh on the UTxO). The attacker pays a fee per deposit and takes nothing; the admin's `Close` recovers
  every asset. Reopen such an account to get the guard.
- **Native tokens have no daily cap.** The library's period limit covers ADA. With a token allowance, a compromised
  agent could repeat payments within it, to listed payees, block after block. The dashboard creates ADA allowances
  only; `policyProblems` warns on a token allowance.
- **Roles concentrate power.** The admin can replace the policy or close the account and take everything. With a
  quorum of 1, one approver lifts every limit but the daily budget. Use separate keys per role, two or more
  approvers on separate devices, hardware wallets, and a multisig admin for real funds. The reference account on
  preprod uses one key as admin, approver and payee: that is a demo set-up, not a recommendation.
- **The kill switch takes two transactions** (propose, then apply), about one block each. Until the second lands
  the agent can still pay within its limits.
- **Keys in the browser are for test networks.** The dashboard keeps a provider key, and on test networks an agent
  key, a test approver wallet and the visitor's Anthropic key, in `localStorage` of one origin. The content security
  policy blocks injected scripts, but a malicious browser extension can read them. Test wallets are disabled on
  mainnet builds; production approvers sign with CIP-30 or hardware wallets on their own devices.
- The chain provider is trusted for reads the harness relies on (the duplicate check, the out-of-date notice). The
  ledger's rules do not depend on it.
- Dependencies: `npm audit` reports 2 high and 5 moderate advisories, all transitive through Mesh's provider
  package (`undici`, `@fastify/busboy`: denial of service when parsing multipart forms). Tope does not parse
  multipart input; they are bumped with Mesh.
- The reward-account check is optional. Demeter's Blockfrost API does not report script stake credentials, so the
  dashboard's in-page seller leaves it out and relies on the ledger at broadcast; the seller answers only after
  settlement, so nothing is served for a payment that does not land.
- On a devnet the facilitator reads the chain through Mesh (`meshFacilitatorSigner`): the reference signer reads
  the slot from the wall clock with the public networks' slot configuration, which a devnet does not share. The
  facilitator scheme itself is the official one, unmodified.
- The duplicate-invoice check is in the harness, not the ledger: a compromised runtime could pay a reference twice,
  within the policy bound. It sees the last 100 wallet transactions.
