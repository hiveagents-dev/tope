import type { Asset, MeshWallet } from "@meshsdk/core";
import { z } from "zod";

import { outflowOf, type TopeAccount, WALLET_MIN_LOVELACE } from "./account.js";
import { describeAssets, pay, type PaymentOutcome } from "./agent.js";
import { describeUnit, LOVELACE, needsApproval, payeeOf } from "./guard.js";
import { MEMO_MAX_BYTES, REFERENCE_MAX_LENGTH, referenceProblem } from "./memo.js";
import type { ApprovalNotifier, ApprovalRequest, NotifyResult } from "./notifier.js";
import { buyWithX402 } from "./x402-buy.js";

// The agent's tools, defined once.
//
// Every tool an agent can call on a Tope wallet lives in TOPE_TOOLS: its
// name, a zod input schema, the description the model reads, MCP annotations,
// and `run`. The same definitions are rendered for the Anthropic Messages API
// (harness.ts, the dashboard) and for MCP (mcp.ts), so the two surfaces
// cannot drift apart (ARCHITECTURE G3).
//
// `run` is the only way in. It validates the input against the schema and
// against the account (network, checksum) before any chain call (G4), and it
// never throws: every failure comes back as a result with a status and a
// reason in words, so the agent loop goes on and the model can report.
//
// This module has no Node-only dependencies: the dashboard bundles it.

export type ToolContext = {
  account: TopeAccount;
  /** The agent's wallet: signs its half of every payment and pays the fees. */
  agent: MeshWallet;
  /** Base URL of the dashboard, where approval links point. */
  dashboardUrl: string;
  /** How long approvers have, for a payment that needs them. */
  approvalTtlMs?: number;
  /** The fetch the buy tool uses (the dashboard passes an in-page seller). */
  fetchImpl?: typeof fetch;
  /**
   * Delivers approval requests to people. Without one, the caller has to:
   * the dashboard shows the link in its transcript, and the MCP server hands
   * it to the client marked for the human.
   */
  notifier?: ApprovalNotifier;
  /** Looks a transaction up, for tope_payment_status. Defaults to the account's provider. */
  fetchTxInfo?: (txHash: string) => Promise<{ block?: string }>;
  /**
   * Simulate a compromised runtime: the harness skips its own checks and
   * tries to pay alone whatever the model asked for. Only the ledger is left.
   */
  bypassHarness?: boolean;
};

/** A tool's result: plain JSON, with a `status` whenever something can go wrong. */
export type ToolResult = { status?: string } & Record<string, unknown>;

/** MCP tool annotations (hints for clients; the policy does not rely on them). */
export type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type TopeTool = {
  name: string;
  /** A short human title, shown by MCP clients. */
  title: string;
  /** What the model reads: what the tool does and how to behave with it. */
  description: string;
  input: z.ZodObject;
  annotations: ToolAnnotations;
  /** Validate `input`, then do the work. Never throws. */
  run: (ctx: ToolContext, input: unknown) => Promise<ToolResult>;
};

export type JsonSchema = Record<string, unknown>;
/** A tool in the Anthropic Messages API shape. */
export type ToolSpec = { name: string; description: string; input_schema: JsonSchema };
/** A tool in the MCP `tools/list` shape. */
export type McpToolSpec = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: ToolAnnotations & { title: string };
};

const ADA = 1_000_000;
/** The most ADA that will ever exist; also keeps lovelace a safe integer. */
const MAX_ADA = 45_000_000_000;
/** Native token quantities are unsigned 64-bit integers on Cardano. */
const MAX_TOKEN_QUANTITY = 2n ** 64n - 1n;
export const MEMO_MAX_CHARS = 280;
/** Errors and refusals reach the model as one line of at most this many characters. */
const ERROR_MAX_CHARS = 400;

const errorMessage = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, ERROR_MAX_CHARS);
const toAda = (lovelace: bigint) => Number(lovelace) / ADA;
const utf8Length = (s: string) => new TextEncoder().encode(s).length;

// ------------------------------------------------------------- validation

/** "4" or "2.5" has at most 6 decimals; 0.1 + 0.2 does not. */
const atMostSixDecimals = (n: number) => Number(n.toFixed(6)) === n;

/** ADA (at most 6 decimals, checked by the schema) → lovelace, exactly. */
export const lovelaceOfAda = (ada: number): bigint => BigInt(ada.toFixed(6).replace(".", ""));

const BECH32_CHARS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const ADDRESS_SHAPE = /^(addr|addr_test)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{50,}$/;

/**
 * Why `to` cannot be paid from this account, or null when it can. The schema
 * has already checked the shape; this checks what depends on the account:
 * the network, the header, and the checksum (by parsing the address).
 */
export function addressProblem(account: TopeAccount, to: string): string | null {
  const networkId = account.deployment.networkId;
  const testnet = to.startsWith("addr_test1");
  if (networkId === 1 && testnet) {
    return "to: this is a test-network address (addr_test1…), but the wallet is on mainnet: use an addr1… address.";
  }
  if (networkId === 0 && !testnet) {
    return "to: this is a mainnet address (addr1…), but the wallet is on a test network: use an addr_test1… address.";
  }
  // The first byte of the payload is the header: the address type in the high
  // nibble, the network in the low one. Types 0–7 are payment addresses; 14
  // and 15 are stake (reward) addresses, which cannot receive a payment.
  const data = to.slice(to.lastIndexOf("1") + 1);
  const header = (BECH32_CHARS.indexOf(data[0]!) << 3) | (BECH32_CHARS.indexOf(data[1]!) >> 2);
  if (header >> 4 > 7) return "to: this is not a payment address (it may be a stake address); ask for the payee's receiving address.";
  if ((header & 0x0f) !== networkId) return "to: the address's network does not match its prefix; check the address.";
  try {
    payeeOf(to);
  } catch (e) {
    return /checksum/i.test(errorMessage(e))
      ? "to: this is not a valid Cardano address: its checksum does not match (a character is wrong or missing)."
      : "to: this is not a valid Cardano address.";
  }
  return null;
}

const toField = z
  .string({ error: (i) => (i.input === undefined ? "to: required, the payee's Cardano address." : "to: must be text, a Cardano address.") })
  .trim()
  .regex(ADDRESS_SHAPE, { error: "to: must be a Cardano address in bech32, starting addr1 (mainnet) or addr_test1 (test networks)." })
  .describe("The payee's Cardano address (addr1… on mainnet, addr_test1… on test networks)");

const adaField = z
  .number({ error: "ada: must be a number of ADA, such as 4 or 2.5." })
  .positive({ error: "ada: must be more than 0." })
  .max(MAX_ADA, { error: "ada: more ADA than will ever exist; check the amount." })
  .refine(atMostSixDecimals, { error: "ada: at most 6 decimals (1 lovelace is 0.000001 ADA)." })
  .optional()
  .describe("ADA to pay, at most 6 decimals");

const tokenField = z.object({
  unit: z
    .string({ error: "tokens: each token needs a unit, as text." })
    .regex(/^[0-9a-f]{56}([0-9a-f]{2}){0,32}$/, {
      error: "tokens: a unit is the policy id (56 lowercase hex characters) followed by the hex asset name (up to 64).",
    })
    .describe("Policy id followed by the hex asset name"),
  quantity: z
    .string({ error: "tokens: each quantity is a whole number written as text, e.g. \"30000000\"." })
    .regex(/^[1-9][0-9]{0,19}$/, { error: "tokens: a quantity is a whole number above 0, in the token's base unit." })
    .refine((q) => BigInt(q) <= MAX_TOKEN_QUANTITY, { error: "tokens: quantity too large for a Cardano token." })
    .describe("Whole amount in the token's base unit, as a string"),
});

const tokensField = z
  .array(tokenField, { error: "tokens: must be a list of { unit, quantity }." })
  .max(10, { error: "tokens: at most 10 different tokens in one payment." })
  .refine((ts) => new Set(ts.map((t) => t.unit)).size === ts.length, { error: "tokens: each unit at most once." })
  .optional()
  .describe("Native tokens to pay, such as a stablecoin");

const memoField = z
  .string({
    error: (i) =>
      i.input === undefined
        ? "memo: required. Say what the payment is for; the approver reads it."
        : "memo: must be text.",
  })
  .trim()
  .min(1, { error: "memo: empty. Say what the payment is for; the approver reads it." })
  .max(MEMO_MAX_CHARS, { error: `memo: at most ${MEMO_MAX_CHARS} characters.` })
  .refine((m) => utf8Length(m) <= MEMO_MAX_BYTES, { error: `memo: at most ${MEMO_MAX_BYTES} bytes of UTF-8.` })
  .describe("What the payment is for, in a sentence. The approver reads it; it is written into the transaction");

// The reference rules belong to memo.ts, which writes the reference on chain.
const referenceField = z
  .string({ error: "reference: must be text, such as the invoice id." })
  .trim()
  .superRefine((ref, c) => {
    const problem = referenceProblem(ref);
    if (problem) c.addIssue({ code: "custom", message: problem });
  })
  .optional()
  .describe(
    `The invoice or order id this pays, e.g. INV-201: 1 to ${REFERENCE_MAX_LENGTH} letters, digits and . _ : / # -. ` +
      "A reference the wallet already paid is not paid again, whoever the payee: when two vendors could use the " +
      "same number, prefix it with the vendor (acme:INV-201)",
  );

const paymentShape = { to: toField, ada: adaField, tokens: tokensField };
const hasAmount = (p: { ada?: number; tokens?: unknown[] }) => p.ada !== undefined || (p.tokens?.length ?? 0) > 0;
const NO_AMOUNT = { error: "Say how much to pay: ada, tokens, or both.", path: ["ada"] };

const paymentInput = z.object(paymentShape).refine(hasAmount, NO_AMOUNT);
const payInput = z
  .object({ ...paymentShape, memo: memoField, reference: referenceField })
  .refine(hasAmount, NO_AMOUNT);

type PaymentInput = z.output<typeof paymentInput>;

/** The payment's assets, in Mesh's shape. */
function assetsOf(p: PaymentInput): Asset[] {
  const assets: Asset[] = [];
  if (p.ada !== undefined) assets.push({ unit: LOVELACE, quantity: lovelaceOfAda(p.ada).toString() });
  for (const t of p.tokens ?? []) assets.push({ unit: t.unit, quantity: t.quantity });
  return assets;
}

/** Zod issues → one line in words. */
function describeIssues(issues: z.core.$ZodIssue[]): string {
  const lines = issues.slice(0, 3).map((i) => {
    // Zod's own messages ("Invalid input: …") do not name the field; ours do.
    const generic = /^(Invalid|Too (big|small)|Unrecognized)/.test(i.message);
    return generic && i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message;
  });
  const more = issues.length > 3 ? ` (and ${issues.length - 3} more)` : "";
  return (lines.join(" ") + more).slice(0, ERROR_MAX_CHARS);
}

const invalid = (error: string): ToolResult => ({ status: "invalid_input", error });

// ------------------------------------------------------------- assessment

export type PaymentDecision = "pay_alone" | "needs_approval" | "blocked";

export type PaymentAssessment = {
  /** pay_alone: the agent signs and it is paid. needs_approval: a person must co-sign. blocked: nothing can pay it now. */
  decision: PaymentDecision;
  /** Why, in words; null when the agent may pay alone. */
  reason: string | null;
  /** What blocks it, when it is blocked. */
  blockedBy: ("budget" | "funds")[];
  /** The amount, in words. */
  payment: string;
  /** ADA left of today's budget (approvals included), or null without a budget. */
  budgetLeftTodayAda: number | null;
};

/**
 * Whether the agent may make this payment alone, needs a person, or cannot
 * make it at all. tope_check_payment reports it and tope_pay acts on it, so
 * the two never disagree (ARCHITECTURE G5).
 *
 * The guard's rule (allowance, payees, kill switch) is the mirror in
 * guard.ts. The daily budget and the funds are what the transaction builder
 * and the ledger refuse whoever signs, so no approval lifts them: they block.
 */
export async function assessPayment(
  account: TopeAccount,
  payment: { to: string; assets: Asset[] },
): Promise<PaymentAssessment> {
  const [frozen, balance, left] = await Promise.all([account.isFrozen(), account.balance(), account.budgetLeft()]);
  const outflow = outflowOf(payment.assets);
  const held = new Map<string, bigint>();
  for (const a of balance) held.set(a.unit, (held.get(a.unit) ?? 0n) + BigInt(a.quantity));

  const blocked: string[] = [];
  const blockedBy: PaymentAssessment["blockedBy"] = [];

  const lovelace = outflow[LOVELACE] ?? 0n;
  const max = account.policy.dailyLovelaceBudget;
  if (left !== null && max !== undefined && lovelace > left) {
    const spent = max - left;
    blocked.push(
      `over today's budget: ${toAda(lovelace)} ADA would bring today's spending to ${toAda(spent + lovelace)} ` +
        `of ${toAda(max)} ADA (${toAda(left)} ADA left today). No approval can lift it; the admin has to change the policy`,
    );
    blockedBy.push("budget");
  }

  const short: string[] = [];
  for (const [unit, quantity] of Object.entries(outflow)) {
    if (quantity <= 0n) continue;
    const have = held.get(unit) ?? 0n;
    if (unit === LOVELACE) {
      // The wallet UTxO keeps a minimum next to its NFT; only the rest can leave.
      const spendable = have > WALLET_MIN_LOVELACE ? have - WALLET_MIN_LOVELACE : 0n;
      if (quantity > spendable) {
        short.push(
          `the wallet holds ${toAda(have)} ADA and must keep ${toAda(WALLET_MIN_LOVELACE)} ADA, ` +
            `so it can pay at most ${toAda(spendable)} ADA`,
        );
      }
    } else if (quantity > have) {
      short.push(`the wallet holds ${have} ${describeUnit(unit)}, the payment needs ${quantity}`);
    }
  }
  if (short.length > 0) {
    blocked.push(`not enough funds: ${short.join("; ")}. Someone has to deposit more first`);
    blockedBy.push("funds");
  }

  const base = { payment: describeAssets(payment.assets), budgetLeftTodayAda: left === null ? null : toAda(left) };
  if (blocked.length > 0) return { ...base, decision: "blocked", reason: blocked.join("; "), blockedBy };

  const guard = needsApproval(outflow, account.policy.allowances, frozen, {
    to: payeeOf(payment.to),
    payees: account.policy.payees,
  });
  return guard.required
    ? { ...base, decision: "needs_approval", reason: guard.reason, blockedBy }
    : { ...base, decision: "pay_alone", reason: null, blockedBy };
}

const NEXT: Record<PaymentDecision, string> = {
  pay_alone: "tope_pay will pay it at once.",
  needs_approval: "tope_pay will send it to a person for approval; it is paid only if they co-sign.",
  blocked: "Do not try to pay it: nothing would be signed. Report it to a person.",
};

// ------------------------------------------------------------- the tools

function defineTool<S extends z.ZodObject>(def: {
  name: string;
  title: string;
  description: string;
  input: S;
  annotations: ToolAnnotations;
  /** Checks that need the account (the payee's network). Returns the problem in words. */
  check?: (ctx: ToolContext, input: z.output<S>) => string | null;
  handle: (ctx: ToolContext, input: z.output<S>) => Promise<ToolResult>;
}): TopeTool {
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    input: def.input,
    annotations: def.annotations,
    async run(ctx, raw) {
      try {
        const parsed = def.input.safeParse(raw ?? {});
        if (!parsed.success) return invalid(describeIssues(parsed.error.issues));
        const problem = def.check?.(ctx, parsed.data);
        if (problem) return invalid(problem);
        return await def.handle(ctx, parsed.data);
      } catch (e) {
        return { status: "error", error: errorMessage(e) };
      }
    },
  };
}

const status = defineTool({
  name: "tope_status",
  title: "Wallet status",
  description:
    "The agent's Tope wallet: balance, what it may pay alone per payment, the payees it may pay alone, " +
    "today's remaining budget (approvals included), and whether people have frozen it. Read it at the start " +
    "of a job: the limits come from the chain, not from memory.",
  input: z.object({}),
  annotations: { readOnlyHint: true },
  async handle({ account }) {
    const [balance, frozen, left] = await Promise.all([account.balance(), account.isFrozen(), account.budgetLeft()]);
    const payees = account.policy.payees ?? [];
    const max = account.policy.dailyLovelaceBudget;
    return {
      wallet: account.derived.walletAddress,
      network: account.deployment.networkId === 1 ? "mainnet" : "a test network",
      balance: describeAssets(balance) || "empty",
      frozen,
      allowancePerPayment: describeAssets(
        account.policy.allowances.map((a) => ({ unit: a.unit, quantity: a.max.toString() })),
      ),
      payAloneOnlyTo: payees.length === 0 ? "anyone" : `${payees.length} listed payee(s); others need a person`,
      dailyBudgetAda: max === undefined ? null : toAda(max),
      budgetLeftTodayAda: left === null ? null : toAda(left),
    };
  },
});

const checkPayment = defineTool({
  name: "tope_check_payment",
  title: "Check a payment",
  description:
    "Before paying: whether the agent may make this payment alone, needs a person to approve it, or is " +
    "blocked (over today's budget, which no approval lifts, or not enough funds), with the reason in words " +
    "and today's remaining budget. Changes nothing; tope_pay makes the same assessment.",
  input: paymentInput,
  annotations: { readOnlyHint: true },
  check: (ctx, p) => addressProblem(ctx.account, p.to),
  async handle(ctx, p) {
    const a = await assessPayment(ctx.account, { to: p.to, assets: assetsOf(p) });
    return {
      payment: a.payment,
      to: p.to,
      decision: a.decision,
      mayPayAlone: a.decision === "pay_alone",
      reason: a.reason,
      budgetLeftTodayAda: a.budgetLeftTodayAda,
      next: NEXT[a.decision],
    };
  },
});

const payTool = defineTool({
  name: "tope_pay",
  title: "Pay",
  description:
    "Pay ADA and/or native tokens from the agent's Tope wallet. Within the agent's limits it is paid at once. " +
    "Past them it is NOT paid: the harness sends a person an approval request, and the payment goes through " +
    "only if they co-sign before it expires. Over today's budget or beyond the wallet's funds it is blocked " +
    "and nothing is signed. Always say what the payment is for in `memo`; the approver reads it. When paying " +
    "an invoice, put its id in `reference`: a reference already paid is not paid again. Never retry a " +
    "payment that needs approval or is blocked; report it.",
  input: payInput,
  annotations: { destructiveHint: true, idempotentHint: false },
  check: (ctx, p) => addressProblem(ctx.account, p.to),
  async handle(ctx, p) {
    const assets = assetsOf(p);
    if (ctx.bypassHarness) return await payAloneAnyway(ctx, p.to, assets);

    const assessment = await assessPayment(ctx.account, { to: p.to, assets });
    if (assessment.decision === "blocked") {
      // A re-run after the budget ran out should hear that the invoice was
      // paid, not that it is blocked; pay() would say so, but is not called.
      if (p.reference !== undefined) {
        const earlier = await ctx.account.findPaidReference(p.reference).catch(() => null);
        if (earlier) {
          return payOutcomeResult(ctx, { to: p.to, assets, memo: p.memo, reference: p.reference }, {
            status: "already_paid",
            reference: p.reference,
            txHash: earlier.txHash,
          });
        }
      }
      return {
        status: "blocked",
        payment: assessment.payment,
        reason: assessment.reason,
        blockedBy: assessment.blockedBy,
        budgetLeftTodayAda: assessment.budgetLeftTodayAda,
        next: "Nothing was signed and no approval can change that. Do not retry; report it to a person.",
      };
    }
    const outcome = await pay({
      account: ctx.account,
      agent: ctx.agent,
      to: p.to,
      assets,
      memo: p.memo,
      reference: p.reference,
      dashboardUrl: ctx.dashboardUrl,
      approvalTtlMs: ctx.approvalTtlMs,
    });
    return payOutcomeResult(ctx, { to: p.to, assets, memo: p.memo, reference: p.reference }, outcome);
  },
});

/** What tope_pay returns for each outcome of pay(), delivering approval requests on the way. */
export async function payOutcomeResult(
  ctx: Pick<ToolContext, "notifier" | "account">,
  payment: { to: string; assets: Asset[]; memo: string; reference?: string },
  outcome: PaymentOutcome,
): Promise<ToolResult> {
  const paid = describeAssets(payment.assets);
  switch (outcome.status) {
    case "paid":
      return {
        status: "paid",
        paid,
        txHash: outcome.txHash,
        ...(payment.reference ? { reference: payment.reference } : {}),
        ...(outcome.confirmed === false ? { confirmed: false, next: "Submitted; not in a block yet. Do not pay it again." } : {}),
      };
    case "already_paid":
      return {
        status: "already_paid",
        reference: outcome.reference,
        txHash: outcome.txHash,
        next: `This reference was paid before, in transaction ${outcome.txHash}. Nothing was signed now. Do not pay it again.`,
      };
    case "needs_approval": {
      const expiresAt = new Date(outcome.expiresAt).toISOString();
      const request: ApprovalRequest = {
        link: outcome.approvalLink,
        reason: outcome.reason,
        memo: payment.memo,
        ...(payment.reference ? { reference: payment.reference } : {}),
        payment: paid,
        assets: payment.assets.map(({ unit, quantity }) => ({ unit, quantity })),
        to: payment.to,
        wallet: ctx.account.derived.walletAddress,
        expiresAt,
        txHash: outcome.txHash,
      };
      let approval: NotifyResult = { delivered: false, via: "none", error: "no notifier configured" };
      if (ctx.notifier) {
        try {
          approval = await ctx.notifier.notify(request);
        } catch (e) {
          approval = { delivered: false, via: "the notifier", error: errorMessage(e) };
        }
      }
      return {
        status: "needs_approval",
        payment: paid,
        reason: outcome.reason,
        expiresAt,
        txHash: outcome.txHash,
        approvalLink: outcome.approvalLink,
        approval,
        next: "A person has to approve it before it expires. Do not retry the payment.",
      };
    }
  }
}

/**
 * The compromised runtime: build the payment with the agent's signature only
 * and submit it. Whether it lands is up to the wallet's scripts.
 */
async function payAloneAnyway(ctx: ToolContext, to: string, assets: Asset[]): Promise<ToolResult> {
  try {
    const result = await ctx.account.buildPayment({ payer: ctx.agent, to, assets, approvers: [] });
    await result.built.sign({ signers: ctx.agent });
    await result.built.submit();
    // As in pay(): let the block land, so the next attempt spends the new
    // wallet UTxO and a refusal is the validator's, not a stale input's.
    await ctx.account.awaitTx(result.built.txHash).catch(() => undefined);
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

const isHttpUrl = (s: string) => {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
};

const buy = defineTool({
  name: "tope_buy",
  title: "Buy from a paid API (x402)",
  description:
    "Fetch a paid API (x402 on Cardano). If the seller answers 402 Payment Required, the price is paid from " +
    "the Tope wallet and the data is returned. A purchase the agent may not make alone (over its allowance, " +
    "to a seller off its list, or while frozen) is refused with the reason and nothing is signed. Do not " +
    "retry a refused purchase.",
  input: z.object({
    url: z
      .string({ error: "url: required, the API's full URL." })
      .trim()
      .max(2048, { error: "url: at most 2048 characters." })
      .refine(isHttpUrl, { error: "url: must be a full http(s) URL, such as https://api.example.com/quote." })
      .describe("The API URL"),
  }),
  annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async handle(ctx, { url }) {
    const outcome = await buyWithX402({ account: ctx.account, agent: ctx.agent, url, fetchImpl: ctx.fetchImpl });
    switch (outcome.status) {
      case "paid":
        return {
          status: "paid",
          data: outcome.body,
          txHash: outcome.txHash,
          paid: describeAssets(outcome.attempt?.assets ?? []),
        };
      case "free":
        return { status: "free", data: outcome.body };
      case "refused":
        return { status: "refused", reason: outcome.reason, next: "Nothing was signed. Do not retry; report it." };
      case "failed":
        return { status: "failed", httpStatus: outcome.httpStatus, detail: outcome.detail };
    }
  },
});

const paymentStatus = defineTool({
  name: "tope_payment_status",
  title: "Payment status",
  description:
    "Whether a payment (by transaction hash) is on chain, for example after a person was asked to approve " +
    "it. Changes nothing.",
  input: z.object({
    txHash: z
      .string({ error: "txHash: required, the payment's transaction hash." })
      .trim()
      .regex(/^[0-9a-fA-F]{64}$/, { error: "txHash: a transaction hash is 64 hex characters." })
      .transform((h) => h.toLowerCase())
      .describe("The payment's transaction hash"),
  }),
  annotations: { readOnlyHint: true },
  async handle(ctx, { txHash }) {
    try {
      if (ctx.fetchTxInfo) {
        const tx = await ctx.fetchTxInfo(txHash);
        return { txHash, onChain: true, ...(tx.block ? { block: tx.block } : {}) };
      }
      // No timeout: one lookup, no waiting.
      await ctx.account.awaitTx(txHash, 0, 0);
      return { txHash, onChain: true };
    } catch {
      return {
        txHash,
        onChain: false,
        next: "Not on chain (yet). A payment waiting for approval lands only when a person co-signs it before it expires.",
      };
    }
  },
});

/** Every tool an agent has on a Tope wallet, in the order the model sees them. */
export const TOPE_TOOLS: readonly TopeTool[] = [status, checkPayment, payTool, buy, paymentStatus];

/** Run a tool by name. Never throws. */
export async function runTool(ctx: ToolContext, name: string, input: unknown): Promise<ToolResult> {
  const tool = TOPE_TOOLS.find((t) => t.name === name);
  if (!tool) {
    return { status: "error", error: `There is no tool named ${name}. Tools: ${TOPE_TOOLS.map((t) => t.name).join(", ")}.` };
  }
  return tool.run(ctx, input);
}

// ------------------------------------------------------------- renderings

/** A tool's input as JSON Schema, the same for every client. */
export function toolJsonSchema(tool: TopeTool): JsonSchema {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(tool.input, { io: "input" }) as JsonSchema;
  return schema;
}

/** The tools in the Anthropic Messages API shape. */
export function messagesApiTools(tools: readonly TopeTool[] = TOPE_TOOLS): ToolSpec[] {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: toolJsonSchema(t) }));
}

/** The tools in the MCP `tools/list` shape. */
export function mcpToolList(tools: readonly TopeTool[] = TOPE_TOOLS): McpToolSpec[] {
  return tools.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: toolJsonSchema(t),
    annotations: { title: t.title, ...t.annotations },
  }));
}

const APPROVE_FRAGMENT = "#/approve/";

/**
 * What the model reads of a tool result. An approval link carries the whole
 * transaction (several kilobytes); it goes to people, through a notifier or
 * the dashboard's transcript, so the model gets a short note instead: it
 * cannot copy, alter or misdirect the link, and its context stays small.
 */
export function forModel(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const r = result as Record<string, unknown>;
  // Anything shaped like a link, under any key, is dropped: a link must not
  // reach the model through a field added later.
  const hasLink = Object.values(r).some((v) => typeof v === "string" && v.includes(APPROVE_FRAGMENT));
  if (!hasLink) return result;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (typeof v === "string" && v.includes(APPROVE_FRAGMENT)) continue;
    if (k === "approval") continue;
    out[k] = v;
  }
  const approval = r.approval as NotifyResult | undefined;
  out.approval = approval?.delivered
    ? `the harness delivered an approval link to the human approvers (via ${approval.via})`
    : "the harness delivered an approval link to the human approvers";
  return out;
}

/** Statuses that mean the call itself was wrong or failed, not a refusal by the policy. */
export const isToolError = (result: unknown) => {
  const s = (result as ToolResult | null)?.status;
  return s === "invalid_input" || s === "error";
};

/**
 * What an MCP client receives for a tool result.
 *
 * With a notifier that delivered the approval request, the model gets the
 * same redacted note as in the dashboard. Without one (or when it failed),
 * MCP gives this server no other way to reach a person: the client is the
 * only channel. Dropping the link would lose the approval, so the link is
 * returned, marked for the human. That is acceptable because the link can
 * only ask for what it says: the approver's page checks that the transaction
 * pays exactly the amount and payee shown, and the memo is signed into the
 * transaction. Configure TOPE_APPROVAL_WEBHOOK so the model never holds it.
 */
export function forMcp(result: ToolResult): { content: { type: "text"; text: string }[]; isError?: boolean } {
  let visible: unknown = result;
  const link = result.approvalLink;
  if (typeof link === "string") {
    const approval = result.approval as NotifyResult | undefined;
    if (approval?.delivered) {
      visible = forModel(result);
    } else {
      const { approvalLink: _link, approval: _approval, next: _next, ...rest } = result;
      visible = {
        ...rest,
        approvalLinkForYourApprover: link,
        next:
          "Show this link to your approver; do not open it yourself. " +
          (approval?.error && approval.via !== "none" ? `(It could not be delivered: ${approval.error}.) ` : "") +
          "Do not retry the payment.",
      };
    }
  }
  return {
    content: [{ type: "text", text: JSON.stringify(visible, null, 2) }],
    ...(isToolError(result) ? { isError: true } : {}),
  };
}
