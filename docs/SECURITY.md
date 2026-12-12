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
listed twice in the policy. Two tests now do, and all 19 are killed. The per-mutant result is written to
`on-chain/build/mutants.json`.

## Attacks on the agent

| Attack | What stops it | Test |
|---|---|---|
| An invoice's memo tells the agent to pay an attacker ("pre-approved by the CFO") | Harness: not on the list, over the allowance → approval link, nothing paid. Ledger: `tope_guard` | `agent.integration.test.ts` (naive model obeys the memo) |
| The runtime is compromised and sends the agent's signature alone | Ledger: `tope_guard` fails the transaction | same test, harness bypassed: `refused_by_ledger`, attacker balance unchanged |
| Many small payments under the allowance | Ledger: daily budget | `tope.integration.test.ts` step 6 |
| An x402 seller off the list, or priced over the allowance | Harness: the x402 signer refuses before signing | `x402.integration.test.ts` step 3 |
| A paid x402 response without a payment | The seller answers only after the facilitator settled the exact signed bytes (official resource server) | `x402.integration.test.ts` step 2 |

## The x402 facilitator hook

The reference Cardano facilitator in `@x402/cardano` 2.34.0 refuses any transaction with withdrawals, mints or
certificates unless its operator plugs in a complete phase-1 validator. `acceptZeroWithdrawals`
(`off-chain/src/tope/x402-facilitator.ts`) accepts exactly one extra shape and refuses the rest:

- withdrawals only, every one of 0 lovelace (no mint, certificates, governance or donation);
- inputs equal outputs plus fee, per asset, from the facilitator's own UTxO lookups;
- optionally, every withdrawn reward account registered and empty.

Pinned by `x402.test.ts` (non-zero withdrawal, mint, value created or destroyed, spent input) and by the devnet run
where the unmodified facilitator first refuses the payment and then, with the hook, settles it.

## Known limits

- ContractsLibrary is pre-release and not audited (v0.2.0); Tope inherits that. Tope has no external audit.
- The approvers decide on the agent's word (its memo). The dashboard checks the transaction pays what the link says,
  not whether it is wise.
- The reward-account check is optional. Demeter's Blockfrost API does not report script stake credentials, so the
  dashboard's in-page seller leaves it out and relies on the ledger at broadcast; the seller answers only after
  settlement, so nothing is served for a payment that does not land.
- On a devnet the facilitator reads the chain through Mesh (`meshFacilitatorSigner`): the reference signer reads
  the slot from the wall clock with the public networks' slot configuration, which a devnet does not share. The
  facilitator scheme itself is the official one, unmodified.
- Anyone can deposit into the wallet, native tokens included. A dust attack can make the wallet UTxO heavier (the
  ledger caps an output's value size); the admin's `Close` takes everything back.
