import {
  forModel,
  isToolError,
  type JsonSchema,
  messagesApiTools,
  runTool,
  type ToolContext,
  type ToolResult,
  type ToolSpec,
} from "./tools.js";

// The agent's harness: the only way the model reaches the money.
//
// Three layers stand between an AI agent and a Tope wallet:
//
//   1. the model, which decides what to do and can be fooled;
//   2. this harness, which gives it tools, checks each payment against the
//      account's policy before signing, turns what the agent may not pay alone
//      into an approval request for people, and reports every attempt as an
//      event (the run's transcript; nothing is kept after the run);
//   3. the ledger: the wallet's scripts (tope_guard, the daily budget, the fee
//      cap) run on every payment, and refuse it whatever layers 1 and 2 did.
//
// The tools themselves are defined once, in tools.ts, and shared with the MCP
// server. This module renders them for the Anthropic Messages API and runs
// the agent loop: a real model (Claude, in the dashboard) or a scripted one
// (the tests and the keyless demo).

export { forModel, type JsonSchema, type ToolSpec };

/** What the tools run with. `bypassHarness` simulates a compromised runtime. */
export type HarnessContext = ToolContext;

/** The tools, in the Messages API shape, rendered from the one registry. */
export const HARNESS_TOOLS: ToolSpec[] = messagesApiTools();

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 400);

/** Run one harness tool. Never throws: failures come back as results. */
export async function runHarnessTool(
  ctx: HarnessContext,
  name: string,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  return runTool(ctx, name, input);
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
      results.push({
        type: "tool_result",
        tool_use_id: call.id,
        content: JSON.stringify(forModel(result)),
        // A malformed call is flagged as an error so the model corrects it; a
        // payment the policy holds or blocks is a normal result, not an error.
        ...(isToolError(result) ? { is_error: true } : {}),
      });
    }
    messages.push({ role: "user", content: results });
  }
  return { messages, events };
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
