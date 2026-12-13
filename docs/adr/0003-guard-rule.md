# 0003. The guard's rule

Status: Accepted

## Context

The guard must decide, from the transaction alone, whether the agent's
signature is enough. Agents and attackers can shape transactions: split a
payment across outputs, park value at the wallet address without the NFT,
send "change" to the agent's own key, list an approver twice, leave the kill
switch out.

## Decision

- **Outflow** is measured per asset class on the NFT-bearing wallet inputs
  minus the NFT-bearing wallet outputs. Splitting or parking does not hide value.
- **Payees** match on the payment credential only (key or script), so a
  staking part does not matter and a script, such as an escrow, can be a payee.
  A signer may receive change, never more than it put in.
- **Approvals** count distinct approver keys among the signatories.
- **The kill switch** is the `frozen` field of a Settings UTxO that must be a
  reference input holding the control NFT.
- The guard passes iff `approved`, or (not frozen and to payees and every
  positive outflow is within its asset's allowance). An asset with no
  allowance has an allowance of zero.
- **Registration** rejects zero or unreachable quorums, negative allowances
  and duplicate asset classes.

## Consequences

- Stateless guard: its spender entry stays `0` on every spend.
- The parameters are baked into the script hash; a policy change registers a
  new guard (admin only).
- The daily budget is not in the guard: the library's period limit holds it,
  and approvals do not lift it.
- Spends serialize on one wallet UTxO, about one payment per block. Enough for
  an agent's spending rate; a high-throughput agent needs several wallets.
