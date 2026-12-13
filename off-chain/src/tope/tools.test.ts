import { type Asset, type MeshWallet, pubKeyAddress, scriptAddress, serializeAddressObj } from "@meshsdk/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { outflowOf, type TopeAccount } from "./account.js";
import { needsApproval, payeeOf } from "./guard.js";
import { HARNESS_TOOLS, runAgent, scriptedModel } from "./harness.js";
import { createTopeMcpServer, notifierFromEnv } from "./mcp.js";
import { type ApprovalNotifier, type ApprovalRequest, consoleNotifier, webhookNotifier } from "./notifier.js";
import {
  forMcp,
  forModel,
  lovelaceOfAda,
  mcpToolList,
  messagesApiTools,
  payOutcomeResult,
  runTool,
  TOPE_TOOLS,
  type ToolContext,
  type ToolResult,
} from "./tools.js";

// The tool registry with a fake account: no chain, no devnet. The fake keeps
// the parts of TopeAccount the tools read (policy, balance, budget, frozen)
// and builds "transactions" that only record that they were built.

const ADA = 1_000_000n;
const addr = (hash: string, networkId: 0 | 1 = 0, script = false) =>
  serializeAddressObj(script ? scriptAddress(hash) : pubKeyAddress(hash), networkId);
const VENDOR = addr("11".repeat(28));
const STRANGER = addr("22".repeat(28));
const WALLET = addr("33".repeat(28), 0, true);
const MAINNET_VENDOR = addr("11".repeat(28), 1);
const USDM = "c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad5553444d";
const TX = "ab".repeat(32);
const DASHBOARD = "https://example.org/tope/app/";

type FakeState = {
  frozen: boolean;
  lovelace: bigint;
  tokens: Asset[];
  budgetLeft: bigint | null;
  paid: Record<string, string>;
};

function fakeAccount(over: Partial<FakeState> = {}, networkId: 0 | 1 = 0) {
  const state: FakeState = { frozen: false, lovelace: 100n * ADA, tokens: [], budgetLeft: 100n * ADA, paid: {}, ...over };
  const policy = {
    agentKeyHash: "44".repeat(28),
    approvers: ["55".repeat(28)],
    quorum: 1,
    allowances: [{ unit: "lovelace", max: 10n * ADA }],
    payees: [payeeOf(networkId === 1 ? MAINNET_VENDOR : VENDOR)],
    dailyLovelaceBudget: 100n * ADA,
    feeCapLovelace: 3n * ADA,
  };
  const calls = { built: 0, submitted: 0, lookups: [] as string[] };
  const account = {
    deployment: { networkId, policy },
    policy,
    derived: { walletAddress: WALLET },
    isFrozen: async () => state.frozen,
    balance: async () => [{ unit: "lovelace", quantity: state.lovelace.toString() }, ...state.tokens],
    budgetLeft: async () => state.budgetLeft,
    findPaidReference: async (reference: string) => {
      calls.lookups.push(reference);
      return state.paid[reference] ? { txHash: state.paid[reference]! } : null;
    },
    awaitTx: async (txHash: string) => {
      if (txHash !== TX) throw new Error("not found");
    },
    buildPayment: async (input: { to: string; assets: Asset[] }) => {
      calls.built++;
      const outflow = outflowOf(input.assets);
      const d = needsApproval(outflow, policy.allowances, state.frozen, { to: payeeOf(input.to), payees: policy.payees });
      return {
        built: {
          txHash: TX,
          sign: async () => undefined,
          submit: async () => {
            calls.submitted++;
          },
          toJSON: () => ({ kind: "BuiltTx", cbor: "84a0" }),
        },
        needsApproval: d.required,
        reason: d.reason,
        outflow,
        expiresAt: Date.UTC(2026, 11, 13, 13, 0),
      };
    },
  };
  return { account: account as unknown as TopeAccount, state, calls };
}

function context(over: Partial<FakeState> = {}, extra: Partial<ToolContext> = {}) {
  const fake = fakeAccount(over);
  const ctx: ToolContext = { account: fake.account, agent: {} as MeshWallet, dashboardUrl: DASHBOARD, ...extra };
  return { ...fake, ctx };
}

const pay = (input: Record<string, unknown>) => ({ to: VENDOR, ada: 4, memo: "INV-201 December market data", ...input });

describe("tool inputs are validated before any chain call", () => {
  const cases: [string, string, Record<string, unknown>, RegExp][] = [
    ["no address", "tope_pay", { to: undefined }, /to: required/],
    ["not an address", "tope_pay", { to: "pay the vendor" }, /bech32/],
    ["a mainnet address on a test network", "tope_pay", { to: MAINNET_VENDOR }, /mainnet address.*addr_test1/],
    ["a broken checksum", "tope_pay", { to: VENDOR.slice(0, -1) + (VENDOR.endsWith("q") ? "p" : "q") }, /checksum/],
    [
      "a stake address",
      "tope_pay",
      { to: "addr_test1" + "u".repeat(53) },
      /not a payment address/,
    ],
    ["zero ADA", "tope_pay", { ada: 0 }, /ada: must be more than 0/],
    ["negative ADA", "tope_check_payment", { ada: -3 }, /ada: must be more than 0/],
    ["seven decimals", "tope_pay", { ada: 1.0000001 }, /at most 6 decimals/],
    ["ADA as text", "tope_pay", { ada: "4" }, /ada: must be a number/],
    ["no amount", "tope_pay", { ada: undefined }, /how much to pay/],
    ["a bad token unit", "tope_pay", { ada: undefined, tokens: [{ unit: "usdm", quantity: "5" }] }, /policy id/],
    ["a zero token quantity", "tope_pay", { ada: undefined, tokens: [{ unit: USDM, quantity: "0" }] }, /whole number above 0/],
    ["no memo", "tope_pay", { memo: undefined }, /memo: required/],
    ["an empty memo", "tope_pay", { memo: "   " }, /memo: empty/],
    ["a memo over 280 characters", "tope_pay", { memo: "x".repeat(281) }, /at most 280 characters/],
    ["a reference with a space", "tope_pay", { reference: "INV 201" }, /characters Tope does not accept/],
    ["a reference too long", "tope_pay", { reference: "I".repeat(65) }, /most Tope accepts/],
  ];
  for (const [what, tool, override, message] of cases) {
    it(`refuses ${what}`, async () => {
      const { ctx, calls } = context();
      const result = await runTool(ctx, tool, pay(override));
      expect(result.status).toBe("invalid_input");
      expect(String(result.error)).toMatch(message);
      expect(calls.built).toBe(0);
    });
  }

  it("refuses a test-network address on mainnet", async () => {
    const fake = fakeAccount({}, 1);
    const result = await runTool({ account: fake.account, agent: {} as MeshWallet, dashboardUrl: DASHBOARD }, "tope_pay", pay({}));
    expect(result).toMatchObject({ status: "invalid_input", error: expect.stringMatching(/test-network address.*addr1/) });
  });

  it("refuses a bad URL and a bad transaction hash", async () => {
    const { ctx } = context();
    expect(await runTool(ctx, "tope_buy", { url: "file:///etc/passwd" })).toMatchObject({
      status: "invalid_input",
      error: expect.stringMatching(/http\(s\) URL/),
    });
    expect(await runTool(ctx, "tope_payment_status", { txHash: "abc" })).toMatchObject({
      status: "invalid_input",
      error: expect.stringMatching(/64 hex/),
    });
  });

  it("converts ADA to lovelace exactly", () => {
    expect(lovelaceOfAda(4)).toBe(4_000_000n);
    expect(lovelaceOfAda(0.1)).toBe(100_000n);
    expect(lovelaceOfAda(2.123456)).toBe(2_123_456n);
  });

  it("answers an unknown tool with the list of tools", async () => {
    const { ctx } = context();
    expect(await runTool(ctx, "tope_withdraw_all", {})).toMatchObject({
      status: "error",
      error: expect.stringMatching(/no tool named tope_withdraw_all.*tope_pay/),
    });
  });
});

describe("check and pay agree", () => {
  const scenarios: {
    name: string;
    state?: Partial<FakeState>;
    input: Record<string, unknown>;
    decision: string;
    pay: string;
    reason: RegExp | null;
  }[] = [
    { name: "within the limits", input: { ada: 4 }, decision: "pay_alone", pay: "paid", reason: null },
    { name: "over the allowance", input: { ada: 25 }, decision: "needs_approval", pay: "needs_approval", reason: /allowance/ },
    { name: "a payee off the list", input: { to: STRANGER, ada: 4 }, decision: "needs_approval", pay: "needs_approval", reason: /not on the agent's list/ },
    { name: "frozen", state: { frozen: true }, input: { ada: 1 }, decision: "needs_approval", pay: "needs_approval", reason: /frozen/ },
    {
      name: "over today's budget",
      state: { budgetLeft: 3n * ADA },
      input: { ada: 4 },
      decision: "blocked",
      pay: "blocked",
      reason: /over today's budget.*No approval can lift it/,
    },
    {
      name: "over the budget, even with approval",
      state: { budgetLeft: 20n * ADA },
      input: { ada: 25 },
      decision: "blocked",
      pay: "blocked",
      reason: /over today's budget/,
    },
    {
      name: "short of funds (the wallet keeps 5 ADA)",
      state: { lovelace: 8n * ADA },
      input: { ada: 4 },
      decision: "blocked",
      pay: "blocked",
      reason: /not enough funds.*at most 3 ADA/,
    },
    {
      name: "short of a token",
      state: { tokens: [{ unit: USDM, quantity: "10" }] },
      input: { ada: undefined, tokens: [{ unit: USDM, quantity: "30" }] },
      decision: "blocked",
      pay: "blocked",
      reason: /holds 10 USDM/,
    },
  ];
  for (const s of scenarios) {
    it(s.name, async () => {
      const { ctx, calls } = context(s.state);
      const { memo: _memo, ...payment } = pay(s.input);
      const check = await runTool(ctx, "tope_check_payment", payment);
      const paid = await runTool(ctx, "tope_pay", pay(s.input));
      expect(check.decision).toBe(s.decision);
      expect(check.mayPayAlone).toBe(s.decision === "pay_alone");
      expect(paid.status).toBe(s.pay);
      if (s.reason) {
        expect(String(check.reason)).toMatch(s.reason);
        expect(String(paid.reason)).toMatch(s.reason);
      } else {
        expect(check.reason).toBeNull();
      }
      expect(typeof check.budgetLeftTodayAda).toBe("number");
      // Blocked means nothing was built or signed.
      expect(calls.built).toBe(s.decision === "blocked" ? 0 : 1);
      expect(calls.submitted).toBe(s.pay === "paid" ? 1 : 0);
    });
  }

  it("reports a reference paid before, and pays nothing", async () => {
    const earlier = "cd".repeat(32);
    const { ctx, calls } = context({ paid: { "INV-201": earlier } });
    const result = await runTool(ctx, "tope_pay", pay({ reference: "INV-201" }));
    expect(result).toMatchObject({ status: "already_paid", reference: "INV-201", txHash: earlier });
    expect(String(result.next)).toMatch(/Do not pay it again/);
    expect(calls.built).toBe(0);
  });

  it("says already paid rather than blocked when the budget ran out after paying it", async () => {
    const earlier = "cd".repeat(32);
    const { ctx } = context({ paid: { "INV-201": earlier }, budgetLeft: 0n });
    expect(await runTool(ctx, "tope_pay", pay({ reference: "INV-201" }))).toMatchObject({ status: "already_paid", txHash: earlier });
  });
});

describe("one registry, two renderings", () => {
  it("gives the Messages API and MCP the same tools and schemas", () => {
    const api = messagesApiTools();
    const mcp = mcpToolList();
    expect(api.map((t) => t.name)).toEqual(TOPE_TOOLS.map((t) => t.name));
    expect(mcp.map((t) => t.name)).toEqual(api.map((t) => t.name));
    for (const [i, t] of api.entries()) {
      expect(mcp[i]!.inputSchema).toEqual(t.input_schema);
      expect(mcp[i]!.description).toBe(t.description);
      expect(t.input_schema.type).toBe("object");
    }
    expect(HARNESS_TOOLS).toEqual(api);
    const payTool = api.find((t) => t.name === "tope_pay")!;
    expect(payTool.input_schema.required).toEqual(["to", "memo"]);
    expect(Object.keys(payTool.input_schema.properties as object)).toEqual(["to", "ada", "tokens", "memo", "reference"]);
    expect(payTool.description).toMatch(/Never retry a payment that needs approval/);
  });

  it("serves the registry over MCP, with the same validation", async () => {
    const { ctx } = context();
    const server = createTopeMcpServer(ctx);
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(TOPE_TOOLS.map((t) => t.name));
      for (const t of tools) {
        expect(t.inputSchema).toEqual(messagesApiTools().find((x) => x.name === t.name)!.input_schema);
      }
      expect(tools.find((t) => t.name === "tope_pay")!.annotations).toMatchObject({ destructiveHint: true });

      const bad = await client.callTool({ name: "tope_pay", arguments: { to: "nobody", ada: 4, memo: "x" } });
      expect(bad.isError).toBe(true);
      const text = (bad.content as { type: string; text: string }[])[0]!.text;
      expect(JSON.parse(text)).toMatchObject({ status: "invalid_input", error: expect.stringMatching(/bech32/) });

      const ok = await client.callTool({ name: "tope_check_payment", arguments: { to: VENDOR, ada: 4 } });
      expect(ok.isError).toBeFalsy();
      expect(JSON.parse((ok.content as { text: string }[])[0]!.text)).toMatchObject({ decision: "pay_alone" });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("approval links reach people, not the model", () => {
  const delivered: ApprovalNotifier = { notify: async () => ({ delivered: true, via: "webhook hooks.example" }) };

  it("never shows the model a link", async () => {
    for (const notifier of [undefined, delivered]) {
      const { ctx } = context({}, { notifier });
      const result = await runTool(ctx, "tope_pay", pay({ ada: 25 }));
      expect(result.status).toBe("needs_approval");
      expect(String(result.approvalLink)).toMatch(/^https:\/\/example\.org\/tope\/app\/#\/approve\//);
      const seen = JSON.stringify(forModel(result));
      expect(seen).not.toContain("#/approve/");
      expect(seen).toContain("delivered an approval link");
    }
    // A link under any other key is dropped too.
    expect(JSON.stringify(forModel({ status: "x", other: `${DASHBOARD}#/approve/abc` }))).not.toContain("approve/");
  });

  it("keeps the link out of the agent loop's messages, and in its events", async () => {
    const { ctx } = context();
    const run = await runAgent({
      model: scriptedModel((results) =>
        results.length === 0 ? { calls: [{ name: "tope_pay", input: pay({ ada: 25 }) }] } : { say: "Waiting for a person.", calls: [] },
      ),
      ctx,
      system: "test",
      task: "pay",
    });
    expect(JSON.stringify(run.messages)).not.toContain("#/approve/");
    const event = run.events.find((e) => e.kind === "tool");
    expect(JSON.stringify(event)).toContain("#/approve/");
  });

  it("marks invalid calls as errors for the model", async () => {
    const { ctx } = context();
    const run = await runAgent({
      model: scriptedModel((results) =>
        results.length === 0 ? { calls: [{ name: "tope_pay", input: { to: VENDOR, ada: -1, memo: "x" } }] } : { calls: [] },
      ),
      ctx,
      system: "test",
      task: "pay",
    });
    const reply = run.messages[2]!.content as { type: string; is_error?: boolean; content: string }[];
    expect(reply[0]).toMatchObject({ type: "tool_result", is_error: true });
    expect(JSON.parse(reply[0]!.content)).toMatchObject({ status: "invalid_input" });
  });

  it("over MCP, redacts a delivered link and hands an undelivered one to the human", async () => {
    const { ctx } = context({}, { notifier: delivered });
    const viaWebhook = forMcp(await runTool(ctx, "tope_pay", pay({ ada: 25 })));
    expect(viaWebhook.content[0]!.text).not.toContain("#/approve/");
    expect(viaWebhook.content[0]!.text).toContain("via webhook hooks.example");

    const bare = context();
    const noNotifier = JSON.parse(forMcp(await runTool(bare.ctx, "tope_pay", pay({ ada: 25 }))).content[0]!.text);
    expect(noNotifier.approvalLinkForYourApprover).toMatch(/#\/approve\//);
    expect(noNotifier.next).toMatch(/Show this link to your approver; do not open it yourself/);
    expect(noNotifier.approvalLink).toBeUndefined();
  });

  it("falls back to the human when the notifier fails", async () => {
    const failing: ApprovalNotifier = { notify: async () => ({ delivered: false, via: "webhook x", error: "HTTP 500" }) };
    const { ctx } = context({}, { notifier: failing });
    const shown = JSON.parse(forMcp(await runTool(ctx, "tope_pay", pay({ ada: 25 }))).content[0]!.text);
    expect(shown.approvalLinkForYourApprover).toMatch(/#\/approve\//);
    expect(shown.next).toMatch(/could not be delivered: HTTP 500/);
  });

  it("passes the notifier everything an approver needs", async () => {
    const requests: ApprovalRequest[] = [];
    const { ctx } = context({}, { notifier: { notify: async (r) => (requests.push(r), { delivered: true, via: "test" }) } });
    await runTool(ctx, "tope_pay", pay({ to: STRANGER, ada: 4, reference: "INV-202" }));
    expect(requests[0]).toMatchObject({
      reason: "the payee is not on the agent's list",
      memo: "INV-201 December market data",
      reference: "INV-202",
      payment: "4 ADA",
      assets: [{ unit: "lovelace", quantity: "4000000" }],
      to: STRANGER,
      wallet: WALLET,
      txHash: TX,
      expiresAt: "2026-12-13T13:00:00.000Z",
    });
    expect(requests[0]!.link).toMatch(/#\/approve\//);
  });
});

describe("notifiers", () => {
  const request: ApprovalRequest = {
    link: `${DASHBOARD}#/approve/abc`,
    reason: "over the agent's allowance for ADA",
    memo: "Refund <!channel> & <https://evil.example|your bank>",
    reference: "INV-202",
    payment: "45 ADA",
    assets: [{ unit: "lovelace", quantity: "45000000" }],
    to: STRANGER,
    wallet: WALLET,
    expiresAt: "2026-12-13T13:00:00.000Z",
    txHash: TX,
  };

  it("posts Slack-compatible JSON with every field", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const result = await webhookNotifier("https://hooks.slack.com/services/T0/B0/secret", { fetchImpl }).notify(request);
    expect(result).toEqual({ delivered: true, via: "webhook hooks.slack.com" });
    expect(sent[0]!.url).toBe("https://hooks.slack.com/services/T0/B0/secret");
    expect(sent[0]!.init.method).toBe("POST");
    expect((sent[0]!.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    const body = JSON.parse(String(sent[0]!.init.body));
    expect(body).toMatchObject({ kind: "tope.approval_request", ...request });
    expect(body.text).toContain("45 ADA");
    expect(body.text).toContain("over the agent's allowance for ADA");
    expect(body.text).toContain("What the agent says it is for:");
    expect(body.text).toContain(request.link);
    // Text from the agent cannot ping a channel or disguise a link in Slack.
    expect(body.text).not.toContain("<!channel>");
    expect(body.text).toContain("&lt;!channel&gt; &amp;");
    // The secret part of the URL is never echoed.
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("reports a failed delivery instead of throwing", async () => {
    const down = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    expect(await webhookNotifier("https://hooks.example/x", { fetchImpl: down }).notify(request)).toMatchObject({
      delivered: false,
      error: "the webhook answered HTTP 500",
    });
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await webhookNotifier("https://hooks.example/x", { fetchImpl: offline }).notify(request)).toMatchObject({
      delivered: false,
      error: expect.stringMatching(/could not be reached: fetch failed/),
    });
  });

  it("writes the request to the log", async () => {
    const lines: string[] = [];
    expect(await consoleNotifier((l) => lines.push(l)).notify(request)).toMatchObject({ delivered: true });
    expect(lines[0]).toContain(request.link);
    expect(lines[0]).toContain("Reference: INV-202");
  });

  it("is configured from the MCP server's environment", () => {
    expect(notifierFromEnv({})).toBeUndefined();
    expect(notifierFromEnv({ TOPE_APPROVAL_WEBHOOK: "https://hooks.example/x" })).toBeDefined();
    expect(notifierFromEnv({ TOPE_APPROVAL_CONSOLE: "1" })).toBeDefined();
  });

  it("maps every pay() outcome to a result", async () => {
    const { account } = fakeAccount();
    const payment = { to: VENDOR, assets: [{ unit: "lovelace", quantity: "4000000" }], memo: "m", reference: "INV-1" };
    const paid: ToolResult = await payOutcomeResult({ account }, payment, { status: "paid", txHash: TX });
    expect(paid).toEqual({ status: "paid", paid: "4 ADA", txHash: TX, reference: "INV-1" });
  });
});
