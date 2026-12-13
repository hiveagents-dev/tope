# 0006. Approvals travel as self-contained links; the model never sees them

Status: Accepted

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
- The memo is not part of the signed transaction, so a relay can alter it;
  amount and payee are verified, the explanation is not (ARCHITECTURE G2).
- Over MCP the link is returned to the client, which today means through the
  model; a notifier interface should deliver it directly (ARCHITECTURE G3).
