//// Tope deposit guard: who may add funds to an agent's wallet.
////
//// A contracts-library smart wallet with an empty `depositors` map accepts a
//// deposit from anyone. Every deposit spends the wallet's single UTxO, so an
//// outsider could keep invalidating payments that wait for an approver,
//// outrun the agent's own payments, or fill the wallet with junk tokens until
//// its UTxO no longer fits a transaction. They would gain nothing, but the
//// account would stop working.
////
//// This guard is a delegated depositor script (withdraw-0) that closes that
//// door: a deposit goes through only when one of the account's `depositors`
//// (its admin and approvers; never the agent) signs the transaction.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}

/// True when at least one of the account's depositors signed.
pub fn deposit_allowed(
  signatories: List<VerificationKeyHash>,
  depositors: List<VerificationKeyHash>,
) -> Bool {
  list.any(depositors, fn(key) { list.has(signatories, key) })
}

/// Checked when the guard is registered with a wallet: with no depositors the
/// wallet could never be funded again.
pub fn params_valid(depositors: List<VerificationKeyHash>) -> Bool {
  !list.is_empty(depositors)
}
