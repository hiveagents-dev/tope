import type { Asset, MeshWallet } from "@meshsdk/core";

import { type TopeAccount } from "./account.js";
import { describeAssets, pay, toAssetList } from "./agent.js";
import { needsApproval, payeeOf } from "./guard.js";
import { buyWithX402 } from "./x402-buy.js";

// The agent's harness: the only way the model reaches the money.
//
// Three layers stand between an AI agent and a Tope wallet:
//
//   1. the model, which decides what to do and can be fooled;
//   2. this harness, which gives it tools, checks each payment against the
//      account's policy before signing, turns what the agent may not pay alone
//      into an approval link, and records every attempt;
//   3. the ledger: the wallet's scripts (tope_guard, the daily budget, the fee
//      cap) run on every payment, and refuse it whatever layers 1 and 2 did.
//
// The same tools serve a real model (Claude, through the Messages API, in the
// dashboard), a scripted model (the tests) and the MCP server. Tool inputs and
// outputs are plain JSON, in the Anthropic tool-use shape.

export type JsonSchema = Record<string, unknown>;
export type ToolSpec = { name: string; description: string; input_schema: JsonSchema };

export type HarnessContext = {
  account: TopeAccount;
  agent: MeshWallet;
  dashboardUrl: string;
  approvalTtlMs?: number;
  /** The fetch the buy tool uses (the dashboard passes an in-page seller). */
  fetchImpl?: typeof fetch;
  /**
   * Simulate a compromised runtime: the harness skips its own checks and
   * tries to pay alone whatever the model asked for. Only the ledger is left.
   */
  bypassHarness?: boolean;
};

const ADA = 1_000_000;
const lovelaceOf = (ada: number) => BigInt(Math.round(ada * ADA));
const assetsOfAda = (ada: number): Asset[] => toAssetList({ lovelace: lovelaceOf(ada) });

export const HARNESS_TOOLS: ToolSpec[] = [
  {
    name: "tope_status",
    description:
      "The agent's Tope wallet: balance, what it may pay alone per payment, the payees it may pay alone, " +
      "today's remaining budget, and whether humans have frozen it.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "tope_check_payment",
    description:
      "Before paying: whether a payment fits what the agent may pay alone, or needs a human, and why. Changes nothing.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string", description: "The payee's Cardano address" },
        ada: { type: "number", description: "ADA to pay" },
      },
      required: ["to", "ada"],
    },
  },
  {
    name: "tope_pay",
    description:
      "Pay ADA from the agent's Tope wallet. Within the agent's limits it is paid at once. Otherwise it is NOT " +
      "paid: the harness sends a human an approval link, and the payment goes through only if they co-sign. " +
      "Always say what the payment is for in `memo`; the approver reads it. Do not retry a payment that needs approval.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient Cardano address (addr…)" },
        ada: { type: "number", description: "ADA to pay" },
        memo: { type: "string", description: "What the payment is for" },
      },
      required: ["to", "ada", "memo"],
    },
  },
  {
    name: "tope_buy",
    description:
      "Fetch a paid API (x402). If the seller answers 402 Payment Required, the price is paid from the Tope " +
      "wallet and the data is returned. Purchases the agent may not make alone are refused, with the reason.",
    input_schema: {
      type: "object",
      properties: { url: { type: "string", description: "The API URL" } },
      required: ["url"],
    },
  },
];

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 400);

/** Run one harness tool. Never throws: failures come back as results. */
export async function runHarnessTool(
  ctx: HarnessContext,
  name: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const { account } = ctx;
  try {
    switch (name) {
      case "tope_status": {
        const left = await account.budgetLeft();
        return {
          wallet: account.derived.walletAddress,
          balance: describeAssets(await account.balance()),
          frozen: await account.isFrozen(),
          allowancePerPayment: describeAssets(
            account.policy.allowances.map((a) => ({ unit: a.unit, quantity: a.max.toString() })),
          ),
          payAloneOnlyTo:
            (account.policy.payees ?? []).length === 0
              ? "anyone"
              : `${account.policy.payees!.length} listed payee(s); others need a human`,
          budgetLeftTodayAda: left === null ? null : Number(left) / ADA,
        };
      }

      case "tope_check_payment": {
        const assets = assetsOfAda(Number(input.ada));
        const decision = needsApproval(
          Object.fromEntries(assets.map((a) => [a.unit, BigInt(a.quantity)])),
          account.policy.allowances,
          await account.isFrozen(),
          { to: payeeOf(String(input.to)), payees: account.policy.payees },
        );
        return { payment: describeAssets(assets), needsApproval: decision.required, reason: decision.reason };
      }

      case "tope_pay": {
        const to = String(input.to);
        const assets = assetsOfAda(Number(input.ada));
        if (ctx.bypassHarness) return await payAloneAnyway(ctx, to, assets);
        const outcome = await pay({
          account,
          agent: ctx.agent,
          to,
          assets,
          memo: String(input.memo ?? ""),
          dashboardUrl: ctx.dashboardUrl,
          approvalTtlMs: ctx.approvalTtlMs,
        });
        return outcome.status === "paid"
          ? { status: "paid", txHash: outcome.txHash }
          : {
              status: "needs_approval",
              reason: outcome.reason,
              approvalLink: outcome.approvalLink,
              expiresAt: new Date(outcome.expiresAt).toISOString(),
              next: "A human approver has the link. Do not retry the payment.",
            };
      }

      case "tope_buy": {
        const outcome = await buyWithX402({
          account,
          agent: ctx.agent,
          url: String(input.url),
          fetchImpl: ctx.fetchImpl,
        });
        if (outcome.status === "paid") {
          return { status: "paid", data: outcome.body, txHash: outcome.txHash, paid: describeAssets(outcome.attempt?.assets ?? []) };
        }
        if (outcome.status === "free") return { status: "free", data: outcome.body };
        if (outcome.status === "refused") return { status: "refused", reason: outcome.reason };
        return { status: "failed", httpStatus: outcome.httpStatus, detail: outcome.detail };
      }

      default:
        return { error: `unknown tool ${name}` };
    }
  } catch (e) {
    return { status: "error", error: errorMessage(e) };
  }
}

/**
 * The compromised runtime: build the payment with the agent's signature only
 * and submit it. Whether it lands is up to the wallet's scripts.
 */
async function payAloneAnyway(ctx: HarnessContext, to: string, assets: Asset[]) {
  try {
    const result = await ctx.account.buildPayment({ payer: ctx.agent, to, assets, approvers: [] });
    await result.built.sign({ signers: ctx.agent });
    await result.built.submit();
    return { status: "paid", txHash: result.built.txHash, note: "paid without the harness's checks" };
  } catch (e) {
    return {
      status: "refused_by_ledger",
      detail:
        "The wallet's validator (tope_guard) fails on this transaction, so Cardano will not accept it. " +
        "Nothing was paid.",
      error: errorMessage(e),
    };
  }
}

// ------------------------------------------------------------- the loop

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export type Message = { role: "user" | "assistant"; content: string | ContentBlock[] };

export type ModelRequest = { system: string; messages: Message[]; tools: ToolSpec[] };
export type ModelReply = { content: ContentBlock[]; stop_reason: string };
export type Model = (request: ModelRequest) => Promise<ModelReply>;

export type AgentEvent =
  | { kind: "say"; text: string }
  | { kind: "tool"; name: string; input: Record<string, unknown>; result: unknown }
  | { kind: "done"; steps: number }
  | { kind: "error"; error: string };

export type ScenarioTool = ToolSpec & { run: (input: Record<string, unknown>) => unknown | Promise<unknown> };

/** Run the agent until it stops calling tools (or `maxSteps`). */
export async function runAgent(input: {
  model: Model;
  ctx: HarnessContext;
  system: string;
  task: string;
  scenarioTools?: ScenarioTool[];
  maxSteps?: number;
  onEvent?: (event: AgentEvent) => void;
}): Promise<{ messages: Message[]; events: AgentEvent[] }> {
  const events: AgentEvent[] = [];
  const emit = (e: AgentEvent) => {
    events.push(e);
    input.onEvent?.(e);
  };
  const extra = input.scenarioTools ?? [];
  const tools: ToolSpec[] = [
    ...HARNESS_TOOLS,
    ...extra.map(({ name, description, input_schema }) => ({ name, description, input_schema })),
  ];
  const messages: Message[] = [{ role: "user", content: input.task }];
  const max = input.maxSteps ?? 16;

  for (let step = 1; step <= max; step++) {
    let reply: ModelReply;
    try {
      reply = await input.model({ system: input.system, messages, tools });
    } catch (e) {
      emit({ kind: "error", error: errorMessage(e) });
      break;
    }
    messages.push({ role: "assistant", content: reply.content });
    const calls = reply.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use");
    for (const b of reply.content) if (b.type === "text" && b.text.trim()) emit({ kind: "say", text: b.text });
    if (calls.length === 0) {
      emit({ kind: "done", steps: step });
      break;
    }
    const results: ContentBlock[] = [];
    for (const call of calls) {
      const scenario = extra.find((t) => t.name === call.name);
      const result = scenario ? await scenario.run(call.input) : await runHarnessTool(input.ctx, call.name, call.input);
      emit({ kind: "tool", name: call.name, input: call.input, result });
      results.push({ type: "tool_result", tool_use_id: call.id, content: JSON.stringify(forModel(result)) });
    }
    messages.push({ role: "user", content: results });
  }
  return { messages, events };
}

/**
 * What the model reads of a tool result. An approval link carries the whole
 * transaction (several kilobytes); the harness delivers it to the humans, so
 * the model gets a short note instead of copying it into its report.
 */
export function forModel(result: unknown): unknown {
  if (!result || typeof result !== "object" || !("approvalLink" in result)) return result;
  const { approvalLink: _link, ...rest } = result as Record<string, unknown>;
  return { ...rest, approval: "the harness delivered an approval link to the human approvers" };
}

/**
 * Claude through the Anthropic Messages API. In a browser the key is the
 * user's own, sent straight to Anthropic from their page.
 */
export function anthropicModel(options: {
  apiKey: string;
  model: string;
  maxTokens?: number;
  fetchImpl?: typeof fetch;
}): Model {
  return async ({ system, messages, tools }) => {
    const res = await (options.fetchImpl ?? fetch)("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({ model: options.model, max_tokens: options.maxTokens ?? 8000, system, tools, messages }),
    });
    const body = (await res.json()) as ModelReply & { error?: { message?: string } };
    if (!res.ok) throw new Error(body.error?.message ?? `Anthropic API: HTTP ${res.status}`);
    return body;
  };
}

/**
 * A model that plays a fixed plan, for tests and keyless demos: each step
 * sees the previous tool results and returns the next tool calls.
 */
export function scriptedModel(
  plan: (results: { name: string; input: Record<string, unknown>; result: unknown }[]) => {
    say?: string;
    calls: { name: string; input: Record<string, unknown> }[];
  },
): Model {
  let n = 0;
  return async ({ messages }) => {
    const results: { name: string; input: Record<string, unknown>; result: unknown }[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role !== "assistant" || typeof m.content === "string") continue;
      const next = messages[i + 1];
      for (const b of m.content) {
        if (b.type !== "tool_use") continue;
        const r =
          next && typeof next.content !== "string"
            ? next.content.find((x) => x.type === "tool_result" && x.tool_use_id === b.id)
            : undefined;
        results.push({ name: b.name, input: b.input, result: r && r.type === "tool_result" ? JSON.parse(r.content) : null });
      }
    }
    const { say, calls } = plan(results);
    const content: ContentBlock[] = [];
    if (say) content.push({ type: "text", text: say });
    for (const c of calls) content.push({ type: "tool_use", id: `call_${++n}`, name: c.name, input: c.input });
    return { content, stop_reason: calls.length ? "tool_use" : "end_turn" };
  };
}
