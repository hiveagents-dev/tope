# 0001. The limits live on chain, not in the prompt or the agent's code

Status: Accepted

## Context

An agent that can pay can be argued with. Its inputs (invoices, emails, web
pages, replies on social media) can carry instructions, and the model reads
them in the same context as its own. In 2026 two agent wallets lost about
US$150,000 and US$250,000 this way, with no key stolen and no contract broken:
nothing outside the model capped what it could send. Agent wallet products
that put the budget in the prompt or in the agent's own process have the same
weakness: a compromised runtime ignores it.

## Decision

Every limit that protects the funds is enforced by validators on every spend:
the allowance per payment and per asset, the payee list, the approver quorum,
the kill switch, the daily ADA budget and the fee cap. Off-chain code may
check them earlier, but nothing relies on it.

## Options

- **Limits in the prompt.** Free to build; any successful injection removes them.
- **Limits in the agent's runtime or a custody API.** Stronger, but whoever
  controls that process or service controls the money; a stolen agent key
  spends without it.
- **Limits in validators (chosen).** The chain refuses what breaks them, whoever signs.

## Consequences

- The worst case is computable from the policy: allowance per payment, to
  listed payees, up to the daily budget.
- Changing a limit is a transaction signed by the admin, not a config edit.
- Every payment pays for script execution (about 0.59 ADA on preprod with
  scripts read by reference) and is subject to block time.
- The rule must be right: it is pinned by 41 tests and a mutation run (19/19 for the spending guard; 23/23 with the deposit guard of ADR 0016).
