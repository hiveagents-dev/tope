import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../common.js";
import { resolveNetwork, waitForTx, waitUntil } from "../node.js";
import {
  createAccount,
  keyHashOf,
  publishReferenceScripts,
  type TopePolicy,
  TopeAccount,
} from "./account.js";
import { payeeOf } from "./guard.js";

// End-to-end test of a Tope account on a local devnet (Yaci DevKit), the
// story the product is built around:
//
//   1. a human (Alice) creates an account for her AI agent and funds it;
//   2. the agent pays a vendor within its allowance, alone;
//   3. a compromised agent tries to move more on its own: the chain refuses;
//   4. the agent asks for approval; Alice co-signs; the payment goes through;
//   5. Alice pulls the kill switch: the agent cannot move even 1 ADA alone;
//   6. the daily budget holds even with Alice's approval;
//   7. Alice closes the account and takes the funds back.
//
// Gated like the template's integration test: it runs only when a devnet is
// up (INDEXER_URL) and the blueprint is bundled.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const ADA = 1_000_000n;
const lovelace = (n: bigint) => [{ unit: "lovelace", quantity: (n * ADA).toString() }];

async function newWallet(provider: YaciProvider, fund: string[]) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const ada of fund) await provider.addressTopup(address, ada);
  for (let i = 0; i < 60; i++) {
    if ((await provider.fetchAddressUTxOs(address)).length >= fund.length) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { wallet, address, keyHash: keyHashOf(address), words };
}

(canRun ? describe : describe.skip)("Tope account on a Yaci devnet", () => {
  it("lets the agent pay within policy, and only humans past it", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const alice = await newWallet(provider, ["10", "1000", "1000", "1000"]);
    const agent = await newWallet(provider, ["10", "100"]);
    const vendor = await newWallet(provider, ["5"]);
    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: alice.words },
      provider,
    );

    const submit = (signer: MeshWallet) => async (built: BuiltTx) => {
      await built.sign({ signers: signer });
      try {
        await built.submit();
      } catch (e) {
        const err = e as { details?: unknown; cause?: unknown };
        console.error("submit failed", JSON.stringify(err.details ?? null), String(err.cause ?? ""));
        throw e;
      }
      await waitForTx(provider, built.txHash);
    };

    // 1. Alice creates the account: 10 ADA per payment alone, only to the
    //    vendor, 100 ADA a day in total, 3 ADA fee cap, and she is the only
    //    approver.
    const policy: TopePolicy = {
      agentKeyHash: agent.keyHash,
      approvers: [alice.keyHash],
      quorum: 1,
      allowances: [{ unit: "lovelace", max: 10n * ADA }],
      payees: [payeeOf(vendor.address)],
      dailyLovelaceBudget: 100n * ADA,
      feeCapLovelace: 3n * ADA,
    };
    const deployment = await createAccount({
      provider,
      network,
      admin: alice.wallet,
      policy,
      submit: submit(alice.wallet),
    });
    // Publish the scripts once, so payments read them by reference.
    const withRefs = await publishReferenceScripts({
      provider,
      network,
      admin: alice.wallet,
      deployment,
      submit: submit(alice.wallet),
    });
    expect(Object.keys(withRefs.referenceScripts ?? {})).toHaveLength(4);
    const account = new TopeAccount({ provider, network, deployment: withRefs });
    await submit(alice.wallet)(await account.deposit(alice.wallet, lovelace(500n)));
    expect(await account.isFrozen()).toBe(false);
    expect(await account.budgetLeft()).toBe(100n * ADA);

    // 2. Within the allowance: the agent pays alone.
    const small = await account.buildPayment({ payer: agent.wallet, to: vendor.address, assets: lovelace(8n) });
    expect(small.needsApproval).toBe(false);
    // By reference, the payment is a fraction of the 16 KB limit.
    expect(small.built.tx.length / 2).toBeLessThan(4000);
    await submit(agent.wallet)(small.built);
    expect(await account.budgetLeft()).toBe(92n * ADA);

    // 3. A compromised agent tries 50 ADA without a human: the guard fails
    //    the script, so the transaction cannot even be built.
    await expect(
      account.buildPayment({ payer: agent.wallet, to: agent.address, assets: lovelace(50n), approvers: [] }),
    ).rejects.toThrow();

    //    Nor can it pay 5 ADA, within its allowance, to anyone off its list:
    //    to itself, here.
    await expect(
      account.buildPayment({ payer: agent.wallet, to: agent.address, assets: lovelace(5n), approvers: [] }),
    ).rejects.toThrow();
    const offList = await account.buildPayment({ payer: agent.wallet, to: agent.address, assets: lovelace(5n) });
    expect(offList.needsApproval).toBe(true);
    expect(offList.reason).toContain("not on the agent's list");

    // 4. The agent asks; Alice signs the pending payment; it goes through.
    const big = await account.buildPayment({ payer: agent.wallet, to: vendor.address, assets: lovelace(50n) });
    expect(big.needsApproval).toBe(true);
    await big.built.sign({ signers: agent.wallet });
    expect(big.built.missing.length).toBeGreaterThan(0);
    const pending = JSON.parse(JSON.stringify(big.built.toJSON()));
    const restored = await account.restore(pending);
    await restored.sign({ signers: alice.wallet });
    await restored.submit();
    await waitForTx(provider, restored.txHash);
    expect(await account.budgetLeft()).toBe(42n * ADA);

    // 5. Kill switch: Alice freezes the account.
    const control = account.control(alice.wallet);
    const proposal = await control.proposePaused(true);
    await submit(alice.wallet)(proposal.built);
    await waitUntil(provider, proposal.applyAfter);
    await submit(alice.wallet)(await control.apply());
    expect(await account.isFrozen()).toBe(true);
    const frozen = await account.buildPayment({
      payer: agent.wallet, to: vendor.address, assets: lovelace(1n), approvers: [],
    }).catch((e: unknown) => e);
    expect(frozen).toBeInstanceOf(Error);

    // 6. The daily budget is a hard cap, even for an approved payment.
    await expect(
      account.buildPayment({ payer: agent.wallet, to: vendor.address, assets: lovelace(45n) }),
    ).rejects.toThrow(/daily budget/);

    // While frozen, Alice can still move funds with the agent's key absent:
    // she is a member of the floor and the approver the guard asks for.
    // 7. Alice closes the account and sweeps it.
    await submit(alice.wallet)(await account.close(alice.wallet));
    await expect(account.walletUtxo()).rejects.toThrow(/not found/);
  }, 900_000);
});
