# 0002. Compose ContractsLibrary's smart wallet; add one withdraw-0 spender

Status: Accepted

## Context

ContractsLibrary v0.2.0 ships a smart wallet whose spends run every script
registered in its datum's `spenders` map, as withdraw-0 scripts, plus
Settings, a fee cap and a lovelace spending-period limit. The hackathon asked
for tools from the Cardano ecosystem used well; a wallet written from scratch
would also need its own audit surface.

## Decision

Use the library's smart wallet, both Settings flavours (the floor and the
kill switch), `fee_cap` and `lovelace_spending_period_limit` as shipped, at
the same version on-chain (Aiken) and off-chain (`@contracts-library/meshjs`).
Write one new validator, `tope_guard`, as another withdraw-0 spender. (A
second small one, `tope_deposit`, followed: ADR 0016.)

## Options

- **A custom wallet validator.** Full control, all of it new and unaudited.
- **Native multisig scripts.** No allowance, payee list or budget logic.
- **Compose the library (chosen).**

## Consequences

- The new on-chain surface is one small rule (`lib/tope/guard.ak`).
- Tope inherits the library's pre-release, unaudited status, and its
  constraints: one wallet UTxO and a datum carrying the budget state.
- The Aiken and npm packages must be bumped together.
