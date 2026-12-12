import type { Asset, MeshWallet } from "@meshsdk/core";
import type {
  ClientCardanoSigner,
  ClientCardanoSignInput,
  ClientCardanoSignResult,
} from "@x402/cardano";

import { PAYMENT_TTL_MS, type TopeAccount } from "./account.js";

// x402 on Cardano, paid from a Tope account.
//
// The x402 `exact` scheme hands the payer a price, an asset and a `payTo`
// address; the payer returns a fully signed transaction and the UTxO it used
// as a nonce, and the seller's facilitator broadcasts it. A Tope account is a
// contracts-library smart wallet, so the payment spends the wallet's UTxO under
// the same scripts as any other Tope payment: the guard, the daily budget and
// the fee cap run on it, and the ledger refuses whatever they refuse.
//
// This signer only pays what the agent may pay alone. A payment the guard
// would send to a human (over the allowance, to a payee off the list, with the
// kill switch on) is refused here with the guard's reason: an x402 seller waits
// seconds, not for a human to open a link.

/** The agent may not pay this x402 request alone. Nothing was signed. */
export class X402PaymentRefused extends Error {
  constructor(readonly reason: string) {
    super(`Tope refused the x402 payment: ${reason}`);
    this.name = "X402PaymentRefused";
  }
}

/** x402 names a native asset `policy.assetNameHex`; Mesh joins the two. */
export function x402AssetToUnit(asset: string): string {
  return asset === "lovelace" ? "lovelace" : asset.replace(".", "");
}

/** Canonical padded base64 of a hex string, in Node and in the browser. */
export function hexToBase64(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export type X402Attempt = {
  payTo: string;
  assets: Asset[];
  /** Set when the payment was signed; absent when it was refused. */
  txHash?: string;
  refused?: string;
};

/**
 * A `ClientCardanoSigner` (from `@x402/cardano`) that pays from a Tope
 * account with the agent's key. Register it with `x402Client` like any other
 * Cardano signer: `new ExactCardanoScheme(topeX402Signer({ account, agent }))`.
 */
export function topeX402Signer(input: {
  account: TopeAccount;
  agent: MeshWallet;
  /** Called on every attempt, paid or refused: the harness's audit trail. */
  onAttempt?: (attempt: X402Attempt) => void;
}): ClientCardanoSigner {
  const { account, agent } = input;
  return {
    getAddress: () => account.derived.walletAddress,

    async buildAndSignPaymentTransaction(req: ClientCardanoSignInput): Promise<ClientCardanoSignResult> {
      const method = (req.extra?.assetTransferMethod as string | undefined) ?? "default";
      const assets = [{ unit: x402AssetToUnit(req.asset), quantity: req.amount }];
      const refuse = (reason: string): never => {
        input.onAttempt?.({ payTo: req.payTo, assets, refused: reason });
        throw new X402PaymentRefused(reason);
      };
      if (method !== "default") {
        refuse(`only direct payments are supported, not the "${method}" transfer method`);
      }

      const walletUtxo = await account.walletUtxo();
      const result = await account.buildPayment({
        payer: agent,
        to: req.payTo,
        assets,
        ttlMs: Math.min(req.maxTimeoutSeconds * 1000, PAYMENT_TTL_MS),
      });
      if (result.needsApproval) refuse(result.reason ?? "a human must approve it");

      const nonce = `${walletUtxo.input.txHash}#${walletUtxo.input.outputIndex}`;
      const spent = result.built.inputs.map((i) => `${i.txHash}#${i.outputIndex}`);
      if (!spent.includes(nonce)) {
        // The wallet moved between the two reads: try again from the top.
        throw new Error("The wallet's UTxO changed while the payment was built; retry");
      }

      await result.built.sign({ signers: agent });
      const signed = result.built.signedTx;
      if (!signed) throw new Error("The payment was not signed");
      input.onAttempt?.({ payTo: req.payTo, assets, txHash: result.built.txHash });
      return { transaction: hexToBase64(signed), nonce };
    },
  };
}
