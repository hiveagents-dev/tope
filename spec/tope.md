# Tope protocol

> Specification of Tope: a contracts-library smart wallet an AI agent can
> spend from, under limits the ledger enforces. The on-chain part that is new
> is the `tope_guard` spender script (`on-chain/validators/tope_guard.ak`,
> rule in `on-chain/lib/tope/guard.ak`); everything else is composed from
> ContractsLibrary.

## 1. Problem

An AI agent that pays for things (APIs, compute, vendors) needs a wallet. If
the agent holds a normal key, whoever controls the agent controls the money:
a prompt injection, a bug or a leaked key can empty it. Off-chain limits in
the agent's own code are bypassed by exactly those failures. Tope puts the
limits in validators, so even a fully compromised agent can only do what the
humans allowed.

## 2. Actors

| Actor | Credential | Can |
|---|---|---|
| **Agent** | payment key hash, a member of the wallet's M-of-N floor | sign spends; alone, only within its allowances and only to its payees |
| **Approvers** | payment key hashes, guard parameter (also floor members) | co-sign spends past the allowances, to other payees, or while frozen |
| **Admin** | payment key hash, wallet parameter and Settings auth | freeze/unfreeze, change the floor, close the account |
| **Depositors** | payment key hashes, `tope_deposit` parameter (by default the admin and the approvers; never the agent) | add funds |
| **Anyone** | none | nothing. In an account opened without depositors (before `tope_deposit` existed), deposit |

## 3. On-chain components

| Component | Source | Role in Tope |
|---|---|---|
| Smart wallet | ContractsLibrary `smart_wallet` | Holds the funds; one-shot NFT identity; M-of-N floor; runs every spender script on each spend |
| Config Settings | ContractsLibrary `settings` | The wallet's floor: `WalletConfig { members: [agent, approvers…], threshold: 1 }` |
| Control Settings | ContractsLibrary `settings_typed` | The kill switch: `TopeControl { frozen: Bool }` |
| `tope_guard` | **new** | Per-asset per-transaction allowances, payee list, human co-signature, kill switch |
| `fee_cap` | ContractsLibrary | Caps the fee of every wallet spend |
| `lovelace_spending_period_limit` | ContractsLibrary (optional) | Hard daily ADA budget, approvals included |
| `tope_deposit` | **new** | A deposit needs the signature of one of the account's depositors |

All spender scripts are withdraw-0 scripts registered with the wallet at
mint, keyed in the wallet datum's `spenders` map. `tope_deposit` is a
withdraw-0 script too, keyed in the datum's `depositors` map: the wallet
invokes it on every `Deposit`.

### `tope_deposit`

Parameters: the wallet's credential, the wallet NFT's name, and
`depositors: List<VerificationKeyHash>`. Stateless: its entry in the
`depositors` map stays `0`. `publish` rejects an empty `depositors` list.
`withdraw` passes iff at least one depositor is among the transaction's
signatories. Without it, anyone could deposit: each deposit spends the
wallet's single UTxO, so an outsider could keep cancelling payments that wait
for an approver, outrun the agent's payments, or add junk tokens until the
wallet UTxO no longer fits a transaction.

## 4. `tope_guard`

### Parameters

| Parameter | Type | Meaning |
|---|---|---|
| `wallet` | `Credential` | The smart wallet's payment credential (`Script`) |
| `wallet_token_name` | `AssetName` | The wallet NFT's asset name |
| `control_policy` | `PolicyId` | Policy id of the control Settings NFT |
| `control_token_name` | `AssetName` | Asset name of the control Settings NFT |
| `approvers` | `List<VerificationKeyHash>` | Humans who can approve |
| `quorum` | `Int` | Distinct approvers needed |
| `allowances` | `List<Allowance { policy, name, max }>` | Per-transaction allowance per asset class; lovelace is `("", "")` |
| `payees` | `List<Credential>` | Payment credentials the agent may pay alone; empty means anyone |

The parameters are baked into the script hash, so the guard is pinned to one
wallet and one policy. Changing the policy means registering a new guard
through the wallet's `UpdatePermissions` (admin only).

### State

Stateless: its entry in the wallet's `spenders` map is the canonical `0`,
kept unchanged on every spend (the library's `reference_withdraw`).

### `publish` (registration)

Accepts registration only if the parameters are sane: `quorum > 0`,
`quorum <= |distinct approvers|`, every `max >= 0`, at most one allowance per
asset class; and the wallet output's `Data` for the guard is `0`. Accepts
unregistration only when the guard is leaving the wallet (the library's
`reference_publish`).

### `withdraw` (every spend)

Let `outflow` be, for every asset class, the value of the NFT-bearing wallet
inputs minus the value of the NFT-bearing wallet outputs. Let `frozen` be the
`current` value of the Settings UTxO holding the control NFT, which must be a
reference input. Let `approved` be: at least `quorum` distinct `approvers`
are in the transaction's `extra_signatories`.

Let `to_payees` be true when `payees` is empty, or else when every output's
payment credential is the wallet's, a listed payee's, or a signer's key, and
no signer gets back more of any asset class than its own inputs held (its
change, never wallet funds).

The guard passes iff:

```
frozen      →  approved
not frozen  →  approved  ∨  ( to_payees  ∧  ∀ (asset, q) ∈ outflow, q > 0 :
                                             ∃ allowance for asset  ∧  q ≤ max )
```

An asset class with no allowance has an allowance of zero. Payees match on
the payment credential only, so a payee's staking part does not matter, and
a script credential (a merchant's escrow, say) can be a payee.

## 5. Transactions

| Transaction | Signed by | Scripts | Notes |
|---|---|---|---|
| Launch config Settings | admin | `settings` mint | one settings NFT per transaction |
| Launch control Settings | admin | `settings_typed` mint | `frozen = False` |
| Mint wallet | admin | `smart_wallet` mint; guard, fee cap, budget `publish` | registers the three spender scripts |
| Restrict deposits | admin | wallet `UpdatePermissions`; `tope_deposit` `publish` | adds the depositor script to the wallet and registers it; its own transaction, to stay under the 16 KB limit |
| Publish reference scripts | admin | none | optional; outputs at the admin's address |
| Deposit | a depositor | `smart_wallet` spend (`Deposit`); `tope_deposit` `withdraw` | spenders unchanged; the depositor is a required signer |
| Pay (agent alone) | agent | wallet `Spend`; guard, fee cap, budget `withdraw` | config and control Settings as reference inputs |
| Pay (approved) | agent + approvers | same | approvers added as required signers |
| Freeze / unfreeze | admin | `settings_typed` propose, then apply | two transactions |
| Open deposits | admin | wallet `UpdatePermissions`; `tope_deposit` `publish` (unregister) | removes the depositor script; required before `Close` |
| Close | admin | wallet `Close`; scripts `publish` (unregister) | every asset to the admin; deposits refunded |

## 6. Invariants

1. **The agent cannot move more than its allowance per transaction without
   approvers.** Value is measured on the wallet's NFT-bearing UTxOs only, so
   splitting a payment across outputs, or parking value in an NFT-less output
   at the wallet address, still counts as outflow.
2. **The agent cannot move an asset it has no allowance for** without
   approvers.
3. **With a payee list, the agent alone pays only listed payees.** Its own
   key may receive change, but never more than it put into the transaction,
   so the agent cannot route wallet funds to itself.
4. **While frozen, nothing leaves the wallet without approvers.** Leaving the
   control Settings out of the transaction fails the guard; so does a
   look-alike UTxO without the control NFT.
5. **Approvals count distinct keys.** A key listed twice, or a key that is
   not an approver, adds nothing.
6. **The daily ADA budget holds for everyone.** The library's period limit
   runs on every spend, approved or not; only the admin can change it.
7. **Fees are capped.** The library's `fee_cap` runs on every spend.
8. **The admin can always recover the funds** with `Close`, which needs no
   other signature.
9. **Only a depositor can add funds.** A deposit without a depositor's
   signature fails `tope_deposit`; a deposit that leaves the script out fails
   the wallet, which requires every depositor script to be invoked. So nobody
   outside the account can move the wallet's UTxO.

## 7. Trust and limits

- The approvers decide on the agent's word (the memo in the approval link).
  The dashboard shows that word as the agent's, reads it from the signed
  transaction, and checks that nothing leaves the wallet beyond what the
  request names, to the named payee and no one else; it cannot know whether
  the payment is wise.
- A plain transfer to the wallet's address (not a `Deposit`) creates an
  output without the wallet's NFT. No path can spend it: the funds are lost.
  Fund the wallet only through `Deposit`.
- Native tokens have a per-payment allowance but no daily cap: the library's
  period limit covers ADA.
- Within its allowances and its payee list the agent can spend up to the
  daily budget. Without a payee list it can pay anyone. Accounts that must
  never pay anyone else, approvers included, can add the library's
  `payment_staking_allow_list` to the same wallet.
- Freezing takes two transactions (propose, apply) with `applyDelay = 0`.
- The admin key is the root of the account. Losing it leaves the funds
  spendable by the floor (agent and approvers) under the guard, but nobody
  can freeze, reconfigure or close.
- ContractsLibrary is pre-release and not audited (v0.2.0). Tope inherits
  that status.
