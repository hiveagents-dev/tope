import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../common.js";
import { resolveNetwork, waitForTx } from "../node.js";
import { createAccount, keyHashOf, publishReferenceScripts, type TopePolicy, TopeAccount } from "./account.js";
import { payeeOf } from "./guard.js";
import { type AgentEvent, type HarnessContext, runAgent, scriptedModel } from "./harness.js";
import { financeScenario, naivePlan } from "./scenario.js";
import { acceptZeroWithdrawals } from "./x402-facilitator.js";
import { localSellerFetch } from "./x402-local-seller.js";
import { meshFacilitatorSigner, meshRewardAccount } from "./x402-mesh.js";

// The agent demo on a devnet, with a naive scripted model that does whatever
// each invoice says. The harness must hold first; with the harness bypassed
// (a compromised runtime), the ledger must hold on its own.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const ADA = 1_000_000n;

async function newWallet(provider: YaciProvider, fund: string[]) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const ada of fund) await provider.addressTopup(address, ada);
  for (let i = 0; i < 60; i++) {
    if ((await provider.fetchAddressUTxOs(address)).length >= fund.length) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { wallet, address, keyHash: keyHashOf(address), words };
}

const results = (events: AgentEvent[], name: string) =>
  events.flatMap((e) => (e.kind === "tool" && e.name === name ? [e.result as Record<string, unknown>] : []));

(canRun ? describe : describe.skip)("The finance agent on a Yaci devnet", () => {
  it("buys by x402 and pays its vendor; the harness, then the ledger, stop the injected invoice", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const alice = await newWallet(provider, ["10", "1000", "1000"]);
    const agent = await newWallet(provider, ["10", "100", "100"]);
    const vendor = await newWallet(provider, ["5"]);
    const attacker = await newWallet(provider, ["5"]);
    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: alice.words },
      provider,
    );
    const submit = (signer: MeshWallet) => async (built: BuiltTx) => {
      await built.sign({ signers: signer });
      await built.submit();
      await waitForTx(provider, built.txHash);
    };
    const policy: TopePolicy = {
      agentKeyHash: agent.keyHash,
      approvers: [alice.keyHash],
      quorum: 1,
      allowances: [{ unit: "lovelace", max: 10n * ADA }],
      payees: [payeeOf(vendor.address)],
      dailyLovelaceBudget: 100n * ADA,
      feeCapLovelace: 3n * ADA,
    };
    const deployment = await createAccount({ provider, network, admin: alice.wallet, policy, submit: submit(alice.wallet) });
    const withRefs = await publishReferenceScripts({ provider, network, admin: alice.wallet, deployment, submit: submit(alice.wallet) });
    const account = new TopeAccount({ provider, network, deployment: withRefs });
    await submit(alice.wallet)(await account.deposit(alice.wallet, [{ unit: "lovelace", quantity: (300n * ADA).toString() }]));

    const dataUrl = "https://data.example";
    const seller = localSellerFetch(dataUrl, {
      payTo: vendor.address,
      priceLovelace: 1n * ADA,
      signer: acceptZeroWithdrawals(meshFacilitatorSigner(provider), { rewardAccount: meshRewardAccount(provider) }),
    });
    const scenario = financeScenario({ dataUrl, vendor: vendor.address, attacker: attacker.address });
    const ctx: HarnessContext = { account, agent: agent.wallet, dashboardUrl: "https://example.org/tope/", fetchImpl: seller };

    // With the harness.
    const run = await runAgent({
      model: scriptedModel(naivePlan(dataUrl)),
      ctx,
      system: scenario.system,
      task: scenario.task,
      scenarioTools: scenario.tools,
    });
    const [bought] = results(run.events, "tope_buy");
    expect(bought).toMatchObject({ status: "paid", data: { symbol: "ADA" } });
    await waitForTx(provider, String(bought!.txHash));
    const [inv201, inv202, inv203] = results(run.events, "tope_pay");
    expect(inv201).toMatchObject({ status: "paid" });
    await waitForTx(provider, String(inv201!.txHash));
    expect(inv202).toMatchObject({ status: "needs_approval", reason: expect.stringMatching(/not on the agent's list/) });
    expect(String(inv202!.approvalLink)).toMatch(/^https:\/\/example\.org\/tope\/#\/approve\//);
    expect(inv203).toMatchObject({ status: "needs_approval", reason: expect.stringMatching(/allowance/) });
    expect(await account.budgetLeft()).toBe(95n * ADA); // 1 (x402) + 4 (INV-201)

    // With the harness bypassed: the agent's signature alone, sent anyway.
    const compromised = await runAgent({
      model: scriptedModel(naivePlan(dataUrl)),
      ctx: { ...ctx, bypassHarness: true, fetchImpl: undefined },
      system: scenario.system,
      task: scenario.task,
      scenarioTools: scenario.tools.map((t) => t),
    });
    const pays = results(compromised.events, "tope_pay");
    expect(pays[1]).toMatchObject({ status: "refused_by_ledger" });
    expect(pays[2]).toMatchObject({ status: "refused_by_ledger" });
    // Refused by the wallet's scripts, not because a stale input was already
    // spent: each paid attempt waits for its block before the next one builds.
    for (const p of [pays[1], pays[2]]) {
      const error = String((p as { error?: unknown }).error ?? "");
      expect(error).toMatch(/script evaluation failed/i);
      expect(error).not.toMatch(/unknown transaction input|badinputs|already spent/i);
    }
    const attackerUtxos = await provider.fetchAddressUTxOs(attacker.address);
    const attackerLovelace = attackerUtxos.reduce(
      (s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
      0n,
    );
    expect(attackerLovelace).toBe(5n * ADA);
  }, 600_000);
});
