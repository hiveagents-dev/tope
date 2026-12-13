import { core } from "@meshsdk/core";
import type { Asset } from "@meshsdk/common";

import { signedMessageOf, type SignedMessage } from "./memo.js";
import type { PendingPayment } from "./pending.js";

// What an approver is about to sign, read from the transaction's own bytes.
//
// An approver's signature lifts the agent's per-payment allowance and its
// payee list, so the approver must see everything the transaction takes out of
// the wallet, not only the part the request describes. A request comes from
// the agent's side, which is the side that may be compromised: nothing in it
// is believed except the signed transaction bytes. In particular the request's
// own list of inputs and outputs is ignored; they are decoded again here.
//
// The check, for a request to pay `assets` to `to`:
//   1. the transaction spends the wallet's current UTxO (else it is out of
//      date and can never land);
//   2. what leaves the wallet, per asset, is at most what the request names,
//      and nothing leaves in an asset it does not name. The wallet's outflow
//      is measured as the guard measures it on chain: the wallet UTxO that
//      goes in minus the wallet output (with the wallet's NFT) that comes out;
//   3. the payee named gains at least what the request names: what it
//      receives minus anything it put in itself;
//   4. no one else gains anything: every other address gets back, per asset,
//      at most what its own inputs held (the agent's fee change passes; a
//      second payee, or wallet money sent to the agent, does not). This is the
//      guard's own rule for a signer's change, applied to every address;
//   5. the memo and reference shown are the ones inside the transaction,
//      covered by its body, and equal the request's copies.
// Every input is read from the chain, never from the request.

export type TxOutput = { address: string; value: Record<string, bigint> };

export type TxView = {
  inputs: { txHash: string; outputIndex: number }[];
  outputs: TxOutput[];
};

/**
 * What each input of the transaction holds, as the chain reports it, in the
 * order of `TxView.inputs`; null for an input the chain does not know. (An
 * indexer may still report an input after it is spent; that the wallet's own
 * UTxO is current is checked separately.)
 */
export type SpentView = (TxOutput | null)[];

/** A wallet UTxO as the chain reports it. */
export type WalletUtxoView = {
  txHash: string;
  outputIndex: number;
  value: Record<string, bigint>;
};

export type ApprovalCheck =
  | {
      ok: true;
      /** What leaves the wallet if this is approved, per asset unit. */
      leaves: Asset[];
      /** Every address that receives something, other than the wallet itself. */
      recipients: { address: string; value: Asset[]; role: "payee" | "other" }[];
      message: SignedMessage;
    }
  | {
      ok: false;
      /** Out of date: nothing wrong with it, but it can no longer land. */
      stale: boolean;
      problem: string;
    };

/** Inputs and outputs of a transaction, decoded from its CBOR. */
export function viewOfTx(txCbor: string): TxView {
  const tx = core.Serialization.Transaction.fromCbor(core.Serialization.TxCBOR(txCbor)).toCore();
  return {
    inputs: tx.body.inputs.map((i) => ({ txHash: String(i.txId), outputIndex: i.index })),
    outputs: tx.body.outputs.map((o) => {
      const value: Record<string, bigint> = { lovelace: o.value.coins };
      for (const [unit, quantity] of o.value.assets ?? []) value[String(unit)] = quantity;
      return { address: String(o.address), value };
    }),
  };
}

const assetsOf = (value: Record<string, bigint>): Asset[] =>
  Object.entries(value)
    .filter(([, q]) => q > 0n)
    .map(([unit, q]) => ({ unit, quantity: q.toString() }));

/**
 * The check itself, on plain data, so it can be tested without a chain.
 * `walletUnit` is the wallet NFT's unit; only an output that holds it is the
 * wallet's.
 */
export function checkApproval(input: {
  pending: Pick<PendingPayment, "to" | "assets" | "memo" | "reference">;
  tx: TxView;
  /** The transaction's inputs, resolved on chain. */
  spent: SpentView;
  message: SignedMessage;
  walletAddress: string;
  walletUnit: string;
  walletUtxo: WalletUtxoView;
}): ApprovalCheck {
  const { pending, tx, spent, message, walletAddress, walletUnit, walletUtxo } = input;
  const refuse = (problem: string): ApprovalCheck => ({ ok: false, stale: false, problem });

  const spendsWallet = tx.inputs.some(
    (i) => i.txHash === walletUtxo.txHash && i.outputIndex === walletUtxo.outputIndex,
  );
  if (!spendsWallet || spent.length !== tx.inputs.length || spent.some((u) => u === null)) {
    return {
      ok: false,
      stale: true,
      problem:
        "This request is out of date: the wallet has changed since the agent built it (another payment or a deposit), so it can no longer go through. Nothing was paid. Ask the agent to send a new request.",
    };
  }

  const asked: Record<string, bigint> = {};
  for (const a of pending.assets) {
    let quantity: bigint;
    try {
      quantity = BigInt(a.quantity);
    } catch {
      return refuse("The request names an amount that is not a number. Do not approve it.");
    }
    if (quantity <= 0n) return refuse("The request names an amount of zero or less. Do not approve it.");
    asked[a.unit] = (asked[a.unit] ?? 0n) + quantity;
  }
  if (Object.keys(asked).length === 0) return refuse("The request names no amount. Do not approve it.");

  // The wallet's side, as the guard measures it: only NFT-bearing outputs at
  // the wallet's address are still the wallet's.
  const back: Record<string, bigint> = {};
  for (const o of tx.outputs) {
    if (o.address !== walletAddress || (o.value[walletUnit] ?? 0n) < 1n) continue;
    for (const [unit, q] of Object.entries(o.value)) back[unit] = (back[unit] ?? 0n) + q;
  }
  const leaves: Record<string, bigint> = {};
  for (const unit of new Set([...Object.keys(walletUtxo.value), ...Object.keys(back)])) {
    const out = (walletUtxo.value[unit] ?? 0n) - (back[unit] ?? 0n);
    if (out > 0n) leaves[unit] = out;
  }
  if ((leaves[walletUnit] ?? 0n) > 0n) {
    return refuse("This transaction takes the wallet's own identity token out of the wallet. Do not approve it.");
  }
  for (const [unit, q] of Object.entries(leaves)) {
    const limit = asked[unit] ?? 0n;
    if (q > limit) {
      const what =
        unit === "lovelace"
          ? `${Number(q) / 1e6} ADA out of the wallet, but the request is for ${Number(limit) / 1e6} ADA`
          : `${q} of token ${unit.slice(0, 12)}… out of the wallet, but the request is for ${limit}`;
      return refuse(`This transaction takes ${what}. It pays more than it says. Do not approve it.`);
    }
  }

  // Who gains what: per address, what it receives minus what its own inputs
  // held. The wallet's side was measured above.
  const gain = new Map<string, Record<string, bigint>>();
  const add = (address: string, value: Record<string, bigint>, sign: 1n | -1n) => {
    if (address === walletAddress) return;
    const sum = gain.get(address) ?? {};
    for (const [unit, q] of Object.entries(value)) sum[unit] = (sum[unit] ?? 0n) + sign * q;
    gain.set(address, sum);
  };
  for (const o of tx.outputs) add(o.address, o.value, 1n);
  for (const u of spent) add(u!.address, u!.value, -1n);

  // The payee named must gain what the request says, not merely receive its
  // own money back.
  const payeeGain = gain.get(pending.to) ?? {};
  for (const [unit, q] of Object.entries(asked)) {
    if ((payeeGain[unit] ?? 0n) < q) {
      return refuse("This transaction does not pay the named payee what the request says. Do not approve it.");
    }
  }
  // And nobody else may gain anything: change returns at most what was put in.
  for (const [address, value] of gain) {
    if (address === pending.to) continue;
    if (Object.values(value).some((q) => q > 0n)) {
      return refuse(
        `This transaction also pays ${address.slice(0, 16)}…${address.slice(-6)}, which the request does not mention. Do not approve it.`,
      );
    }
  }

  if (message.kind === "tampered") {
    return refuse(
      "The note inside this transaction is not the one the agent signed: it was changed on the way to you. Do not approve it; ask the agent for a new request.",
    );
  }
  if (
    message.kind === "signed" &&
    (message.message.memo !== pending.memo || (message.message.reference ?? "") !== (pending.reference ?? ""))
  ) {
    return refuse(
      "The request describes this payment differently from what the agent signed into the transaction: someone edited it. Do not approve it; ask the agent for a new request.",
    );
  }

  const byAddress = new Map<string, Record<string, bigint>>();
  for (const o of tx.outputs) {
    if (o.address === walletAddress) continue;
    const sum = byAddress.get(o.address) ?? {};
    for (const [unit, q] of Object.entries(o.value)) sum[unit] = (sum[unit] ?? 0n) + q;
    byAddress.set(o.address, sum);
  }
  return {
    ok: true,
    leaves: assetsOf(leaves),
    recipients: [...byAddress].map(([address, value]) => ({
      address,
      value: assetsOf(value),
      role: address === pending.to ? ("payee" as const) : ("other" as const),
    })),
    message,
  };
}

/**
 * Check a pending payment against the chain: decode the signed bytes, read the
 * wallet's current UTxO, and apply `checkApproval`. `txCbor` is the unsigned
 * transaction a restored request holds (`built.tx`), never a field of the
 * request itself.
 */
export async function verifyPending(
  account: {
    derived: { walletAddress: string; walletUnit: string };
    walletUtxo(): Promise<{ input: { txHash: string; outputIndex: number }; output: { amount: Asset[] } }>;
    /** Each input as the chain holds it now; null when spent or unknown. */
    resolveInputs(refs: { txHash: string; outputIndex: number }[]): Promise<SpentView>;
  },
  pending: PendingPayment,
  txCbor: string,
): Promise<ApprovalCheck> {
  if (pending.wallet !== account.derived.walletAddress) {
    return { ok: false, stale: false, problem: "This payment belongs to a different Tope account." };
  }
  let tx: TxView;
  let message: SignedMessage;
  try {
    tx = viewOfTx(txCbor);
    message = signedMessageOf(txCbor);
  } catch (e) {
    return {
      ok: false,
      stale: false,
      problem: `The transaction could not be read (${e instanceof Error ? e.message : String(e)}). Do not approve it.`,
    };
  }
  const [current, spent] = await Promise.all([account.walletUtxo(), account.resolveInputs(tx.inputs)]);
  const value: Record<string, bigint> = {};
  for (const a of current.output.amount) value[a.unit] = (value[a.unit] ?? 0n) + BigInt(a.quantity);
  return checkApproval({
    pending,
    tx,
    spent,
    message,
    walletAddress: account.derived.walletAddress,
    walletUnit: account.derived.walletUnit,
    walletUtxo: { txHash: current.input.txHash, outputIndex: current.input.outputIndex, value },
  });
}
