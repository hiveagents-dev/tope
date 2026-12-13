import { describe, expect, it } from "vitest";

import { policyProblems, type TopePolicy } from "./account.js";

const agent = "a9".repeat(28);
const alice = "a1".repeat(28);
const bob = "b0".repeat(28);
const admin = "ad".repeat(28);
const good: TopePolicy = {
  agentKeyHash: agent,
  approvers: [alice, bob],
  quorum: 2,
  allowances: [{ unit: "lovelace", max: 10_000_000n }],
  payees: [{ kind: "key", hash: "c0".repeat(28) }],
  dailyLovelaceBudget: 100_000_000n,
  feeCapLovelace: 3_000_000n,
};

describe("a policy is reviewed before an account is opened", () => {
  it("has nothing to say about separate keys, two approvers, a payee list and a budget", () => {
    expect(policyProblems(good, admin)).toEqual({ errors: [], warnings: [] });
  });

  it("refuses an agent that could approve its own payments", () => {
    expect(policyProblems({ ...good, approvers: [alice, agent] }, admin).errors.join()).toMatch(/approve its own payments/);
  });

  it("refuses an agent that owns the account", () => {
    expect(policyProblems(good, agent).errors.join()).toMatch(/change its own limits/);
  });

  it("refuses the agent on its own payee list", () => {
    expect(policyProblems({ ...good, payees: [{ kind: "key", hash: agent }] }, admin).errors.join()).toMatch(/payee list/);
  });

  it("refuses a quorum the approvers cannot reach, counting each approver once", () => {
    expect(policyProblems({ ...good, quorum: 0 }, admin).errors.join()).toMatch(/at least 1/);
    expect(policyProblems({ ...good, approvers: [alice, alice], quorum: 2 }, admin).errors.join()).toMatch(/only 1 distinct/);
  });

  it("refuses keys that are not payment key hashes", () => {
    expect(policyProblems({ ...good, agentKeyHash: "addr_test1…" }, admin).errors.length).toBeGreaterThan(0);
    expect(policyProblems({ ...good, approvers: ["xyz", bob] }, admin).errors.length).toBeGreaterThan(0);
  });

  it("warns about power concentrated in one key, and about missing limits", () => {
    const weak = policyProblems(
      { ...good, approvers: [admin], quorum: 1, payees: [], dailyLovelaceBudget: undefined },
      admin,
    );
    expect(weak.errors).toEqual([]);
    expect(weak.warnings.join(" ")).toMatch(/One approver alone/);
    expect(weak.warnings.join(" ")).toMatch(/admin is also an approver/);
    expect(weak.warnings.join(" ")).toMatch(/No payee list/);
    expect(weak.warnings.join(" ")).toMatch(/No daily budget/);
  });

  it("warns that a token allowance has no daily cap", () => {
    const token = "bb".repeat(28) + "555344";
    const w = policyProblems({ ...good, allowances: [...good.allowances, { unit: token, max: 50n }] }, admin).warnings;
    expect(w.join(" ")).toMatch(/no daily cap/);
  });
});

describe("who may deposit", () => {
  it("refuses the agent as a depositor and warns when deposits are left open", () => {
    expect(policyProblems({ ...good, depositors: [admin, agent] }, admin).errors.join()).toMatch(/depositor/);
    expect(policyProblems({ ...good, depositors: [] }, admin).warnings.join()).toMatch(/Deposits are open to anyone/);
    expect(policyProblems({ ...good, depositors: [admin, alice] }, admin)).toEqual({ errors: [], warnings: [] });
  });
});
