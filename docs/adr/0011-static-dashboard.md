# 0011. A static dashboard with no backend; keys stay in the browser

Status: Accepted

## Context

The people's side (overview, approvals, account creation, the agent demo)
needs to read the chain and sign, and judges, approvers and builders should
reach it without accounts or setup.

## Decision

A static Vite + React site on GitHub Pages. It reads the chain through a
provider the visitor chooses (a Demeter or Blockfrost key, kept in that
browser), signs with CIP-30 wallets or, on test networks, wallets kept in the
browser. Without a provider it shows the reference account as recorded and
plays back Claude's preprod run; approval links open without one, so an
approver can read a request before connecting anything.

## Consequences

- Nothing to operate, nothing server-side to breach.
- Live views need the visitor's own provider key.
- No notifications: an approval reaches a person only by the link itself.
