import { RewardAccount, Transaction } from "@evolution-sdk/evolution";
import {
  type CardanoUtxoSnapshot,
  decodeCardanoTransaction,
  type FacilitatorCardanoSigner,
} from "@x402/cardano";

// Letting smart wallets pay through an x402 facilitator.
//
// The reference Cardano facilitator in `@x402/cardano` (2.34.0) checks value
// conservation from provider data, and refuses any transaction that carries
// withdrawals, mints or certificates unless its operator plugs in a complete
// ledger phase-1 validator: such a transaction "moves value outside its inputs
// and outputs". Every contracts-library smart wallet spends through
// withdraw-0 scripts (the delegated spenders), so out of the box none of them
// can pay an x402 seller, Tope included.
//
// A withdrawal of 0 lovelace moves no value. This hook accepts exactly that
// case and nothing more:
//
//   - the only balance-changing field is `withdrawals` (no mint, no
//     certificates, no governance, no donation);
//   - every withdrawal is of 0 lovelace;
//   - inputs equal outputs plus fee, per asset, from the facilitator's own
//     authenticated UTxO lookups (the check the facilitator skips once a
//     transaction carries withdrawals);
//   - when the operator supplies `rewardAccount`, every withdrawn reward account
//     is registered and holds nothing to withdraw, as the ledger requires.
//
// Script execution is still dry-run by the signer's `evaluateTransaction`, and
// the node remains the final judge at broadcast. Anything else falls through
// to the operator's own `validatePhase1Transaction`, if they had one.

export type RewardAccountState = { registered: boolean; withdrawable: bigint };

export type ZeroWithdrawalOptions = {
  /** Look up a stake address (bech32). Throw when it cannot be read. */
  rewardAccount?: (stakeAddress: string, network: string) => Promise<RewardAccountState>;
};

/** What a transaction withdraws, decoded from its exact bytes. */
export function withdrawalsOf(transactionBase64: string): { stakeAddress: string; amount: bigint }[] {
  const bytes = Uint8Array.from(atob(transactionBase64), (c) => c.charCodeAt(0));
  const tx = Transaction.fromCBORBytes(bytes);
  const map = tx.body.withdrawals?.withdrawals;
  if (!map) return [];
  return [...map.entries()].map(([account, amount]) => ({
    stakeAddress: RewardAccount.toBech32(account),
    amount: BigInt(amount),
  }));
}

/** Inputs = outputs + fee, per asset. Returns the first mismatch, or null. */
export function valueMismatch(
  decoded: Pick<ReturnType<typeof decodeCardanoTransaction>, "inputs" | "outputs" | "fee">,
  inputs: CardanoUtxoSnapshot[],
): string | null {
  const consumed = new Map<string, bigint>([["lovelace", 0n]]);
  const produced = new Map<string, bigint>([["lovelace", decoded.fee]]);
  const add = (m: Map<string, bigint>, unit: string, q: bigint) => m.set(unit, (m.get(unit) ?? 0n) + q);
  for (const [i, snapshot] of inputs.entries()) {
    if (!snapshot.exists || snapshot.coin === undefined) {
      return `input ${decoded.inputs[i]} is spent or has no value`;
    }
    add(consumed, "lovelace", snapshot.coin);
    for (const [unit, q] of Object.entries(snapshot.assets ?? {})) add(consumed, unit, q);
  }
  for (const out of decoded.outputs) {
    add(produced, "lovelace", out.coin);
    for (const [unit, q] of Object.entries(out.assets)) add(produced, unit, q);
  }
  for (const unit of new Set([...consumed.keys(), ...produced.keys()])) {
    const a = consumed.get(unit) ?? 0n;
    const b = produced.get(unit) ?? 0n;
    if (a !== b) return `inputs carry ${a} of ${unit} but outputs and fee carry ${b}`;
  }
  return null;
}

/**
 * Why a transaction is not a plain payment plus zero-amount withdrawals, or
 * null when it is: no other balance-changing field, every withdrawal of 0,
 * and inputs equal to outputs plus fee.
 */
export function zeroWithdrawalProblem(
  decoded: Pick<ReturnType<typeof decodeCardanoTransaction>, "balanceChangingOperations" | "inputs" | "outputs" | "fee">,
  withdrawals: { stakeAddress: string; amount: bigint }[],
  inputs: CardanoUtxoSnapshot[],
): string | null {
  const others = decoded.balanceChangingOperations.filter((op) => op !== "withdrawals");
  if (others.length > 0) return `only zero-amount withdrawals are accepted, not ${others.join(", ")}`;
  for (const w of withdrawals) {
    if (w.amount !== 0n) return `withdrawal of ${w.amount} lovelace from ${w.stakeAddress}: only 0 is accepted`;
  }
  return valueMismatch(decoded, inputs);
}

/**
 * Wrap a facilitator signer so its facilitator accepts payments from smart
 * wallets that spend through withdraw-0 scripts. Everything else about the
 * signer is unchanged.
 */
export function acceptZeroWithdrawals(
  base: FacilitatorCardanoSigner,
  options: ZeroWithdrawalOptions = {},
): FacilitatorCardanoSigner {
  const previous = base.validatePhase1Transaction?.bind(base);
  const signer: FacilitatorCardanoSigner = Object.create(base);
  signer.validatePhase1Transaction = async (transaction: string, network: string) => {
    const decoded = decodeCardanoTransaction(transaction);
    const withdrawals = withdrawalsOf(transaction);
    const inputs = await Promise.all(decoded.inputs.map((ref) => base.getUtxo(ref, network)));
    const problem = zeroWithdrawalProblem(decoded, withdrawals, inputs);
    if (problem) throw new Error(problem);

    if (options.rewardAccount) {
      for (const w of withdrawals) {
        const state = await options.rewardAccount(w.stakeAddress, network);
        if (!state.registered) throw new Error(`${w.stakeAddress} is not registered`);
        if (state.withdrawable !== 0n) {
          throw new Error(`${w.stakeAddress} holds ${state.withdrawable} lovelace to withdraw, not 0`);
        }
      }
    }

    if (previous) await previous(transaction, network);
  };
  return signer;
}

/**
 * A `rewardAccount` lookup over a Blockfrost-compatible API (Blockfrost,
 * Demeter's Blockfrost port, Yaci Store): `GET /accounts/{stake_address}`.
 */
export function blockfrostRewardAccount(baseUrl: string, projectId?: string) {
  const root = baseUrl.replace(/\/$/, "");
  return async (stakeAddress: string): Promise<RewardAccountState> => {
    const res = await fetch(`${root}/accounts/${stakeAddress}`, {
      headers: projectId ? { project_id: projectId } : {},
    });
    if (res.status === 404) return { registered: false, withdrawable: 0n };
    if (!res.ok) throw new Error(`reward account lookup failed: HTTP ${res.status}`);
    const body = (await res.json()) as { active?: boolean; withdrawable_amount?: string };
    return {
      registered: body.active !== false,
      withdrawable: BigInt(body.withdrawable_amount ?? "0"),
    };
  };
}
