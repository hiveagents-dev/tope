# 0013. One tool registry with runtime validation; approvals delivered by a notifier

Status: Accepted (13 December 2026). Resolves the duplication noted in [0010](0010-one-library-many-entry-points.md); amends [0006](0006-approval-links.md).

## Context

The tools were defined twice, in `harness.ts` for the dashboard and in
`mcp.ts` for MCP clients, and had drifted: MCP paid native tokens and
returned the approval link to the model; the harness paid ADA only and
redacted it. The harness did not validate inputs at run time (the JSON
schema was shown to the model, not enforced). And `tope_check_payment`
ignored the daily budget, so it could say "may pay alone" for a payment
`tope_pay` then refused.

## Decision

- `tools.ts` defines each of the five tools once: name, title, description,
  a zod input schema, MCP annotations, and `run(ctx, input)`. The registry is
  rendered as Messages API tool specs (`z.toJSONSchema`) and as the MCP tool
  list; `mcp.ts` and `harness.ts` hold no tool logic of their own.
- `run` validates every input before any chain call: addresses on the
  wallet's network with a valid header and checksum, amounts, tokens, memo,
  reference. A bad call returns `invalid_input` with the problem in words,
  sent to the model as an error.
- `assessPayment` is shared by check and pay: `pay_alone`, `needs_approval`,
  or `blocked` (over today's budget, which no approval lifts, or not enough
  funds). A blocked payment signs nothing.
- An `ApprovalNotifier` delivers approval requests: a webhook
  (`TOPE_APPROVAL_WEBHOOK`, JSON with a Slack-compatible `text`) or the
  console (`TOPE_APPROVAL_CONSOLE=1`). The model reads only that the request
  was delivered; any field holding an approval link is dropped from what it
  reads. Over MCP with no notifier (or a failed one), the link is returned
  marked for the human, because the client is then the only channel.

## Consequences

- The same tools, schemas and wording on every surface; MCP returns the same
  `invalid_input` results instead of the SDK's raw validation errors.
- Check and pay cannot disagree.
- Teams that want the model never to hold a link configure a webhook.
- The funds check does not account for the payee output's minimum ADA; a
  payment of a few lovelace fails at build, as an error.
