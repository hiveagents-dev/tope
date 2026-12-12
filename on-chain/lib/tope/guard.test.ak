//// Tests for the Tope guard rule, including adversarial attempts by a
//// compromised agent to move funds past its allowances.

use aiken/fuzz
use cardano/address.{
  Credential, Script, VerificationKey, from_script, from_verification_key,
}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use tope/guard.{
  Allowance, TopeControl, approved, guard_allows, net_outflow, params_valid,
  within_allowances,
}

// ------------------------------------------------------------------ fixtures

const wallet_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const wallet_token = "tope"

const control_policy =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const control_token = "control"

const usdm_policy = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const usdm = "USDM"

const meme_policy = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const agent = #"a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9"

const alice = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const bob = #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

const mallory = #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

const vendor = #"0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e"

/// 10 ADA and 50 USDM per transaction without a human.
fn allowances() -> List<Allowance> {
  [
    Allowance { policy: "", name: "", max: 10_000_000 },
    Allowance { policy: usdm_policy, name: usdm, max: 50_000_000 },
  ]
}

fn nft() -> Assets {
  assets.from_asset(wallet_hash, wallet_token, 1)
}

fn ref(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: i,
  }
}

fn wallet_input(value: Assets) -> Input {
  Input {
    output_reference: ref(0),
    output: Output {
      address: from_script(wallet_hash),
      value: assets.merge(value, nft()),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn wallet_output(value: Assets) -> Output {
  Output {
    address: from_script(wallet_hash),
    value: assets.merge(value, nft()),
    datum: NoDatum,
    reference_script: None,
  }
}

fn pay(to: ByteArray, value: Assets) -> Output {
  Output {
    address: from_verification_key(to),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

fn control_input(frozen: Bool) -> Input {
  let current: Data = TopeControl { frozen }
  Input {
    output_reference: ref(9),
    output: Output {
      address: from_script(control_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(control_policy, control_token, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn treasury() -> Assets {
  assets.from_lovelace(1_000_000_000)
    |> assets.add(usdm_policy, usdm, 5_000_000_000)
    |> assets.add(meme_policy, "MEME", 1_000)
}

/// A wallet spend that moves `moved` out of the treasury to the vendor.
fn spend(moved: Assets, signers: List<ByteArray>, frozen: Bool) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(treasury())],
    reference_inputs: [control_input(frozen)],
    outputs: [
      wallet_output(assets.merge(treasury(), assets.negate(moved))),
      pay(vendor, moved),
    ],
    extra_signatories: signers,
  }
}

fn check(tx: Transaction) -> Bool {
  check_with_payees(tx, [])
}

fn check_with_payees(tx: Transaction, payees: List<Credential>) -> Bool {
  guard_allows(
    tx,
    Script(wallet_hash),
    wallet_token,
    control_policy,
    control_token,
    [alice, bob],
    1,
    allowances(),
    payees,
  )
}

const merchant_script =
  #"5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"

/// The agent's own UTxO, which pays the fee.
fn agent_input(lovelace: Int) -> Input {
  Input {
    output_reference: ref(5),
    output: Output {
      address: from_verification_key(agent),
      value: assets.from_lovelace(lovelace),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// A wallet spend of `moved` lovelace to the vendor, with the agent paying a
/// fee from its own UTxO and taking `change` back.
fn spend_with_change(moved: Int, change: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(treasury()), agent_input(20_000_000)],
    reference_inputs: [control_input(False)],
    outputs: [
      wallet_output(
        assets.merge(treasury(), assets.negate(assets.from_lovelace(moved))),
      ),
      pay(vendor, assets.from_lovelace(moved)),
      pay(agent, assets.from_lovelace(change)),
    ],
    extra_signatories: [agent],
  }
}

// ------------------------------------------------- the agent acting alone

test agent_pays_within_ada_allowance() {
  check(spend(assets.from_lovelace(10_000_000), [agent], False))
}

test agent_pays_within_stablecoin_allowance() {
  check(spend(assets.from_asset(usdm_policy, usdm, 50_000_000), [agent], False))
}

test agent_pays_both_within_allowances() {
  check(
    spend(
      assets.from_lovelace(3_000_000)
        |> assets.add(usdm_policy, usdm, 20_000_000),
      [agent],
      False,
    ),
  )
}

test agent_alone_cannot_exceed_ada_allowance() fail {
  check(spend(assets.from_lovelace(10_000_001), [agent], False))
}

test agent_alone_cannot_exceed_stablecoin_allowance() fail {
  check(spend(assets.from_asset(usdm_policy, usdm, 50_000_001), [agent], False))
}

test agent_alone_cannot_move_unlisted_asset() fail {
  check(spend(assets.from_asset(meme_policy, "MEME", 1), [agent], False))
}

test one_asset_over_limit_taints_whole_spend() fail {
  check(
    spend(
      assets.from_lovelace(1_000_000)
        |> assets.add(usdm_policy, usdm, 60_000_000),
      [agent],
      False,
    ),
  )
}

// ---------------------------------------------------- human co-signature

test approver_unlocks_large_payment() {
  check(spend(assets.from_lovelace(500_000_000), [agent, alice], False))
}

test approver_unlocks_unlisted_asset() {
  check(
    spend(assets.from_asset(meme_policy, "MEME", 1_000), [agent, bob], False),
  )
}

test non_approver_signature_does_not_count() fail {
  check(spend(assets.from_lovelace(500_000_000), [agent, mallory], False))
}

test quorum_counts_distinct_approvers() {
  guard_allows(
    spend(assets.from_lovelace(500_000_000), [agent, alice, bob], False),
    Script(wallet_hash),
    wallet_token,
    control_policy,
    control_token,
    [alice, bob],
    2,
    allowances(),
    [],
  )
}

test repeated_signature_is_one_approver() fail {
  guard_allows(
    spend(assets.from_lovelace(500_000_000), [agent, alice, alice], False),
    Script(wallet_hash),
    wallet_token,
    control_policy,
    control_token,
    [alice, bob],
    2,
    allowances(),
    [],
  )
}

// ---------------------------------------------------------- kill switch

test frozen_blocks_even_tiny_agent_payment() fail {
  check(spend(assets.from_lovelace(1_000_000), [agent], True))
}

test frozen_still_lets_approvers_move_funds() {
  check(spend(assets.from_lovelace(1_000_000), [agent, alice], True))
}

test missing_control_input_fails() fail {
  check(
    Transaction {
      ..spend(assets.from_lovelace(1_000_000), [agent], False),
      reference_inputs: [],
    },
  )
}

test forged_control_without_nft_fails() fail {
  let fake = Input {
    ..control_input(False),
    output: Output {
      ..control_input(False).output,
      value: assets.from_lovelace(2_000_000),
    },
  }
  check(
    Transaction {
      ..spend(assets.from_lovelace(1_000_000), [agent], True),
      reference_inputs: [fake],
    },
  )
}

// ------------------------------------------------ evasion by the agent

test stray_output_at_wallet_address_counts_as_outflow() fail {
  // 900 ADA parked in an NFT-less output at the wallet address is no longer
  // wallet funds, so it is outflow, not "kept".
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(treasury())],
    reference_inputs: [control_input(False)],
    outputs: [
      wallet_output(
        assets.merge(
          treasury(),
          assets.negate(assets.from_lovelace(900_000_000)),
        ),
      ),
      Output {
        address: from_script(wallet_hash),
        value: assets.from_lovelace(900_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    extra_signatories: [agent],
  }
  check(tx)
}

test splitting_across_outputs_is_still_one_outflow() fail {
  // Ten payments of 5 ADA in one transaction are 50 ADA of outflow.
  let five = assets.from_lovelace(5_000_000)
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(treasury())],
    reference_inputs: [control_input(False)],
    outputs: [
      wallet_output(
        assets.merge(
          treasury(),
          assets.negate(assets.from_lovelace(50_000_000)),
        ),
      ),
      pay(vendor, five),
      pay(vendor, five),
      pay(vendor, five),
      pay(vendor, five),
      pay(vendor, five),
      pay(mallory, five),
      pay(mallory, five),
      pay(mallory, five),
      pay(mallory, five),
      pay(mallory, five),
    ],
    extra_signatories: [agent],
  }
  check(tx)
}

test deposit_like_inflow_needs_no_approval() {
  // Value entering the wallet is never outflow.
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(treasury())],
    reference_inputs: [control_input(False)],
    outputs: [
      wallet_output(
        assets.merge(treasury(), assets.from_asset(meme_policy, "MEME", 5)),
      ),
    ],
    extra_signatories: [agent],
  }
  check(tx)
}

// --------------------------------------------------------- pure helpers

test net_outflow_is_input_minus_output() {
  let tx = spend(assets.from_lovelace(7), [agent], False)
  assets.lovelace_of(net_outflow(tx, Script(wallet_hash), wallet_token)) == 7
}

test approved_ignores_unknown_signers() {
  !approved([mallory, agent], [alice, bob], 1)
}

// An approver listed twice is still one approver: with approvers
// [alice, alice, bob] and quorum 2, alice alone is not enough.
test approver_listed_twice_counts_once() {
  !approved([alice], [alice, alice, bob], 2)
}

test approver_listed_twice_still_needs_a_second_key() fail {
  guard_allows(
    spend(assets.from_lovelace(500_000_000), [agent, alice], False),
    Script(wallet_hash),
    wallet_token,
    control_policy,
    control_token,
    [alice, alice, bob],
    2,
    allowances(),
    [],
  )
}

test params_reject_unreachable_quorum() {
  !params_valid([alice, alice], 2, allowances())
}

test params_reject_zero_quorum() {
  !params_valid([alice], 0, allowances())
}

test params_reject_negative_allowance() {
  !params_valid([alice], 1, [Allowance { policy: "", name: "", max: -1 }])
}

test params_reject_duplicate_asset_class() {
  !params_valid(
    [alice],
    1,
    [
      Allowance { policy: "", name: "", max: 1 },
      Allowance { policy: "", name: "", max: 2 },
    ],
  )
}

test params_accept_sane_config() {
  params_valid([alice, bob], 2, allowances())
}

// ---------------------------------------------------------------- payees

test agent_pays_listed_payee_alone() {
  check_with_payees(
    spend(assets.from_lovelace(10_000_000), [agent], False),
    [VerificationKey(vendor)],
  )
}

test agent_alone_cannot_pay_unlisted_payee() fail {
  check_with_payees(
    spend(assets.from_lovelace(1_000_000), [agent], False),
    [VerificationKey(alice)],
  )
}

test approver_unlocks_unlisted_payee() {
  check_with_payees(
    spend(assets.from_lovelace(1_000_000), [agent, alice], False),
    [VerificationKey(bob)],
  )
}

test script_payee_is_matched_by_credential() {
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(treasury())],
    reference_inputs: [control_input(False)],
    outputs: [
      wallet_output(
        assets.merge(treasury(), assets.negate(assets.from_lovelace(5_000_000))),
      ),
      Output {
        address: from_script(merchant_script),
        value: assets.from_lovelace(5_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    extra_signatories: [agent],
  }
  check_with_payees(tx, [Script(merchant_script)])
}

test agent_fee_change_is_allowed() {
  check_with_payees(
    spend_with_change(5_000_000, 19_500_000),
    [VerificationKey(vendor)],
  )
}

test agent_cannot_route_wallet_funds_to_itself() fail {
  // 5 ADA to the vendor, and 1 ADA of wallet funds into the agent's change:
  // within the 10 ADA allowance, but the agent gets back more than it spent.
  check_with_payees(
    spend_with_change(6_000_000, 21_000_000),
    [VerificationKey(vendor)],
  )
}

test listed_payee_does_not_lift_the_kill_switch() fail {
  check_with_payees(
    spend(assets.from_lovelace(1_000_000), [agent], True),
    [VerificationKey(vendor)],
  )
}

test listed_payee_does_not_lift_the_allowance() fail {
  check_with_payees(
    spend(assets.from_lovelace(10_000_001), [agent], False),
    [VerificationKey(vendor)],
  )
}

// ------------------------------------------------------------- properties

test prop_unlisted_payee_always_needs_approval(
  n via fuzz.int_between(1, 10_000_000),
) fail {
  check_with_payees(
    spend(assets.from_lovelace(n), [agent], False),
    [VerificationKey(alice)],
  )
}

test prop_ada_outflow_within_allowance_passes(
  n via fuzz.int_between(0, 10_000_000),
) {
  within_allowances(assets.from_lovelace(n), allowances())
}

test prop_ada_outflow_over_allowance_needs_approval(
  n via fuzz.int_between(10_000_001, 1_000_000_000),
) {
  !within_allowances(assets.from_lovelace(n), allowances())
}

test prop_unlisted_asset_always_needs_approval(
  n via fuzz.int_between(1, 1_000_000_000),
) {
  !within_allowances(assets.from_asset(meme_policy, "MEME", n), allowances())
}

test prop_approver_always_unlocks(n via fuzz.int_between(0, 1_000_000_000)) {
  check(spend(assets.from_lovelace(n), [agent, alice], False))
}
