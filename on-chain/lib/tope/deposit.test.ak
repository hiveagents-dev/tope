use tope/deposit.{deposit_allowed, params_valid}

const admin = #"ad000000000000000000000000000000000000000000000000000000"

const alice = #"a1000000000000000000000000000000000000000000000000000000"

const agent = #"a9000000000000000000000000000000000000000000000000000000"

const stranger = #"5f000000000000000000000000000000000000000000000000000000"

test a_depositor_may_deposit() {
  deposit_allowed([alice], [admin, alice])
}

test a_depositor_among_other_signers_may_deposit() {
  deposit_allowed([stranger, admin], [admin, alice])
}

test a_stranger_may_not_deposit() {
  !deposit_allowed([stranger], [admin, alice])
}

test the_agent_may_not_deposit_unless_listed() {
  !deposit_allowed([agent], [admin, alice])
}

test nobody_signing_may_not_deposit() {
  !deposit_allowed([], [admin, alice])
}

test no_depositors_means_no_deposit() {
  !deposit_allowed([admin], [])
}

test a_guard_needs_at_least_one_depositor() {
  params_valid([admin]) && !params_valid([])
}
