import type { IEvaluator, IFetcher, ISubmitter, UTxO } from "@meshsdk/core";
import type { CardanoUtxoSnapshot, FacilitatorCardanoSigner } from "@x402/cardano";

// A facilitator signer for `@x402/cardano` over a Mesh provider.
//
// The reference signer in `@x402/cardano` talks to Blockfrost or Koios through
// the Evolution SDK and reads the current slot from the wall clock with the
// public networks' slot configuration. That is right for preprod and mainnet,
// but a local devnet (Yaci DevKit) has its own clock and a Blockfrost API
// without every endpoint Evolution uses. This signer reads the chain through
// the same Mesh provider the rest of Tope uses, so the official facilitator
// scheme runs unmodified against a devnet, Demeter or Blockfrost, in Node or
// in the browser.

export function base64ToHex(b64: string): string {
  const binary = atob(b64);
  let hex = "";
  for (let i = 0; i < binary.length; i++) hex += binary.charCodeAt(i).toString(16).padStart(2, "0");
  return hex;
}

/** A Mesh UTxO as the facilitator sees it: lovelace plus `policy.name` assets. */
export function snapshotOf(utxo: UTxO, exists: boolean): CardanoUtxoSnapshot {
  const assets: Record<string, bigint> = {};
  let coin = 0n;
  for (const a of utxo.output.amount) {
    if (a.unit === "lovelace") coin += BigInt(a.quantity);
    else {
      const unit = `${a.unit.slice(0, 56)}.${a.unit.slice(56)}`;
      assets[unit] = (assets[unit] ?? 0n) + BigInt(a.quantity);
    }
  }
  return { exists, address: utxo.output.address, coin, assets };
}

/**
 * Is this "error" an Ogmios v5 EvaluateTx answer in which every script got a
 * budget? Anything else (a failure, another shape, a real error) is not.
 */
export function isOgmiosV5Success(error: unknown): boolean {
  let text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  try {
    let body: unknown = JSON.parse(text);
    if (typeof body === "string") body = JSON.parse(body);
    const result = (body as { methodname?: string; result?: { EvaluationResult?: unknown } }).result;
    if ((body as { methodname?: string }).methodname !== "EvaluateTx") return false;
    const budgets = result?.EvaluationResult as Record<string, { memory?: number; steps?: number }> | undefined;
    if (!budgets || typeof budgets !== "object") return false;
    const entries = Object.values(budgets);
    return entries.length > 0 && entries.every((b) => typeof b?.memory === "number" && typeof b?.steps === "number");
  } catch {
    text = "";
    return false;
  }
}

export function meshFacilitatorSigner(
  provider: IFetcher & ISubmitter & Partial<IEvaluator>,
): FacilitatorCardanoSigner {
  const latest = async () => (await provider.get("blocks/latest")) as { slot: number; height: number };
  const signer: FacilitatorCardanoSigner = {
    getAddresses: () => [],

    async getUtxo(ref: string): Promise<CardanoUtxoSnapshot> {
      const [txHash, index] = ref.split("#");
      const outputIndex = Number(index);
      let utxo: UTxO | undefined;
      try {
        [utxo] = await provider.fetchUTxOs(txHash!, outputIndex);
      } catch {
        return { exists: false };
      }
      if (!utxo) return { exists: false };
      // Is it still unspent? Look for it among its address's UTxOs.
      const live = await provider.fetchAddressUTxOs(utxo.output.address);
      const exists = live.some((u) => u.input.txHash === txHash && u.input.outputIndex === outputIndex);
      return snapshotOf(utxo, exists);
    },

    async getCurrentSlot(): Promise<bigint> {
      return BigInt((await latest()).slot);
    },

    async submitTransaction(signedTransactionBase64: string) {
      const txHash = await provider.submitTx(base64ToHex(signedTransactionBase64));
      return { txHash, status: "mempool" as const };
    },

    async getTransactionEvidence(txHash: string) {
      let info: { block_height?: number; valid_contract?: boolean } | undefined;
      try {
        info = await provider.get(`txs/${txHash}`);
      } catch {
        return { status: "unknown" as const, confirmations: 0 };
      }
      if (!info || info.block_height === undefined || info.valid_contract === false) {
        return { status: "unknown" as const, confirmations: 0 };
      }
      const tip = await latest();
      return { status: "confirmed" as const, confirmations: Math.max(0, tip.height - info.block_height) };
    },

    async getProtocolParameters() {
      const p = await (provider.fetchProtocolParameters as (epoch?: number) => ReturnType<IFetcher["fetchProtocolParameters"]>)();
      return {
        coinsPerUtxoByte: BigInt(p.coinsPerUtxoSize),
        minFeeCoefficient: BigInt(p.minFeeA),
        minFeeConstant: BigInt(p.minFeeB),
      };
    },
  };
  if (provider.evaluateTx) {
    const evaluate = provider.evaluateTx.bind(provider);
    signer.evaluateTransaction = async (signedTransactionBase64: string) => {
      try {
        await evaluate(base64ToHex(signedTransactionBase64));
      } catch (error) {
        // Mesh's Yaci provider throws on an Ogmios v5 answer even when every
        // script passed. Count it as a pass only in exactly that shape: a
        // budget for each script and no failure.
        if (!isOgmiosV5Success(error)) throw error;
      }
    };
  }
  return signer;
}

/**
 * The facilitator's reward-account lookup through the same Mesh provider
 * (`accounts/{stake_address}` on a Blockfrost-compatible API).
 */
export function meshRewardAccount(provider: IFetcher) {
  return async (stakeAddress: string): Promise<{ registered: boolean; withdrawable: bigint }> => {
    let body: { active?: boolean; withdrawable_amount?: string } | undefined;
    try {
      body = await provider.get(`accounts/${stakeAddress}`);
    } catch (error) {
      const status = (error as { status?: number; response?: { status?: number } }).status ??
        (error as { response?: { status?: number } }).response?.status;
      if (status === 404) return { registered: false, withdrawable: 0n };
      throw error;
    }
    return { registered: body?.active !== false, withdrawable: BigInt(body?.withdrawable_amount ?? "0") };
  };
}
