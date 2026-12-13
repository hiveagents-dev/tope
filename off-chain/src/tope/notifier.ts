// How an approval request reaches a person without passing through the model.
//
// When a payment needs approval, the harness has a half-signed transaction
// packed into a link (pending.ts). If the model relays that link, the model
// sits between whoever wrote the invoice and the approver: it can drop the
// link, shorten it, or wrap it in text an attacker wrote. A notifier hands the
// link to people directly, and the model only learns that it was delivered.
//
// This module has no Node-only dependencies: the dashboard bundles it too.

/** What an approver needs to decide, with the link that lets them sign. */
export type ApprovalRequest = {
  /** The dashboard link carrying the half-signed transaction. */
  link: string;
  /** Why the policy wants a person, in words: "over the agent's allowance for ADA". */
  reason: string;
  /** What the agent says the payment is for. The agent's words, not verified. */
  memo: string;
  /** The payer's own id for what is paid (an invoice id), if the agent gave one. */
  reference?: string;
  /** The amount in words: "25 ADA, 30 USDM (c48c…)". */
  payment: string;
  /** The same amount, exactly: Mesh units and integer quantities. */
  assets: { unit: string; quantity: string }[];
  /** The payee's address. */
  to: string;
  /** The Tope wallet the payment leaves from. */
  wallet: string;
  /** Last moment an approval can land (ISO 8601). */
  expiresAt: string;
  /** Hash of the transaction the approver would sign. */
  txHash: string;
};

export type NotifyResult = {
  delivered: boolean;
  /** The channel, in words, safe to show the model: "webhook hooks.slack.com". */
  via: string;
  /** Why it was not delivered, when it was not. */
  error?: string;
};

export type ApprovalNotifier = {
  notify(request: ApprovalRequest): Promise<NotifyResult>;
};

/**
 * The request as one block of plain text, for a chat message or a log line.
 * The memo is labelled as the agent's words: it may carry text an attacker
 * planted in an invoice, and the approver should weigh it as such.
 */
export function approvalText(r: ApprovalRequest): string {
  return [
    "Tope: an agent payment is waiting for your approval.",
    `Pay ${r.payment} to ${r.to}`,
    `Why it needs you: ${r.reason}`,
    `What the agent says it is for: ${r.memo || "(no memo)"}`,
    ...(r.reference ? [`Reference: ${r.reference}`] : []),
    `Approve before ${r.expiresAt}, or it expires unpaid. The page reads the transaction itself and shows`,
    "everything it takes out of the wallet; sign only if that matches:",
    r.link,
  ].join("\n");
}

// Slack reads <…> as links and mentions (<!channel>), and & starts an escape.
// Text that came from the agent or an invoice must not be able to ping a
// channel or disguise a link, so those three characters are escaped.
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * POST each request as JSON to a URL. The body has a `text` field, so a Slack
 * incoming webhook (and the many tools that copy its format) shows it as a
 * message as is, plus every field of the request for a program to read.
 */
export function webhookNotifier(
  url: string,
  options: { fetchImpl?: typeof fetch; headers?: Record<string, string>; timeoutMs?: number } = {},
): ApprovalNotifier {
  // The URL itself is often a secret (Slack's are), so only its host is ever
  // shown, to the model or in a log.
  let host = "webhook";
  try {
    host = `webhook ${new URL(url).host}`;
  } catch {
    // An unparseable URL fails at the first notify, with the reason.
  }
  return {
    async notify(request) {
      const body = {
        text: slackEscape(approvalText({ ...request, link: "" }).trimEnd()) + "\n" + request.link,
        kind: "tope.approval_request",
        ...request,
      };
      try {
        const res = await (options.fetchImpl ?? fetch)(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...options.headers },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
        });
        if (res.ok) return { delivered: true, via: host };
        return { delivered: false, via: host, error: `the webhook answered HTTP ${res.status}` };
      } catch (e) {
        const why = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
        return { delivered: false, via: host, error: `the webhook could not be reached: ${why}` };
      }
    },
  };
}

/**
 * Write each request to stderr (console.error). For the MCP server, whose
 * stdout is the protocol: stderr ends up in the client's server log, where
 * the operator running the agent can open the link.
 */
export function consoleNotifier(log: (line: string) => void = (line) => console.error(line)): ApprovalNotifier {
  return {
    async notify(request) {
      try {
        log(approvalText(request));
        return { delivered: true, via: "the server log" };
      } catch (e) {
        return { delivered: false, via: "the server log", error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}

/** Send to every notifier; delivered if at least one of them delivered. */
export function combineNotifiers(...notifiers: ApprovalNotifier[]): ApprovalNotifier {
  return {
    async notify(request) {
      const results = await Promise.all(
        notifiers.map((n) =>
          n.notify(request).catch((e: unknown): NotifyResult => ({
            delivered: false,
            via: "a notifier",
            error: e instanceof Error ? e.message : String(e),
          })),
        ),
      );
      const ok = results.filter((r) => r.delivered);
      if (ok.length > 0) return { delivered: true, via: ok.map((r) => r.via).join(" and ") };
      return {
        delivered: false,
        via: results.map((r) => r.via).join(" and ") || "no notifier",
        error: results.map((r) => r.error).filter(Boolean).join("; ") || "no notifier configured",
      };
    },
  };
}
