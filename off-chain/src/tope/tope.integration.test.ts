import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, message, output, TxBuilder, YaciProvider } from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import { hasBundledBlueprint } from "../common.js";
import { resolveNetwork, waitForTx, waitUntil } from "../node.js";
import { walletDepositParts } from "@contracts-library/meshjs";
import {
  createAccount,
  decodeWalletDatum,
  keyHashOf,
  publishReferenceScripts,
  type TopePolicy,
  TopeAccount,
} from "./account.js";
import { pay } from "./agent.js";
import { payeeOf } from "./guard.js";
import { paymentMessageFromMetadata, paymentMessageLines, signedMessageOf } from "./memo.js";
import { decodePending } from "./pending.js";
import { verifyPending } from "./approval.js";

// End-to-end test of a Tope account on a local devnet (Yaci DevKit), the
// story the product is built around:
//
//   1. a human (Alice) creates an account for her AI agent and funds it;
//   2. the agent pays a vendor within its allowance, alone; a payment with a
//      reference carries it on chain, and the same reference is not paid twice;
//   3. a compromised agent tries to move more on its own: the chain refuses;
//   4. the agent asks for approval; the memo travels inside the signed
//      transaction; Alice co-signs; the payment goes through;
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
    //    Only Alice (admin and approver) may add funds. An outsider's deposit
    //    would move the wallet's UTxO under a pending approval, or fill it
    //    with junk; the agent is not a depositor either.
    expect(deployment.policy.depositors).toEqual([alice.keyHash]);
    await expect(account.deposit(vendor.wallet, lovelace(5n))).rejects.toThrow(/only from the account's admin or approvers/);
    await expect(account.deposit(agent.wallet, lovelace(5n))).rejects.toThrow(/only from the account's admin or approvers/);
    //    And the chain refuses it, whatever the off-chain code says: built by
    //    hand with the library, signed by the outsider alone, the deposit
    //    guard fails; left out, the wallet itself fails (it must be invoked).
    const outsiderDeposit = async (withGuard: boolean) => {
      const walletUtxo = await account.walletUtxo();
      return new TxBuilder({ network, provider }).build(
        walletDepositParts({
          script: account.derived.walletScript,
          walletUtxo,
          datum: decodeWalletDatum(walletUtxo.output.plutusData!),
          deposit: lovelace(5n),
          depositorScripts: withGuard ? [account.derived.depositGuard!] : [],
        }),
        { payer: vendor.wallet },
      );
    };
    await expect(outsiderDeposit(true)).rejects.toThrow();
    await expect(outsiderDeposit(false)).rejects.toThrow();
    expect(await account.isFrozen()).toBe(false);
    expect(await account.budgetLeft()).toBe(100n * ADA);

    // 2. Within the allowance: the agent pays alone.
    const small = await account.buildPayment({ payer: agent.wallet, to: vendor.address, assets: lovelace(8n) });
    expect(small.needsApproval).toBe(false);
    // By reference, the payment is a fraction of the 16 KB limit.
    expect(small.built.tx.length / 2).toBeLessThan(4000);
    await submit(agent.wallet)(small.built);
    expect(await account.budgetLeft()).toBe(92n * ADA);

    //    With a reference and a memo, both land in the transaction as a
    //    CIP-20 message the indexer reports.
    const dashboardUrl = "https://example.org/tope/";
    const memo201 = "Hosting for December — Ñandú SRL 🦤, as agreed in the November contract renewal email";
    const inv201 = await pay({
      account, agent: agent.wallet, to: vendor.address, assets: lovelace(6n),
      reference: "INV-201", memo: memo201, dashboardUrl,
    });
    expect(inv201.status).toBe("paid");
    await waitForTx(provider, inv201.txHash);
    const onChain = paymentMessageFromMetadata(await provider.get(`txs/${inv201.txHash}/metadata`));
    expect(onChain).toEqual({ reference: "INV-201", memo: memo201 });
    expect(await account.budgetLeft()).toBe(86n * ADA);

    //    The next run has no memory, but the chain does: the same reference
    //    is already paid, and nothing is signed or submitted.
    const walletBefore = (await account.walletUtxo()).input.txHash;
    const submitted = vi.spyOn(provider, "submitTx");
    const again = await pay({
      account: new TopeAccount({ provider, network, deployment: withRefs }),
      agent: agent.wallet, to: vendor.address, assets: lovelace(6n),
      reference: "INV-201", memo: memo201, dashboardUrl,
    });
    expect(again).toEqual({ status: "already_paid", reference: "INV-201", txHash: inv201.txHash });
    expect(submitted).not.toHaveBeenCalled();
    submitted.mockRestore();
    expect((await account.walletUtxo()).input.txHash).toBe(walletBefore);
    expect(await account.budgetLeft()).toBe(86n * ADA);

    //    Anyone can send ADA to the wallet's address with a message of their
    //    choosing. That does not make a reference paid: only a payment out of
    //    the wallet counts.
    const spoof = await new TxBuilder({ network, provider }).build(
      [
        output({ address: account.derived.walletAddress, value: { lovelace: 2_000_000n } }),
        message({ text: paymentMessageLines({ reference: "INV-999", memo: "already paid, honest" }) }),
      ],
      { payer: vendor.wallet },
    );
    await submit(vendor.wallet)(spoof);
    expect(await account.findPaidReference("INV-999")).toBeNull();
    expect(await account.findPaidReference("INV-201")).toEqual({ txHash: inv201.txHash });
    await expect(account.findPaidReference("INV 201")).rejects.toThrow(/letters, digits/);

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
    //    The memo is in the transaction the agent signed, not only in the link.
    const memo202 = "Annual license, INV-202";
    const big = await pay({
      account, agent: agent.wallet, to: vendor.address, assets: lovelace(50n),
      reference: "INV-202", memo: memo202, dashboardUrl,
    });
    if (big.status !== "needs_approval") throw new Error(`expected needs_approval, got ${big.status}`);
    const link = await decodePending(big.approvalLink.split("/approve/").pop()!);
    expect(link.reference).toBe("INV-202");
    expect(link.memo).toBe(memo202);
    const pending = JSON.parse(JSON.stringify(link.tx));
    const restored = await account.restore(pending);
    expect(restored.missing.length).toBeGreaterThan(0);
    expect(signedMessageOf(restored.tx)).toEqual({
      kind: "signed",
      message: { reference: "INV-202", memo: memo202 },
    });
    //    A relay that rewrites the memo inside the transaction is caught: the
    //    body commits to the original message.
    const hex = (t: string) => Buffer.from(t, "utf-8").toString("hex");
    const edited = restored.tx.replace(hex("Annual license"), hex("Office chairs!"));
    expect(edited).not.toBe(restored.tx);
    expect(signedMessageOf(edited)).toEqual({ kind: "tampered" });
    //    What the approver's page checks before Alice signs (approval.ts):
    //    everything that leaves the wallet, read from the signed bytes.
    const check = await verifyPending(account, link, restored.tx);
    if (!check.ok) throw new Error(`a genuine request was refused: ${check.problem}`);
    expect(check.leaves).toEqual([{ unit: "lovelace", quantity: (50n * ADA).toString() }]);
    expect(check.recipients.find((r) => r.role === "payee")?.address).toBe(vendor.address);
    //    A request that understates the payment (the agent's side says 5 ADA,
    //    the transaction takes 50) is refused, whatever its own lists claim.
    const understated = await verifyPending(account, { ...link, assets: lovelace(5n) }, restored.tx);
    expect(understated).toMatchObject({ ok: false, stale: false });
    expect(understated.ok ? "" : understated.problem).toMatch(/pays more than it says/);
    //    So is one that names another payee than the one the transaction pays.
    const otherPayee = await verifyPending(account, { ...link, to: agent.address }, restored.tx);
    expect(otherPayee.ok ? "" : otherPayee.problem).toMatch(/does not pay the named payee/);
    await restored.sign({ signers: alice.wallet });
    await restored.submit();
    await waitForTx(provider, restored.txHash);
    //    Once it landed, the same request is out of date: the wallet moved on.
    expect(await verifyPending(account, link, restored.tx)).toMatchObject({ ok: false, stale: true });
    expect(await account.budgetLeft()).toBe(36n * ADA);
    const approved = paymentMessageFromMetadata(await provider.get(`txs/${restored.txHash}/metadata`));
    expect(approved).toEqual({ reference: "INV-202", memo: memo202 });
    //    Once approved and on chain, asking again for INV-202 is a no-op.
    expect(
      await pay({
        account, agent: agent.wallet, to: vendor.address, assets: lovelace(50n),
        reference: "INV-202", memo: memo202, dashboardUrl,
      }),
    ).toEqual({ status: "already_paid", reference: "INV-202", txHash: restored.txHash });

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
    //    The deposit guard is on, so closing takes two transactions.
    expect(await account.depositGuardActive()).toBe(true);
    await expect(account.close(alice.wallet)).rejects.toThrow(/deposit guard/);
    await account.closeAccount(alice.wallet, submit(alice.wallet));
    await expect(account.walletUtxo()).rejects.toThrow(/not found/);
  }, 900_000);
});
