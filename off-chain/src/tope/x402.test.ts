import { describe, expect, it } from "vitest";

import type { TopeAccount } from "./account.js";
import { hexToBase64, topeX402Signer, X402PaymentRefused, x402AssetToUnit } from "./x402.js";
import { valueMismatch, zeroWithdrawalProblem } from "./x402-facilitator.js";
import { base64ToHex, isOgmiosV5Success, snapshotOf } from "./x402-mesh.js";

const WALLET = "addr_test1wq8l49ezycw7v20dwv9lvx80dz097l3vcnz284dfr5n0t7sf35kms";
const VENDOR = "addr_test1qzfzqev7428dh7umjl24g9jpv9qazwrly737lrdgt2s4fpll658v2vegjxq9m5luvq55awq85hs0hf4wgh83k4rsqcassrts4q";
const UTXO = { txHash: "ab".repeat(32), outputIndex: 1 };

// A stand-in account: what the signer reads from a real `TopeAccount`.
function fakeAccount(decision: { needsApproval: boolean; reason: string | null }, inputs = [UTXO]) {
  const calls: unknown[] = [];
  const account = {
    derived: { walletAddress: WALLET },
    walletUtxo: async () => ({ input: UTXO, output: { address: WALLET, amount: [] } }),
    buildPayment: async (input: unknown) => {
      calls.push(input);
      return {
        ...decision,
        built: {
          inputs,
          txHash: "cd".repeat(32),
          signedTx: undefined as string | undefined,
          async sign() {
            this.signedTx = "84a400";
          },
        },
      };
    },
  };
  return { account: account as unknown as TopeAccount, calls };
}

const request = (extra: Record<string, unknown> = {}) => ({
  network: "cardano:preprod",
  payTo: VENDOR,
  asset: "lovelace",
  amount: "2000000",
  maxTimeoutSeconds: 60,
  extra,
});

describe("Tope as an x402 payer", () => {
  it("signs a payment the agent may make alone, with the wallet UTxO as the nonce", async () => {
    const { account, calls } = fakeAccount({ needsApproval: false, reason: null });
    const attempts: unknown[] = [];
    const signer = topeX402Signer({ account, agent: {} as never, onAttempt: (a) => attempts.push(a) });
    expect(signer.getAddress()).toBe(WALLET);
    const result = await signer.buildAndSignPaymentTransaction(request());
    expect(result.nonce).toBe(`${UTXO.txHash}#1`);
    expect(base64ToHex(result.transaction)).toBe("84a400");
    expect(calls[0]).toMatchObject({ to: VENDOR, assets: [{ unit: "lovelace", quantity: "2000000" }], ttlMs: 60_000 });
    expect(attempts).toEqual([{ payTo: VENDOR, assets: [{ unit: "lovelace", quantity: "2000000" }], txHash: "cd".repeat(32) }]);
  });

  it("refuses, and signs nothing, when the guard wants a human", async () => {
    const { account } = fakeAccount({ needsApproval: true, reason: "the payee is not on the agent's list" });
    const attempts: { refused?: string }[] = [];
    const signer = topeX402Signer({ account, agent: {} as never, onAttempt: (a) => attempts.push(a) });
    await expect(signer.buildAndSignPaymentTransaction(request())).rejects.toBeInstanceOf(X402PaymentRefused);
    expect(attempts[0]?.refused).toBe("the payee is not on the agent's list");
  });

  it("refuses escrow and script transfer methods before building anything", async () => {
    const { account, calls } = fakeAccount({ needsApproval: false, reason: null });
    const signer = topeX402Signer({ account, agent: {} as never });
    await expect(signer.buildAndSignPaymentTransaction(request({ assetTransferMethod: "masumi" }))).rejects.toThrow(
      /masumi/,
    );
    expect(calls).toHaveLength(0);
  });

  it("will not hand over a nonce the transaction does not spend", async () => {
    const { account } = fakeAccount({ needsApproval: false, reason: null }, [{ txHash: "ef".repeat(32), outputIndex: 0 }]);
    const signer = topeX402Signer({ account, agent: {} as never });
    await expect(signer.buildAndSignPaymentTransaction(request())).rejects.toThrow(/changed/);
  });

  it("maps x402 asset ids to Mesh units and hex to canonical base64", () => {
    expect(x402AssetToUnit("lovelace")).toBe("lovelace");
    expect(x402AssetToUnit(`${"c4".repeat(28)}.0014df105553444d`)).toBe(`${"c4".repeat(28)}0014df105553444d`);
    expect(hexToBase64("84a400ff")).toBe(Buffer.from("84a400ff", "hex").toString("base64"));
    expect(base64ToHex(hexToBase64("00010203fefd"))).toBe("00010203fefd");
  });
});

describe("Zero-amount withdrawals, as the facilitator hook sees them", () => {
  const snap = (coin: bigint, assets: Record<string, bigint> = {}) => ({ exists: true, address: WALLET, coin, assets });
  const tx = (ops: string[], outputs: { coin: bigint; assets?: Record<string, bigint> }[], fee: bigint) => ({
    balanceChangingOperations: ops,
    inputs: ["a#0", "b#1"],
    outputs: outputs.map((o) => ({ coin: o.coin, assets: o.assets ?? {} })),
    fee,
  });
  const zero = [{ stakeAddress: "stake_test1…", amount: 0n }];

  it("accepts a balanced payment whose withdrawals are all 0", () => {
    const decoded = tx(["withdrawals"], [{ coin: 7n }, { coin: 2n, assets: { "p.n": 1n } }], 1n);
    expect(zeroWithdrawalProblem(decoded as never, zero, [snap(6n, { "p.n": 1n }), snap(4n)])).toBeNull();
  });

  it("refuses a withdrawal of anything but 0", () => {
    const decoded = tx(["withdrawals"], [{ coin: 10n }], 1n);
    expect(
      zeroWithdrawalProblem(decoded as never, [{ stakeAddress: "s", amount: 1n }], [snap(6n), snap(4n)]),
    ).toMatch(/only 0/);
  });

  it("refuses mints, certificates and the rest", () => {
    const decoded = tx(["withdrawals", "mint"], [{ coin: 9n }], 1n);
    expect(zeroWithdrawalProblem(decoded as never, zero, [snap(6n), snap(4n)])).toMatch(/mint/);
  });

  it("refuses value created or destroyed, per asset", () => {
    expect(valueMismatch(tx([], [{ coin: 9n }], 2n) as never, [snap(6n), snap(4n)])).toMatch(/lovelace/);
    expect(
      valueMismatch(tx([], [{ coin: 9n, assets: { "p.n": 2n } }], 1n) as never, [snap(6n, { "p.n": 1n }), snap(4n)]),
    ).toMatch(/p\.n/);
  });

  it("refuses a spent input", () => {
    expect(valueMismatch(tx([], [{ coin: 9n }], 1n) as never, [snap(6n), { exists: false }])).toMatch(/spent/);
  });
});

describe("The Mesh facilitator signer", () => {
  it("reads Mesh UTxOs as x402 snapshots", () => {
    const unit = `${"aa".repeat(28)}746f7065`;
    const s = snapshotOf(
      {
        input: UTXO,
        output: { address: WALLET, amount: [{ unit: "lovelace", quantity: "5" }, { unit, quantity: "1" }] },
      },
      true,
    );
    expect(s).toEqual({ exists: true, address: WALLET, coin: 5n, assets: { [`${"aa".repeat(28)}.746f7065`]: 1n } });
  });

  it("counts an Ogmios v5 answer as a pass only when every script got a budget", () => {
    const ok = JSON.stringify({
      type: "jsonwsp/response",
      methodname: "EvaluateTx",
      result: { EvaluationResult: { "spend:0": { memory: 1, steps: 2 }, "withdraw:0": { memory: 3, steps: 4 } } },
    });
    expect(isOgmiosV5Success(new Error(ok))).toBe(true);
    expect(isOgmiosV5Success(new Error(JSON.stringify(ok)))).toBe(true);
    const failed = JSON.stringify({
      type: "jsonwsp/response",
      methodname: "EvaluateTx",
      result: { EvaluationFailure: { ScriptFailures: {} } },
    });
    expect(isOgmiosV5Success(new Error(failed))).toBe(false);
    expect(isOgmiosV5Success(new Error("timeout"))).toBe(false);
    expect(isOgmiosV5Success(new Error(JSON.stringify({ methodname: "EvaluateTx", result: { EvaluationResult: {} } })))).toBe(
      false,
    );
  });
});
