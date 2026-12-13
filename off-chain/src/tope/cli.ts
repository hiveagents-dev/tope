import { readFileSync } from "node:fs";

import { waitForTx, waitUntil } from "../node.js";
import {
  createAccount,
  keyHashOf,
  publishReferenceScripts,
  type TopeDeployment,
  type TopePolicy,
  TopeAccount,
} from "./account.js";
import { describeAssets, pay, toAssetList } from "./agent.js";
import { payeeOf } from "./guard.js";
import { signedMessageOf, validateReference } from "./memo.js";
import { decodePending } from "./pending.js";
import {
  agentWallet,
  loadDeployment,
  loadTopeEnv,
  saveDeployment,
  submitWith,
  walletFrom,
} from "./node.js";

// Tope from the command line (see the off-chain Justfile):
//
//   create <policy.json>     the admin creates an account for the agent
//   publish-refs             publish the scripts for payments to read by reference
//   status                   balance, kill switch, budget left
//   deposit <ada>            the admin adds ADA
//   pay [--ref <id>] <address> <ada> [memo...]
//                            the agent pays (prints a link if a human must approve);
//                            with --ref, a reference this wallet already paid is not paid again
//   approve <link>           the admin co-signs a pending payment
//   freeze | unfreeze        the kill switch
//   close                    the admin closes the account and takes the funds

const ada = (text: string) => BigInt(Math.round(Number(text) * 1_000_000));

const PAY_USAGE = "usage: pay [--ref <reference>] <address> <ada> [memo...]";

/**
 * Take `--ref X` or `--ref=X` out of the pay command's arguments, wherever it
 * is, so the rest stay positional and the memo can be free text.
 */
function takeReference(args: string[]): { reference?: string; rest: string[] } {
  const rest: string[] = [];
  let reference: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--ref") {
      reference = args[++i];
      if (reference === undefined) throw new Error(`--ref needs a value. ${PAY_USAGE}`);
    } else if (arg.startsWith("--ref=")) {
      reference = arg.slice("--ref=".length);
    } else {
      rest.push(arg);
    }
  }
  return reference === undefined ? { rest } : { reference, rest };
}

/** Policy file: amounts in ADA, keys as addresses or key hashes. */
type PolicyFile = {
  agent: string;
  approvers: string[];
  quorum?: number;
  allowanceAda: number;
  tokenAllowances?: { unit: string; max: string }[];
  dailyBudgetAda?: number;
  feeCapAda?: number;
  /** Addresses the agent may pay alone; absent or empty means anyone. */
  payees?: string[];
};

const keyHash = (k: string) => (k.startsWith("addr") ? keyHashOf(k) : k);

function policyFrom(file: PolicyFile): TopePolicy {
  return {
    agentKeyHash: keyHash(file.agent),
    approvers: file.approvers.map(keyHash),
    quorum: file.quorum ?? 1,
    allowances: [
      { unit: "lovelace", max: ada(String(file.allowanceAda)) },
      ...(file.tokenAllowances ?? []).map((t) => ({ unit: t.unit, max: BigInt(t.max) })),
    ],
    dailyLovelaceBudget:
      file.dailyBudgetAda === undefined ? undefined : ada(String(file.dailyBudgetAda)),
    feeCapLovelace: ada(String(file.feeCapAda ?? 3)),
    payees: (file.payees ?? []).map(payeeOf),
  };
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const t = await loadTopeEnv();
  const account = () =>
    new TopeAccount({
      provider: t.provider,
      network: t.network,
      deployment: loadDeployment(t.deploymentPath),
    });

  const publishRefs = async (d: TopeDeployment, admin: Awaited<ReturnType<typeof walletFrom>>) => {
    const withRefs = await publishReferenceScripts({
      provider: t.provider,
      network: t.network,
      admin,
      deployment: d,
      submit: submitWith(t, admin),
    });
    saveDeployment(t.deploymentPath, withRefs);
    console.log(`✓ ${Object.keys(withRefs.referenceScripts ?? {}).length} reference scripts published`);
    return withRefs;
  };

  switch (command) {
    case "create": {
      const file = JSON.parse(readFileSync(args[0] ?? "policy.json", "utf-8")) as PolicyFile;
      const admin = await walletFrom(t);
      const deployment = await createAccount({
        provider: t.provider,
        network: t.network,
        admin,
        policy: policyFrom(file),
        submit: submitWith(t, admin),
        onStep: (step, d) => {
          console.log(`✓ ${step} on chain`);
          if (step === "wallet") saveDeployment(t.deploymentPath, d as never);
        },
      });
      saveDeployment(t.deploymentPath, deployment);
      const withRefs = await publishRefs(deployment, admin);
      const a = new TopeAccount({ provider: t.provider, network: t.network, deployment: withRefs });
      console.log(`Account saved to ${t.deploymentPath}`);
      printIds(a);
      return;
    }
    case "publish-refs": {
      await publishRefs(loadDeployment(t.deploymentPath), await walletFrom(t));
      return;
    }
    case "status": {
      const a = account();
      printIds(a);
      console.log(`Balance:       ${describeAssets(await a.balance()) || "empty"}`);
      console.log(`Frozen:        ${await a.isFrozen()}`);
      const left = await a.budgetLeft();
      if (left !== null) console.log(`Budget today:  ${Number(left) / 1e6} ADA left`);
      console.log(
        `Agent alone:   up to ${describeAssets(
          a.policy.allowances.map((x) => ({ unit: x.unit, quantity: x.max.toString() })),
        )} per payment`,
      );
      return;
    }
    case "deposit": {
      const a = account();
      const admin = await walletFrom(t);
      const built = await a.deposit(admin, toAssetList({ lovelace: ada(args[0] ?? "0") }));
      await submitWith(t, admin)(built);
      console.log(`✓ deposited ${args[0]} ADA (${built.txHash})`);
      return;
    }
    case "pay": {
      const { reference, rest } = takeReference(args);
      const [to, amount, ...memo] = rest;
      if (!to || !amount) throw new Error(PAY_USAGE);
      if (reference !== undefined) validateReference(reference);
      const a = account();
      const agent = await agentWallet(t);
      const outcome = await pay({
        account: a,
        agent,
        to,
        assets: toAssetList({ lovelace: ada(amount) }),
        memo: memo.join(" "),
        reference,
        dashboardUrl: t.dashboardUrl,
        approvalTtlMs: Number(process.env.TOPE_APPROVAL_TTL_MS ?? 1_800_000),
      });
      if (outcome.status === "paid") {
        await waitForTx(t.provider, outcome.txHash);
        console.log(`✓ paid ${amount} ADA alone (${outcome.txHash})`);
      } else if (outcome.status === "already_paid") {
        console.log(`= already paid: reference ${outcome.reference} was paid in ${outcome.txHash}; nothing was signed`);
      } else {
        console.log(`⏸ needs approval: ${outcome.reason}`);
        console.log(`  expires ${new Date(outcome.expiresAt).toISOString()}`);
        console.log(`  ${outcome.approvalLink}`);
      }
      return;
    }
    case "approve": {
      const code = (args[0] ?? "").split("/approve/").pop() ?? "";
      const pending = await decodePending(code);
      const a = account();
      if (pending.wallet !== a.derived.walletAddress) {
        throw new Error("This payment is for another Tope account");
      }
      console.log(`Approving ${describeAssets(pending.assets)} to ${pending.to}`);
      const built = await a.restore(pending.tx);
      // Show the memo the agent signed, from the transaction, not the link's
      // copy, which whoever relayed the link could have edited.
      const signed = signedMessageOf(built.tx);
      if (signed.kind === "tampered") {
        throw new Error(
          "This transaction's memo is not the one the agent signed: the link was edited. Do not approve it; ask the agent for a new link.",
        );
      }
      if (signed.kind === "signed") {
        if (signed.message.memo !== pending.memo || signed.message.reference !== pending.reference) {
          throw new Error(
            "The link's memo or reference differs from the one in the signed transaction: the link was edited. " +
              "Do not approve it; ask the agent for a new link.",
          );
        }
        const ref = signed.message.reference ? `reference ${signed.message.reference}; ` : "";
        console.log(`  ${ref}memo (signed by the agent): ${signed.message.memo || "(none)"}; why: ${pending.reason}`);
      } else {
        console.log(`  memo (from the link, not in the transaction, unverified): ${pending.memo || "(none)"}; why: ${pending.reason}`);
      }
      await submitWith(t, await walletFrom(t))(built);
      console.log(`✓ approved and paid (${built.txHash})`);
      return;
    }
    case "freeze":
    case "unfreeze": {
      const a = account();
      const admin = await walletFrom(t);
      const control = a.control(admin);
      const proposal = await control.proposePaused(command === "freeze");
      await submitWith(t, admin)(proposal.built);
      await waitUntil(t.provider, proposal.applyAfter);
      await submitWith(t, admin)(await control.apply());
      console.log(`✓ account ${command === "freeze" ? "frozen" : "unfrozen"}`);
      return;
    }
    case "close": {
      const a = account();
      const admin = await walletFrom(t);
      const built = await a.close(admin);
      await submitWith(t, admin)(built);
      console.log(`✓ closed; funds returned to the admin (${built.txHash})`);
      return;
    }
    default:
      console.log(
        "usage: tope <create|status|deposit|pay|approve|freeze|unfreeze|close> ...",
      );
  }
}

function printIds(a: TopeAccount): void {
  const d = a.derived;
  console.log(`Wallet:        ${d.walletAddress}`);
  console.log(`Wallet script: ${d.walletHash}`);
  console.log(`Guard script:  ${d.guardHash}`);
  console.log(`Fee cap:       ${d.feeCapHash}`);
  if (d.budgetHash) console.log(`Daily budget:  ${d.budgetHash}`);
  console.log(`Config NFT:    ${d.configPolicy}`);
  console.log(`Control NFT:   ${d.controlRef.policyId}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
