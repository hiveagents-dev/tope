//// Tope guard: human-in-the-loop spending policy for agent-operated wallets.
////
//// A Tope account is a contracts-library smart wallet whose M-of-N floor
//// lists the AI agent's key, so the agent can sign spends on its own. The
//// guard is one more delegated withdraw-0 spender script in that wallet. On
//// every spend it measures the wallet's net outflow per asset class and
//// decides whether the agent may act alone:
////
////   - each asset class the account allows has a per-transaction allowance;
////     outflows at or under it need no human;
////   - an outflow above its allowance, or of an asset class with no
////     allowance at all, needs `quorum` distinct approvers to sign;
////   - while the account is frozen (a kill switch kept in a contracts-library
////     Settings UTxO), every outflow needs the approvers.
////
//// The guard only decides when humans must co-sign. Cumulative budgets,
//// recipient allow-lists and fee caps come from the library's own reference
//// scripts, composed in the same wallet.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Credential}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}
use contracts_library/smart_wallet/checks.{sum_at_credential}

/// How much of one asset class the agent may move per transaction without a
/// human co-signature. Lovelace is `policy: ""`, `name: ""`.
pub type Allowance {
  policy: PolicyId,
  name: AssetName,
  max: Int,
}

/// The account-wide control flags, kept as the `current` value of a
/// contracts-library Settings UTxO (the `settings_typed` shape: a single-field
/// constructor). `frozen` is the kill switch.
pub type TopeControl {
  frozen: Bool,
}

/// Net outflow of the wallet in this transaction: for every asset class, what
/// the NFT-bearing wallet inputs held minus what the NFT-bearing wallet
/// outputs hold. Positive quantities left the wallet. Value moved to an
/// NFT-less output at the wallet address counts as outflow, because it is no
/// longer wallet funds.
pub fn net_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Assets {
  let input =
    sum_at_credential(
      list.map(self.inputs, fn(input) { input.output }),
      wallet,
      wallet_token_name,
    )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  assets.merge(input, assets.negate(output))
}

/// The allowance for one asset class, if the account defines one.
pub fn allowance_of(
  allowances: List<Allowance>,
  policy: PolicyId,
  name: AssetName,
) -> Option<Int> {
  list.find(allowances, fn(a) { a.policy == policy && a.name == name })
    |> option_map(fn(a) { a.max })
}

fn option_map(opt: Option<a>, f: fn(a) -> b) -> Option<b> {
  when opt is {
    Some(x) -> Some(f(x))
    None -> None
  }
}

/// True when every positive outflow fits its allowance. An asset class with
/// no allowance has a budget of zero, so moving any of it needs approval.
pub fn within_allowances(outflow: Assets, allowances: List<Allowance>) -> Bool {
  assets.flatten(outflow)
    |> list.all(
        fn(entry) {
          let (policy, name, quantity) = entry
          if quantity <= 0 {
            True
          } else {
            when allowance_of(allowances, policy, name) is {
              Some(max) -> quantity <= max
              None -> False
            }
          }
        },
      )
}

/// True when at least `quorum` distinct approvers signed the transaction.
pub fn approved(
  signatories: List<VerificationKeyHash>,
  approvers: List<VerificationKeyHash>,
  quorum: Int,
) -> Bool {
  let signed =
    list.unique(approvers)
      |> list.count(fn(approver) { list.has(signatories, approver) })
  signed >= quorum
}

/// Read the kill switch from the control Settings UTxO, which must be a
/// reference input of the transaction. A missing or malformed control UTxO
/// fails the spend, so the agent can never get around the switch by leaving
/// it out.
pub fn read_control(
  self: Transaction,
  control_policy: PolicyId,
  control_token_name: AssetName,
) -> TopeControl {
  let datum = get_settings_datum(self, control_policy, control_token_name)
  expect control: TopeControl = datum.current
  control
}

/// The guard rule for one spend.
pub fn guard_allows(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  control_policy: PolicyId,
  control_token_name: AssetName,
  approvers: List<VerificationKeyHash>,
  quorum: Int,
  allowances: List<Allowance>,
) -> Bool {
  let control = read_control(self, control_policy, control_token_name)
  let humans_signed = approved(self.extra_signatories, approvers, quorum)
  if control.frozen {
    humans_signed
  } else {
    within_allowances(
      net_outflow(self, wallet, wallet_token_name),
      allowances,
    ) || humans_signed
  }
}

/// Parameters are checked when the guard is registered with a wallet, so a
/// misconfigured guard can never be attached: a positive quorum the approvers
/// can actually reach, non-negative allowances and one allowance per asset
/// class.
pub fn params_valid(
  approvers: List<VerificationKeyHash>,
  quorum: Int,
  allowances: List<Allowance>,
) -> Bool {
  let distinct_approvers = list.length(list.unique(approvers))
  let classes = list.map(allowances, fn(a) { (a.policy, a.name) })
  and {
    quorum > 0,
    quorum <= distinct_approvers,
    list.all(allowances, fn(a) { a.max >= 0 }),
    list.length(list.unique(classes)) == list.length(classes),
  }
}
