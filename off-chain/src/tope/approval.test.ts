import { describe, expect, it } from "vitest";

import { checkApproval, type TxView } from "./approval.js";
import { decodePending, encodePending, type PendingPayment } from "./pending.js";

const WALLET = "addr_test1wallet";
const NFT = "aa".repeat(28) + "746f7065";
const VENDOR = "addr_test1vendor";
const ATTACKER = "addr_test1attacker";
const AGENT = "addr_test1agent";
const ADA = 1_000_000n;

const walletUtxo = { txHash: "11".repeat(32), outputIndex: 0, value: { lovelace: 200n * ADA, [NFT]: 1n } };
const signed = (memo: string, reference?: string) =>
  ({ kind: "signed", message: { memo, ...(reference ? { reference } : {}) } }) as const;

function tx(outputs: TxView["outputs"], spendsWallet = true): TxView {
  return {
    inputs: [
      ...(spendsWallet ? [{ txHash: walletUtxo.txHash, outputIndex: 0 }] : [{ txHash: "99".repeat(32), outputIndex: 0 }]),
      { txHash: "22".repeat(32), outputIndex: 1 }, // the agent's fee input
    ],
    outputs,
  };
}
const back = (lovelace: bigint, extra: Record<string, bigint> = {}) => ({
  address: WALLET,
  value: { lovelace, [NFT]: 1n, ...extra },
});
const pending = { to: VENDOR, assets: [{ unit: "lovelace", quantity: (25n * ADA).toString() }], memo: "INV-203", reference: "INV-203" };
// What the inputs hold on chain: the wallet UTxO and the agent's 5 ADA for fees.
const spentOf = (view: TxView, wallet = walletUtxo.value) =>
  view.inputs.map((i) =>
    i.txHash === walletUtxo.txHash ? { address: WALLET, value: wallet } : { address: AGENT, value: { lovelace: 5n * ADA } },
  );
const run = (view: TxView, over: Partial<Parameters<typeof checkApproval>[0]> = {}) =>
  checkApproval({
    pending, tx: view, spent: spentOf(view, over.walletUtxo?.value), message: signed("INV-203", "INV-203"),
    walletAddress: WALLET, walletUnit: NFT, walletUtxo, ...over,
  });

describe("what an approver signs", () => {
  it("accepts the payment it describes, and says what leaves the wallet", () => {
    const result = run(tx([back(175n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA } }, { address: AGENT, value: { lovelace: 4n * ADA } }]));
    expect(result).toMatchObject({ ok: true, leaves: [{ unit: "lovelace", quantity: (25n * ADA).toString() }] });
    if (result.ok) {
      expect(result.recipients.map((r) => [r.address, r.role])).toEqual([[VENDOR, "payee"], [AGENT, "other"]]);
    }
  });

  it("refuses a transaction that also pays someone else from the wallet", () => {
    // 25 ADA to the vendor as described, and 70 more to an attacker.
    const result = run(tx([back(105n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA } }, { address: ATTACKER, value: { lovelace: 70n * ADA } }]));
    expect(result).toMatchObject({ ok: false, stale: false });
    expect(result.ok ? "" : result.problem).toMatch(/takes 95 ADA out of the wallet, but the request is for 25 ADA/);
  });

  it("refuses wallet funds routed to the agent's own key as change", () => {
    const result = run(tx([back(150n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA } }, { address: AGENT, value: { lovelace: 29n * ADA } }]));
    expect(result.ok).toBe(false);
  });

  it("refuses value parked at the wallet address without the wallet's token", () => {
    const result = run(tx([back(105n * ADA), { address: WALLET, value: { lovelace: 70n * ADA } }, { address: VENDOR, value: { lovelace: 25n * ADA } }]));
    expect(result.ok ? "" : result.problem).toMatch(/pays more than it says/);
  });

  it("refuses a token leaving that the request does not name", () => {
    const usd = "bb".repeat(28) + "555344";
    const result = run(tx([back(175n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA, [usd]: 500n } }]), {
      walletUtxo: { ...walletUtxo, value: { ...walletUtxo.value, [usd]: 500n } },
    });
    expect(result.ok ? "" : result.problem).toMatch(/of token bbbbbbbbbbbb/);
  });

  it("refuses the wallet's identity token leaving", () => {
    const result = run(tx([{ address: VENDOR, value: { lovelace: 25n * ADA, [NFT]: 1n } }]), {
      pending: { ...pending, assets: [{ unit: "lovelace", quantity: (200n * ADA).toString() }] },
    });
    expect(result.ok ? "" : result.problem).toMatch(/identity token/);
  });

  it("refuses a second payee paid from the agent's own inputs", () => {
    // The wallet loses exactly 25 ADA, to the vendor; the agent's fee input pays an attacker 3 ADA.
    const result = run(tx([back(175n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA } }, { address: ATTACKER, value: { lovelace: 3n * ADA } }]));
    expect(result.ok ? "" : result.problem).toMatch(/also pays addr_test1attack/);
  });

  it("refuses a request that names as payee an address that only gets its own change back", () => {
    // The request says 'pay the agent's address'; the transaction pays the vendor and returns the agent's change.
    const result = run(tx([back(175n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA } }, { address: AGENT, value: { lovelace: 4n * ADA } }]), {
      pending: { ...pending, to: AGENT },
    });
    expect(result.ok ? "" : result.problem).toMatch(/does not pay the named payee/);
  });

  it("says a request is out of date when one of its inputs is already spent", () => {
    const view = tx([back(175n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA } }]);
    expect(run(view, { spent: [spentOf(view)[0]!, null] })).toMatchObject({ ok: false, stale: true });
  });

  it("refuses when the named payee is not paid in full", () => {
    const result = run(tx([back(190n * ADA), { address: VENDOR, value: { lovelace: 10n * ADA } }]));
    expect(result.ok ? "" : result.problem).toMatch(/does not pay the named payee/);
  });

  it("says a request is out of date when the wallet UTxO it spends is gone", () => {
    const result = run(tx([back(175n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA } }], false));
    expect(result).toMatchObject({ ok: false, stale: true });
  });

  it("refuses an edited memo or reference, and a tampered note", () => {
    const good = tx([back(175n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA } }]);
    expect(run(good, { message: signed("Office chairs", "INV-203") }).ok).toBe(false);
    expect(run(good, { message: signed("INV-203", "INV-999") }).ok).toBe(false);
    expect(run(good, { message: { kind: "tampered" } }).ok).toBe(false);
    // A transaction without a note (built before notes went on chain) passes the money check.
    expect(run(good, { message: { kind: "none" } }).ok).toBe(true);
  });

  it("refuses requests with no amount, zero, or a non-number", () => {
    const good = tx([back(175n * ADA), { address: VENDOR, value: { lovelace: 25n * ADA } }]);
    expect(run(good, { pending: { ...pending, assets: [] } }).ok).toBe(false);
    expect(run(good, { pending: { ...pending, assets: [{ unit: "lovelace", quantity: "0" }] } }).ok).toBe(false);
    expect(run(good, { pending: { ...pending, assets: [{ unit: "lovelace", quantity: "1e9" }] } }).ok).toBe(false);
  });
});

describe("approval links from outside", () => {
  const base: PendingPayment = {
    version: 1,
    wallet: WALLET,
    to: VENDOR,
    assets: [{ unit: "lovelace", quantity: "25000000" }],
    reason: "over the agent's allowance for ADA",
    memo: "INV-203",
    createdAt: 1,
    expiresAt: 2,
    tx: { kind: "BuiltTx" } as PendingPayment["tx"],
  };

  it("round-trips a real request", async () => {
    expect(await decodePending(await encodePending(base))).toEqual(base);
  });

  it("refuses malformed fields", async () => {
    for (const bad of [
      { ...base, assets: [] },
      { ...base, assets: [{ unit: "lovelace", quantity: "-5" }] },
      { ...base, assets: "25 ADA" },
      { ...base, to: 7 },
      { ...base, memo: { html: "<b>" } },
      { ...base, expiresAt: "soon" },
    ]) {
      await expect(decodePending(await encodePending(bad as unknown as PendingPayment))).rejects.toThrow(/Not a Tope pending payment/);
    }
  });

  it("refuses a link that inflates past the size bound", async () => {
    const bomb = await encodePending({ ...base, memo: "A".repeat(3_000_000) });
    expect(bomb.length).toBeLessThan(200_000); // small on the wire
    await expect(decodePending(bomb)).rejects.toThrow(/too large/);
    await expect(decodePending("A".repeat(200_001))).rejects.toThrow(/too large/);
  });
});
