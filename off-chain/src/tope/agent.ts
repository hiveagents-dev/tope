import type { Asset, MeshWallet } from "@meshsdk/core";

import type { TopeAccount } from "./account.js";
import { describeUnit, LOVELACE, needsApproval, payeeOf } from "./guard.js";
import { approvalLink, type PendingPayment } from "./pending.js";

// What an AI agent does with a Tope account, shared by the CLI and the MCP
// server. The agent never holds the account's funds: it signs payments the
// chain checks against the policy, and asks humans for the rest.

export type PaymentOutcome =
  | { status: "paid"; txHash: string }
  | {
      status: "needs_approval";
      reason: string;
      approvalLink: string;
      expiresAt: number;
      txHash: string;
    };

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
 */
export async function pay(input: {
  account: TopeAccount;
  agent: MeshWallet;
  to: string;
  assets: Asset[];
  memo?: string;
  dashboardUrl: string;
  /** How long approvers have, for a payment that needs them. */
  approvalTtlMs?: number;
}): Promise<PaymentOutcome> {
  const { account } = input;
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
  });
  await result.built.sign({ signers: input.agent });

  if (!result.needsApproval) {
    await result.built.submit();
    return { status: "paid", txHash: result.built.txHash };
  }

  const pending: PendingPayment = {
    version: 1,
    wallet: account.derived.walletAddress,
    to: input.to,
    assets: input.assets,
    reason: result.reason ?? "approval required",
    memo: input.memo ?? "",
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
