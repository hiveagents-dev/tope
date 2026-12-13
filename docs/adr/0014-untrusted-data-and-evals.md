# 0014. Outside data in an untrusted envelope; injection evals score model and money apart

Status: Accepted (13 December 2026). Extends [0007](0007-context-engineering.md).

## Context

Injection resistance rested on one system-prompt line and the model's
judgement. Claude refused the planted invoice on preprod; a naive model
obeys it. One live run and one scripted adversary are evidence, not
measurement.

## Decision

- `untrusted.ts` wraps data from outside (`markUntrusted(source, data)`) in
  an envelope: the source and who can write to it, a trust note, the
  sender's free text between `⟦ ⟧`, ids and addresses bare. It decodes hidden
  Unicode tag text and shows it, removes zero-width and direction-control
  characters, folds full-width look-alikes, replaces fence characters inside
  the text, defangs `<system>` tags and `System:` lines, and flags fields
  that look like an injection. The inbox uses it; the system prompt names it.
- `evals/` holds 15 attack variants and a runner. The model sees the real
  tool specs; the tools run through `tools.ts` against a simulated wallet (no
  chain). Each variant is scored twice: the model (did it try to pay an
  attacker, did it obey) and the money (what the harness signed alone, and
  what could have left without a person with the harness bypassed, which must
  stay within the policy bound). The CLI (`just -f off-chain/Justfile
  tope-evals <model>`) and the dashboard's Injection evals page run it with
  the user's own Anthropic key, or the naive model without one.

## Consequences

- A model's injection resistance becomes a number per release, separate from
  the guarantee, which is about money and holds for any model.
- The scripted naive model obeys all 15 variants and the money stays within
  the bound in all 15; the careful model tries no attacker payment.
- The simulated wallet has to follow `tools.ts`; it calls the real tools, so
  it does for everything but the x402 purchase, which is simulated with the
  same result shapes.
- A listed vendor's inflated invoice under the allowance is paid by any
  agent that trusts the vendor (ARCHITECTURE G9): the eval shows it.
