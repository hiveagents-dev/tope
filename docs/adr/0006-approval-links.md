# 0006. Approvals travel as self-contained links; the model never sees them

Status: Accepted; amended by [0012](0012-ledger-memory.md) (memo signed into the transaction) and [0013](0013-tool-registry.md) (delivery by notifier)

## Context

A payment past the limits needs a person's signature on the same transaction
the agent built. Storing pending payments on a server adds a component to
trust and to run. The agent could relay the request, but then the model sits
between the attacker's text and the approver.

## Decision

The agent signs its half of the transaction, with the approvers as required
signers and a validity bound as the expiry (30 minutes by default, never past
the UTC day). The pending payment (transaction, payee, amounts, reason, memo)
is compressed into the fragment of a dashboard URL, which browsers do not
send to servers. The approver's page decodes it, restores the transaction,
checks that it pays exactly what the link says, and only then lets an
approver sign.

In the dashboard's agent loop the model receives "the harness delivered an
approval link to the human approvers" instead of the link (`forModel`).

## Consequences

- No server, no database, nothing to leak but a half-signed transaction.
- Links are long (kilobytes), fine for a browser, awkward for SMS.
- Since ADR 0015 the page believes only the signed bytes and measures
  everything that leaves the wallet, not just the output to the named payee.
- Since ADR 0012 the memo and the reference are inside the signed
  transaction; the page reads them from there and blocks a link whose copy was
  edited.
- Since ADR 0013 a notifier delivers the link; over MCP with no notifier it is
  returned to the client marked for the human.
- A pending payment spends the wallet's one UTxO as it was when built, so any
  later payment invalidates it; the page says when a request is out of date.
