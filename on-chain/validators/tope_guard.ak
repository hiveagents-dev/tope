//// Delegated `tope_guard` spender script for a contracts-library smart
//// wallet (withdraw-0). See `lib/tope/guard.ak` for the rule.
////
//// Like the library's reference scripts, it is pinned to one wallet by its
//// payment credential and NFT name, keeps the canonical stateless `Data`
//// (`0`) in the wallet's `spenders` map, and validates its parameters when
//// the wallet registers it.

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use tope/guard.{Allowance, guard_allows, params_valid}

validator tope_guard(
  wallet: Credential,
  wallet_token_name: AssetName,
  control_policy: PolicyId,
  control_token_name: AssetName,
  approvers: List<VerificationKeyHash>,
  quorum: Int,
  allowances: List<Allowance>,
  payees: List<Credential>,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      fn(d) {
        params_valid(approvers, quorum, allowances) && withdrawal.stateless_data_valid(
          d,
        )
      },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      withdrawal.Spender,
      fn(t) {
        guard_allows(
          t,
          wallet,
          wallet_token_name,
          control_policy,
          control_token_name,
          approvers,
          quorum,
          allowances,
          payees,
        )
      },
    )
  }

  else(_) {
    fail
  }
}
