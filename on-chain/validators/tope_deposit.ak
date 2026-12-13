//// Delegated `tope_deposit` depositor script for a contracts-library smart
//// wallet (withdraw-0). See `lib/tope/deposit.ak` for the rule.
////
//// Like `tope_guard`, it is pinned to one wallet by its payment credential
//// and NFT name, keeps the canonical stateless `Data` (`0`) in the wallet's
//// `depositors` map, and validates its parameters when the wallet registers
//// it.

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use tope/deposit.{deposit_allowed, params_valid}

validator tope_deposit(
  wallet: Credential,
  wallet_token_name: AssetName,
  depositors: List<VerificationKeyHash>,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Depositor,
      fn(d) { params_valid(depositors) && withdrawal.stateless_data_valid(d) },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      withdrawal.Depositor,
      fn(t) { deposit_allowed(t.extra_signatories, depositors) },
    )
  }

  else(_) {
    fail
  }
}
