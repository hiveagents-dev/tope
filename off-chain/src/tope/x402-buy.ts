import type { MeshWallet } from "@meshsdk/core";
import { ExactCardanoScheme as CardanoClient } from "@x402/cardano/exact/client";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { Network } from "@x402/core/types";
import { wrapFetchWithPayment } from "@x402/fetch";

import type { TopeAccount } from "./account.js";
import { topeX402Signer, type X402Attempt, X402PaymentRefused } from "./x402.js";

// The agent's "buy" tool: fetch a URL, and when the seller answers 402 Payment
// Required, pay it from the Tope account with the official x402 client, then
// fetch again. What the agent may not pay alone is refused before anything is
// signed, with the guard's own reason.

export type BuyOutcome =
  | { status: "paid"; httpStatus: number; body: unknown; txHash?: string; attempt?: X402Attempt }
  | { status: "free"; httpStatus: number; body: unknown }
  | { status: "refused"; reason: string; attempt?: X402Attempt }
  | { status: "failed"; httpStatus: number; detail: string; attempt?: X402Attempt };

export async function buyWithX402(input: {
  account: TopeAccount;
  agent: MeshWallet;
  url: string;
  network?: Network;
  fetchImpl?: typeof fetch;
}): Promise<BuyOutcome> {
  let attempt: X402Attempt | undefined;
  const signer = topeX402Signer({ account: input.account, agent: input.agent, onAttempt: (a) => (attempt = a) });
  // x402Client ships its own spend controls (USD-pegged assets, a $1 cap), in
  // the agent's process. Tope's limits are in the ledger instead, so the
  // client's are off: whatever the agent may not pay, the chain refuses.
  const client = new x402Client().register("cardano:*" as Network, new CardanoClient(signer)).setSpendControls(false);
  const paidFetch = wrapFetchWithPayment(input.fetchImpl ?? fetch, client);

  let res: Response;
  try {
    res = await paidFetch(input.url);
  } catch (error) {
    const refusal = findRefusal(error);
    if (refusal) return { status: "refused", reason: refusal.reason, attempt };
    throw error;
  }
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: keep the text.
  }
  if (!res.ok) return { status: "failed", httpStatus: res.status, detail: describeFailure(res, text), attempt };
  if (!attempt) return { status: "free", httpStatus: res.status, body };

  let txHash: string | undefined;
  try {
    txHash = new x402HTTPClient(client).getPaymentSettleResponse((name) => res.headers.get(name)).transaction;
  } catch {
    txHash = attempt.txHash;
  }
  // The seller's facilitator broadcast the payment, not this process: wait for
  // it and drop cached UTxOs before the agent builds anything else.
  if (txHash) await input.account.awaitTx(txHash);
  return { status: "paid", httpStatus: res.status, body, txHash, attempt };
}

function findRefusal(error: unknown): X402PaymentRefused | undefined {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    if (e instanceof X402PaymentRefused) return e;
    if (e instanceof Error && e.name === "X402PaymentRefused") return e as X402PaymentRefused;
  }
  return undefined;
}

function describeFailure(res: Response, text: string): string {
  const refusal = res.headers.get("x-tope-facilitator-refusal");
  if (refusal) return refusal;
  const header = res.headers.get("payment-required") ?? res.headers.get("PAYMENT-REQUIRED");
  if (header) {
    try {
      const decoded = JSON.parse(atob(header)) as { error?: string };
      if (decoded.error) return decoded.error;
    } catch {
      // Not the encoding we expected.
    }
  }
  return text.slice(0, 300) || `HTTP ${res.status}`;
}
