import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { TopeAccount } from "./account.js";
import { describeAssets, pay, toAssetList } from "./agent.js";
import { needsApproval, payeeOf } from "./guard.js";
import { runHarnessTool } from "./harness.js";
import { agentWallet, loadDeployment, loadTopeEnv } from "./node.js";

// Tope as an MCP server: any MCP-capable agent (Claude, an OpenAI or a
// LangGraph agent) gets a wallet it can pay from, inside limits the chain
// enforces. The server holds only the agent's key (AGENT_MNEMONIC); the
// account's limits, approvals and kill switch belong to the humans.
//
//   npx tsx src/tope/mcp.ts       (stdio; see `just tope-mcp`)
//
// Client config (Claude Desktop / Claude Code):
//   { "command": "npx", "args": ["tsx", "src/tope/mcp.ts"], "cwd": "<repo>/off-chain" }

const ADA = 1_000_000;

async function main(): Promise<void> {
  const t = await loadTopeEnv();
  const account = new TopeAccount({
    provider: t.provider,
    network: t.network,
    deployment: loadDeployment(t.deploymentPath),
  });
  const agent = await agentWallet(t);
  const approvalTtlMs = Number(process.env.TOPE_APPROVAL_TTL_MS ?? 1_800_000);

  const server = new McpServer({ name: "tope", version: "0.1.0" });

  const amountShape = {
    ada: z.number().nonnegative().optional().describe("ADA to pay"),
    tokens: z
      .array(
        z.object({
          unit: z.string().describe("Policy id followed by the hex asset name"),
          quantity: z.string().regex(/^\d+$/).describe("Integer amount in the token's base unit"),
        }),
      )
      .optional()
      .describe("Native tokens to pay, such as a stablecoin"),
  };
  const assetsOf = (a: { ada?: number; tokens?: { unit: string; quantity: string }[] }) => [
    ...toAssetList({ lovelace: BigInt(Math.round((a.ada ?? 0) * ADA)) }),
    ...(a.tokens ?? []).map((x) => ({ unit: x.unit, quantity: x.quantity })),
  ];
  const text = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  });

  server.registerTool(
    "tope_status",
    {
      title: "Wallet status",
      description:
        "The agent's Tope wallet: balance, what it may pay alone per payment, today's " +
        "remaining budget, and whether humans have frozen it.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      text({
        wallet: account.derived.walletAddress,
        balance: describeAssets(await account.balance()),
        frozen: await account.isFrozen(),
        allowancePerPayment: describeAssets(
          account.policy.allowances.map((a) => ({ unit: a.unit, quantity: a.max.toString() })),
        ),
        budgetLeftTodayAda:
          (await account.budgetLeft()) === null ? null : Number(await account.budgetLeft()) / ADA,
        payAloneOnlyTo:
          (account.policy.payees ?? []).length === 0
            ? "anyone"
            : (account.policy.payees ?? []).map((p) => `${p.kind}:${p.hash}`),
      }),
  );

  server.registerTool(
    "tope_check_payment",
    {
      title: "Check a payment",
      description:
        "Before paying: says whether a payment fits what the agent may pay alone, or needs a " +
        "human to approve it, and why. Changes nothing.",
      inputSchema: {
        ...amountShape,
        to: z.string().optional().describe("The payee's address, to check it against the agent's list"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const assets = assetsOf(args);
      const decision = needsApproval(
        Object.fromEntries(assets.map((a) => [a.unit, BigInt(a.quantity)])),
        account.policy.allowances,
        await account.isFrozen(),
        args.to ? { to: payeeOf(args.to), payees: account.policy.payees } : undefined,
      );
      return text({
        payment: describeAssets(assets),
        needsApproval: decision.required,
        reason: decision.reason,
      });
    },
  );

  server.registerTool(
    "tope_pay",
    {
      title: "Pay",
      description:
        "Pay from the agent's Tope wallet. Within the agent's allowance it is paid at once. " +
        "Past it, or while the wallet is frozen, it is NOT paid: the result has an approval " +
        "link to give to a human, and the payment goes through only if they sign before it " +
        "expires. Always say what the payment is for in `memo`; the approver reads it.",
      inputSchema: {
        to: z.string().startsWith("addr").describe("Recipient Cardano address"),
        ...amountShape,
        memo: z.string().max(280).describe("What the payment is for, for the human approver"),
      },
      annotations: { destructiveHint: true, idempotentHint: false },
    },
    async (args) => {
      try {
        const outcome = await pay({
          account,
          agent,
          to: args.to,
          assets: assetsOf(args),
          memo: args.memo,
          dashboardUrl: t.dashboardUrl,
          approvalTtlMs,
        });
        return text(
          outcome.status === "paid"
            ? { status: "paid", txHash: outcome.txHash }
            : {
                status: "needs_approval",
                reason: outcome.reason,
                expiresAt: new Date(outcome.expiresAt).toISOString(),
                approvalLink: outcome.approvalLink,
                txHash: outcome.txHash,
                next: "Give the approval link to a human approver. Do not retry the payment.",
              },
        );
      } catch (e) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
        };
      }
    },
  );

  server.registerTool(
    "tope_payment_status",
    {
      title: "Payment status",
      description: "Whether a payment (by transaction hash) is on chain, e.g. after an approval.",
      inputSchema: { txHash: z.string().regex(/^[0-9a-f]{64}$/) },
      annotations: { readOnlyHint: true },
    },
    async ({ txHash }) => {
      try {
        const tx = await t.provider.fetchTxInfo(txHash);
        return text({ txHash, onChain: true, block: tx.block });
      } catch {
        return text({ txHash, onChain: false });
      }
    },
  );

  server.registerTool(
    "tope_buy",
    {
      title: "Buy from a paid API (x402)",
      description:
        "Fetch a URL. If the seller answers 402 Payment Required (x402 on Cardano), pay the price from the " +
        "agent's Tope wallet and return the data. A purchase the agent may not make alone (over its " +
        "allowance, to a payee off its list, or while frozen) is refused with the reason; nothing is signed.",
      inputSchema: { url: z.string().url().describe("The API URL") },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ url }) =>
      text(await runHarnessTool({ account, agent, dashboardUrl: t.dashboardUrl, approvalTtlMs }, "tope_buy", { url })),
  );

  await server.connect(new StdioServerTransport());
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
