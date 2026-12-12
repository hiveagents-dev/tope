import { describe, expect, it } from "vitest";

import {
  type Allowance,
  guardParamsProblem,
  guardHash,
  type GuardParams,
  needsApproval,
  type Payee,
  payeeOf,
  splitUnit,
  unitsOverAllowance,
} from "./guard.js";
import { deriveAccount, initialWalletDatum, outflowOf, type TopeDeployment } from "./account.js";

const USDM = "c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad" + "0014df105553444d";
const MEME = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" + "4d454d45";

const allowances: Allowance[] = [
  { unit: "lovelace", max: 10_000_000n },
  { unit: USDM, max: 50_000_000n },
];

const params: GuardParams = {
  walletHash: "aa".repeat(28),
  walletTokenName: "746f7065",
  controlPolicy: "cc".repeat(28),
  controlTokenName: "73657474696e6773",
  approvers: ["a1".repeat(28), "b0".repeat(28)],
  quorum: 1,
  allowances,
};

describe("needsApproval mirrors the on-chain guard", () => {
  it("lets the agent pay within every allowance", () => {
    expect(needsApproval({ lovelace: 10_000_000n, [USDM]: 50_000_000n }, allowances, false)).toEqual({
      required: false,
      reason: null,
    });
  });

  it("asks for approval one unit over the allowance", () => {
    const d = needsApproval({ lovelace: 10_000_001n }, allowances, false);
    expect(d.required).toBe(true);
    expect(d.reason).toContain("ADA");
  });

  it("asks for approval for any asset without an allowance", () => {
    expect(unitsOverAllowance({ [MEME]: 1n }, allowances)).toEqual([MEME]);
    expect(needsApproval({ [MEME]: 1n }, allowances, false).reason).toContain("MEME");
  });

  it("asks for approval for everything while frozen", () => {
    expect(needsApproval({ lovelace: 1n }, allowances, true)).toEqual({
      required: true,
      reason: "the account is frozen",
    });
  });

  it("ignores inflows", () => {
    expect(unitsOverAllowance({ [MEME]: -5n, lovelace: 0n }, allowances)).toEqual([]);
  });

  const vendor: Payee = { kind: "key", hash: "0e".repeat(28) };
  const escrow: Payee = { kind: "script", hash: "5c".repeat(28) };

  it("lets the agent pay a listed payee alone", () => {
    expect(
      needsApproval({ lovelace: 1n }, allowances, false, { to: vendor, payees: [vendor, escrow] }),
    ).toEqual({ required: false, reason: null });
  });

  it("asks for approval to pay anyone off the list", () => {
    const d = needsApproval({ lovelace: 1n }, allowances, false, {
      to: { kind: "key", hash: "ff".repeat(28) },
      payees: [vendor],
    });
    expect(d.required).toBe(true);
    expect(d.reason).toContain("not on the agent's list");
  });

  it("does not confuse a key and a script with the same hash", () => {
    const d = needsApproval({ lovelace: 1n }, allowances, false, {
      to: { kind: "script", hash: vendor.hash },
      payees: [vendor],
    });
    expect(d.required).toBe(true);
  });

  it("treats an empty list as anyone", () => {
    expect(
      needsApproval({ lovelace: 1n }, allowances, false, { to: vendor, payees: [] }).required,
    ).toBe(false);
  });

  it("reads the payee from an address's payment credential", () => {
    const key = payeeOf(
      "addr_test1qzfzqev7428dh7umjl24g9jpv9qazwrly737lrdgt2s4fpll658v2vegjxq9m5luvq55awq85hs0hf4wgh83k4rsqcassrts4q",
    );
    expect(key).toEqual({ kind: "key", hash: "9220659eaa8edbfb9b97d55416416141d1387f27a3ef8da85aa15487" });
    const script = payeeOf("addr_test1wrruklknjlr8f2cnye9wcqjln0yawfh72fl7ef8agju9d8cus20p6");
    expect(script).toEqual({ kind: "script", hash: "c7cb7ed397c674ab13264aec025f9bc9d726fe527feca4fd44b8569f" });
  });
});

describe("guard parameters", () => {
  it("splits units into policy and name", () => {
    expect(splitUnit("lovelace")).toEqual({ policy: "", name: "" });
    expect(splitUnit(MEME)).toEqual({ policy: "ee".repeat(28), name: "4d454d45" });
  });

  it("rejects what the publish handler rejects", () => {
    expect(guardParamsProblem(params)).toBeNull();
    expect(guardParamsProblem({ ...params, quorum: 0 })).toMatch(/quorum/);
    expect(guardParamsProblem({ ...params, approvers: ["a1".repeat(28)], quorum: 2 })).toMatch(
      /exceeds/,
    );
    expect(
      guardParamsProblem({ ...params, allowances: [{ unit: "lovelace", max: -1n }] }),
    ).toMatch(/negative/);
    expect(
      guardParamsProblem({
        ...params,
        allowances: [
          { unit: "lovelace", max: 1n },
          { unit: "lovelace", max: 2n },
        ],
      }),
    ).toMatch(/one allowance/);
  });

  it("gives each configuration its own script hash", () => {
    const a = guardHash(params);
    expect(a).toMatch(/^[0-9a-f]{56}$/);
    expect(guardHash(params)).toBe(a);
    expect(guardHash({ ...params, quorum: 2 })).not.toBe(a);
    expect(guardHash({ ...params, walletHash: "ab".repeat(28) })).not.toBe(a);
    expect(guardHash({ ...params, payees: [{ kind: "key", hash: "0e".repeat(28) }] })).not.toBe(a);
  });
});

describe("account derivation", () => {
  const seed = (i: number) => ({ txHash: String(i).repeat(64), outputIndex: 0 });
  const deployment: TopeDeployment = {
    version: 1,
    networkId: 0,
    adminKeyHash: "a1".repeat(28),
    walletTokenName: "746f7065",
    walletSeed: seed(1),
    configSeed: seed(2),
    controlSeed: seed(3),
    policy: {
      agentKeyHash: "a9".repeat(28),
      approvers: ["a1".repeat(28)],
      quorum: 1,
      allowances,
      dailyLovelaceBudget: 100_000_000n,
      feeCapLovelace: 2_000_000n,
    },
  };

  it("composes the guard with the library's fee cap and daily budget", () => {
    const a = deriveAccount(deployment);
    expect(a.spenderScripts).toHaveLength(3);
    const datum = initialWalletDatum(a);
    expect(datum.spenders.map((s) => s.scriptHash)).toEqual([a.guardHash, a.feeCapHash, a.budgetHash]);
    expect(datum.depositors).toEqual([]);
    expect(a.walletAddress).toMatch(/^addr_test1/);
  });

  it("drops the daily budget when the policy has none", () => {
    const a = deriveAccount({
      ...deployment,
      policy: { ...deployment.policy, dailyLovelaceBudget: undefined },
    });
    expect(a.spenderScripts).toHaveLength(2);
    expect(a.budgetHash).toBeNull();
  });

  it("binds the guard to this wallet: another seed, another guard", () => {
    const a = deriveAccount(deployment);
    const b = deriveAccount({ ...deployment, walletSeed: seed(4) });
    expect(b.walletHash).not.toBe(a.walletHash);
    expect(b.guardHash).not.toBe(a.guardHash);
  });

  it("sums a payment into the outflow the guard measures", () => {
    expect(
      outflowOf([
        { unit: "lovelace", quantity: "2" },
        { unit: "lovelace", quantity: "3" },
        { unit: USDM, quantity: "7" },
      ]),
    ).toEqual({ lovelace: 5n, [USDM]: 7n });
  });
});

import { decodePending, encodePending, type PendingPayment } from "./pending.js";

describe("pending payment links", () => {
  it("round-trips through a URL-safe string", async () => {
    const p: PendingPayment = {
      version: 1,
      wallet: "addr_test1wz",
      to: "addr_test1qq",
      assets: [{ unit: "lovelace", quantity: "50000000" }],
      reason: "over the agent's allowance for ADA",
      memo: "GPU hours for the Q4 report",
      createdAt: 1,
      expiresAt: 2,
      tx: { kind: "BuiltTx", version: 1, txHash: "ab".repeat(32), built: { x: "y".repeat(5000) } },
    };
    const text = await encodePending(p);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(text.length).toBeLessThan(1000);
    expect(await decodePending(text)).toEqual(p);
  });

  it("refuses anything that is not a pending payment", async () => {
    await expect(decodePending("not-a-link")).rejects.toThrow();
  });
});
