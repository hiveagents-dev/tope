import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../common.js";
import { resolveNetwork, waitForTx } from "../node.js";
import { createAccount, keyHashOf, publishReferenceScripts, type TopePolicy, TopeAccount } from "./account.js";
import { payeeOf } from "./guard.js";
import { buyWithX402 } from "./x402-buy.js";
import { acceptZeroWithdrawals, blockfrostRewardAccount } from "./x402-facilitator.js";
import { meshFacilitatorSigner } from "./x402-mesh.js";
import { demoSeller } from "./x402-seller.js";

// x402 on a local devnet, over real HTTP, with the official packages:
// @x402/express and @x402/core on the seller, @x402/fetch and @x402/core on
// the agent, @x402/cardano's `exact` scheme on both sides.
//
//   1. Out of the box, the Cardano facilitator refuses a payment from a Tope
//      account: it carries the smart wallet's withdraw-0 spenders.
//   2. With `acceptZeroWithdrawals`, the same payment verifies, settles, and
//      the seller answers; the guard and the daily budget ran on it.
//   3. A seller the agent may not pay alone (off the list, over the
//      allowance) gets nothing: Tope refuses before anything is signed.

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

async function listen(app: ReturnType<typeof demoSeller>) {
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const lovelaceAt = async (provider: YaciProvider, address: string) =>
  (await provider.fetchAddressUTxOs(address)).reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );

(canRun ? describe : describe.skip)("Tope pays x402 sellers on a Yaci devnet", () => {
  it("is refused by the default facilitator, settles with zero withdrawals accepted, and never pays off-policy", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const alice = await newWallet(provider, ["10", "1000", "1000"]);
    const agent = await newWallet(provider, ["10", "100"]);
    const vendor = await newWallet(provider, ["5"]);
    const stranger = await newWallet(provider, ["5"]);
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
    const withRefs = await publishReferenceScripts({
      provider,
      network,
      admin: alice.wallet,
      deployment,
      submit: submit(alice.wallet),
    });
    const account = new TopeAccount({ provider, network, deployment: withRefs });
    await submit(alice.wallet)(
      await account.deposit(alice.wallet, [{ unit: "lovelace", quantity: (200n * ADA).toString() }]),
    );

    const signer = meshFacilitatorSigner(provider);
    const buy = (url: string) => buyWithX402({ account, agent: agent.wallet, url });

    // 1. The reference facilitator, as shipped: refused for the withdrawals.
    const plain = await listen(demoSeller({ payTo: vendor.address, priceLovelace: 2n * ADA, signer }));
    try {
      const refused = await buy(`${plain.url}/quote/ada`);
      expect(refused.status).toBe("failed");
      if (refused.status === "failed") {
        expect(refused.httpStatus).toBe(402);
        expect(refused.detail).toMatch(/phase1|withdrawals/);
      }
    } finally {
      await plain.close();
    }
    expect(await account.budgetLeft()).toBe(100n * ADA);

    // 2. Zero withdrawals accepted: verified, settled, served.
    const vendorBefore = await lovelaceAt(provider, vendor.address);
    const fixed = await listen(
      demoSeller({
        payTo: vendor.address,
        priceLovelace: 2n * ADA,
        signer: acceptZeroWithdrawals(signer, { rewardAccount: blockfrostRewardAccount(indexerUrl) }),
      }),
    );
    try {
      const paid = await buy(`${fixed.url}/quote/ada`);
      expect(paid.status).toBe("paid");
      if (paid.status !== "paid") return;
      expect(paid.body).toMatchObject({ symbol: "ADA" });
      expect(paid.txHash).toMatch(/^[0-9a-f]{64}$/);
      await waitForTx(provider, paid.txHash!);
    } finally {
      await fixed.close();
    }
    expect(await lovelaceAt(provider, vendor.address)).toBe(vendorBefore + 2n * ADA);
    expect(await account.budgetLeft()).toBe(98n * ADA);

    // 3. Sellers the agent may not pay alone get nothing, and nothing is signed.
    const offList = await listen(
      demoSeller({ payTo: stranger.address, priceLovelace: 2n * ADA, signer: acceptZeroWithdrawals(signer) }),
    );
    const overAllowance = await listen(
      demoSeller({ payTo: vendor.address, priceLovelace: 25n * ADA, signer: acceptZeroWithdrawals(signer) }),
    );
    try {
      const a = await buy(`${offList.url}/quote/ada`);
      expect(a).toMatchObject({ status: "refused", reason: "the payee is not on the agent's list" });
      const b = await buy(`${overAllowance.url}/quote/ada`);
      expect(b.status).toBe("refused");
      if (b.status === "refused") expect(b.reason).toMatch(/allowance/);
    } finally {
      await offList.close();
      await overAllowance.close();
    }
    expect(await account.budgetLeft()).toBe(98n * ADA);
    expect(await lovelaceAt(provider, stranger.address)).toBe(5n * ADA);
  }, 600_000);
});
