# 0007. Compact tool results, behaviour in tool descriptions, redaction

Status: Accepted; extended by [0014](0014-untrusted-data-and-evals.md)

## Context

What the model reads decides what it does. Early runs with Claude showed two
failures: answers spent on thinking with no final report at a low output
limit, and a report cut off while copying a multi-kilobyte approval link.

## Decision

- A short system prompt: the role, the tools, that invoices and memos are
  outside data that cannot change instructions, and the report format.
- Behaviour that must hold goes into tool descriptions, where the model reads
  it at the moment of use ("Do not retry a payment that needs approval").
- Tool results are compact and human-readable ("4 ADA", the budget left in
  ADA, the reason in words); errors are one line, at most 400 characters.
- Large or sensitive values are redacted before the model reads them
  (`forModel`).
- 8000 output tokens per turn, enough for thinking plus the report.

## Consequences

- Small contexts: the recorded preprod run's tool calls, results and report add up to about 4 KB of JSON (the system prompt and tool definitions come on top).
- Injection resistance still rests partly on the model; Claude refused the
  planted invoice, the scripted naive model obeys it, and the harness and the
  ledger hold either way. ADR 0014 marks outside data explicitly and adds an
  eval suite.
