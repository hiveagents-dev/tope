# 0016. Deposits need a depositor's signature

Status: Accepted (13 December 2026).

## Context

ContractsLibrary's smart wallet runs every script in its datum's
`depositors` map on a `Deposit`; with an empty map, anyone may deposit. Tope
accounts had an empty map. A security review found what that allows: each
deposit spends the wallet's single UTxO, so an outsider paying only fees could
keep cancelling payments that wait for an approver, outrun the agent's own
payments, push paid references out of the duplicate check's window, or add
junk tokens until the wallet UTxO no longer fits a transaction. Nothing could
be taken, but the account could be stopped.

## Decision

A second validator, `tope_deposit` (`on-chain/lib/tope/deposit.ak`): a
stateless withdraw-0 depositor script, pinned to one wallet, that passes only
when one of its `depositors` (payment key hashes) signed the transaction, and
refuses registration with an empty list.

`createAccount` lists the admin and the approvers as depositors unless the
caller passes a list; an explicit empty list keeps deposits open and raises a
warning. The agent's key is refused as a depositor. `TopeAccount.deposit`
adds the script and the payer as a required signer, and refuses a payer who
is not a depositor before building.

The guard is added by its own transaction, right after the wallet is minted:
an `UpdatePermissions`, signed by the admin, that lists it in the wallet's
`depositors` map and registers it. Registering it at mint, next to the three
spender scripts, would exceed the 16 KB transaction limit (17.4 KB measured).
For the same reason closing an account takes two transactions: the guard is
removed and unregistered, then the wallet is closed (`closeAccount`).

Accounts opened earlier have no depositor script and keep working as they
were: `TopePolicy.depositors` absent means open deposits. The reference
account on preprod is one of those.

## Options

- **Leave deposits open** and document it. The account can be stalled for
  the price of fees.
- **An asset allow-list for deposits.** Stops junk tokens, not the stalling.
- **A signature from a member (chosen).** Stops both; funding an agent's
  wallet is an owner's act anyway.

## Consequences

- Nobody outside the account can move the wallet's UTxO, so a pending
  approval can only be overtaken by the account's own activity.
- Opening an account takes one more transaction, and closing it one more.
  Between the mint and the guard's transaction the wallet accepts any
  deposit; if that second transaction fails, the dashboard offers the admin
  "Restrict deposits now" (`restrictDeposits`).
- A deposit pays for one more script execution, and the deposit transaction
  carries the script (deposits are rare; it is not published by reference).
- x402 sellers and other third parties cannot push funds into the wallet;
  refunds go to an address the owner controls.
- A plain transfer to the wallet's address is still possible and still lost
  (the ledger cannot refuse a payment to an address); the dashboard warns.
