import type { Asset, MeshWallet } from "@meshsdk/core";

import type { TopeAccount } from "./account.js";
import { describeUnit, LOVELACE, needsApproval, payeeOf } from "./guard.js";
import { paymentMessageLines } from "./memo.js";
import { approvalLink, type PendingPayment } from "./pending.js";

// What an AI agent does with a Tope account, shared by the CLI and the MCP
// server. The agent never holds the account's funds: it signs payments the
// chain checks against the policy, and asks humans for the rest.

export type PaymentOutcome =
  | { status: "paid"; txHash: string; /** false when submitted but not yet seen in a block */ confirmed?: false }
  | {
      status: "needs_approval";
      reason: string;
      approvalLink: string;
      expiresAt: number;
      txHash: string;
    }
  // The wallet already paid this reference in an earlier run: nothing was
  // signed this time. `txHash` is the earlier payment.
  | { status: "already_paid"; reference: string; txHash: string };

/** Lovelace and units → Mesh assets, e.g. `{ lovelace: 5_000_000n }`. */
export function toAssetList(amounts: Record<string, bigint>): Asset[] {
  return Object.entries(amounts)
    .filter(([, q]) => q > 0n)
    .map(([unit, q]) => ({ unit, quantity: q.toString() }));
}

/**
 * Pay `assets` to `to`. Within the policy the agent signs and submits on its
 * own; past it, the agent signs its part and returns a link a human opens to
 * co-sign. A payment the chain would refuse anyway (over the daily budget,
 * not enough funds) throws before anything is signed.
 *
 * With a `reference`, a payment this wallet already made for it (in its last
 * `PAID_REFERENCE_SCAN` transactions) returns `already_paid` and nothing is
 * signed. The reference and the memo are written into the transaction.
 */
export async function pay(input: {
  account: TopeAccount;
  agent: MeshWallet;
  to: string;
  assets: Asset[];
  memo?: string;
  /**
   * The payer's own id for what is being paid (an invoice number, an order
   * id). It is written into the transaction, and a reference this wallet has
   * already paid is not paid again.
   */
  reference?: string;
  dashboardUrl: string;
  /** How long approvers have, for a payment that needs them. */
  approvalTtlMs?: number;
}): Promise<PaymentOutcome> {
  const { account } = input;
  // A bad reference or an oversized memo fails here, before any chain read.
  paymentMessageLines({ reference: input.reference, memo: input.memo });
  if (input.reference !== undefined) {
    // The agent's memory across runs is the chain: a reference this wallet
    // already paid is not paid again, and nothing is signed. If the history
    // cannot be read this throws, and nothing is paid.
    const earlier = await account.findPaidReference(input.reference);
    if (earlier) return { status: "already_paid", reference: input.reference, txHash: earlier.txHash };
  }
  const preview = needsApproval(
    Object.fromEntries(input.assets.map((a) => [a.unit, BigInt(a.quantity)])),
    account.policy.allowances,
    await account.isFrozen(),
    { to: payeeOf(input.to), payees: account.policy.payees },
  );
  const result = await account.buildPayment({
    payer: input.agent,
    to: input.to,
    assets: input.assets,
    ttlMs: preview.required ? input.approvalTtlMs : undefined,
    // Both go into the transaction, under the agent's signature: an approver
    // reads the memo from there, not from the link.
    reference: input.reference,
    memo: input.memo,
  });
  await result.built.sign({ signers: input.agent });

  if (!result.needsApproval) {
    await result.built.submit();
    // Wait for the block before reporting "paid": the next payment (or a
    // pending approval built right after) must spend the wallet UTxO this one
    // created, not the one it spent, or the ledger refuses it. If the block is
    // slow, the payment still stands; say it is not confirmed yet rather than
    // fail, so nobody retries a payment that is about to land.
    const confirmed = await account.awaitTx(result.built.txHash).then(
      () => true,
      () => false,
    );
    return { status: "paid", txHash: result.built.txHash, ...(confirmed ? {} : { confirmed: false }) };
  }

  const pending: PendingPayment = {
    version: 1,
    wallet: account.derived.walletAddress,
    to: input.to,
    assets: input.assets,
    reason: result.reason ?? "approval required",
    memo: input.memo ?? "",
    ...(input.reference !== undefined && { reference: input.reference }),
    createdAt: Date.now(),
    expiresAt: result.expiresAt,
    tx: result.built.toJSON(),
  };
  return {
    status: "needs_approval",
    reason: pending.reason,
    approvalLink: await approvalLink(input.dashboardUrl, pending),
    expiresAt: result.expiresAt,
    txHash: result.built.txHash,
  };
}

/** A short human summary of an amount list: "12.5 ADA, 30 USDM (c48c…)". */
export function describeAssets(assets: Asset[]): string {
  return assets
    .map(({ unit, quantity }) =>
      unit === LOVELACE
        ? `${(Number(quantity) / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`
        : `${quantity} ${describeUnit(unit)}`,
    )
    .join(", ");
}
