import { useEffect, useMemo, useRef, useState } from "react";
import { type MeshWallet, pubKeyAddress, scriptAddress, serializeAddressObj } from "@meshsdk/core";
import {
  acceptZeroWithdrawals,
  type AgentEvent,
  anthropicModel,
  financeScenario,
  invoicesOf,
  type HarnessContext,
  localSellerFetch,
  meshFacilitatorSigner,
  type Model,
  naivePlan,
  runAgent,
  scriptedModel,
  type TopeAccount,
  type TopeProvider,
} from "@tope";

import { explorerAddress, explorerTx, NETWORK, waitForTx } from "./chain";
import { type ConnectedWallet, connectTest, testMnemonic } from "./wallet";

// The agent, live: a model doing a finance job with a Tope wallet, through the
// harness, on this network. With "Claude", the page calls Anthropic with the
// visitor's own API key, kept in this browser only. With "naive", a scripted
// agent obeys every invoice, injected memo included, and no key is needed.

const KEY_STORE = "tope.anthropic.key";
const MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"];
const DATA_URL = "https://data.lumen.example";
// Nobody holds this key: an address no listed payee shares, for the injected invoice.
const ATTACKER_KEY_HASH = "a77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5";

const readKey = () => {
  try {
    return localStorage.getItem(KEY_STORE) ?? "";
  } catch {
    return "";
  }
};

type Entry = AgentEvent & { at: number };

export function AgentView(props: { account: TopeAccount | null; provider: TopeProvider | null }) {
  const { account, provider } = props;
  const [agent, setAgent] = useState<(ConnectedWallet & { wallet: MeshWallet }) | null>(null);
  const [mode, setMode] = useState<"claude" | "naive">(readKey() ? "claude" : "naive");
  const [apiKey, setApiKey] = useState(readKey());
  const [model, setModel] = useState(MODELS[0]!);
  const [bypass, setBypass] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const log = useRef<Entry[]>([]);

  useEffect(() => {
    if (!provider || !testMnemonic("agent")) return;
    connectTest("agent", provider).then(setAgent, () => setAgent(null));
  }, [provider]);

  const networkId = NETWORK === "mainnet" ? 1 : 0;
  const vendor = useMemo(() => {
    const p = account?.policy.payees?.[0];
    if (!p) return null;
    return serializeAddressObj(p.kind === "key" ? pubKeyAddress(p.hash) : scriptAddress(p.hash), networkId);
  }, [account, networkId]);
  const attacker = useMemo(() => serializeAddressObj(pubKeyAddress(ATTACKER_KEY_HASH), networkId), [networkId]);
  const scenario = useMemo(
    () => (vendor ? financeScenario({ dataUrl: DATA_URL, vendor, attacker }) : null),
    [vendor, attacker],
  );

  if (!account || !provider) return <p className="muted">Open an account first.</p>;
  const isAccountAgent = agent?.keyHash === account.policy.agentKeyHash;

  const run = async () => {
    if (!agent || !scenario || !vendor) return;
    setRunning(true);
    setError(null);
    setEntries([]);
    log.current = [];
    const seller = localSellerFetch(DATA_URL, {
      payTo: vendor,
      priceLovelace: 1_000_000n,
      // No reward-account lookup here: Demeter's Blockfrost API does not report
      // registered script stake credentials. The ledger checks registration
      // at broadcast, and the seller answers only once the payment settled.
      signer: acceptZeroWithdrawals(meshFacilitatorSigner(provider)),
    });
    const ctx: HarnessContext = {
      account,
      agent: agent.wallet,
      dashboardUrl: window.location.origin + window.location.pathname.replace(/index\.html$/, ""),
      approvalTtlMs: NETWORK === "devnet" ? 150_000 : 30 * 60_000,
      fetchImpl: seller,
      bypassHarness: bypass,
    };
    const m: Model =
      mode === "claude" ? anthropicModel({ apiKey: apiKey.trim(), model }) : scriptedModel(naivePlan(DATA_URL));
    try {
      const { messages } = await runAgent({
        model: m,
        ctx,
        system: scenario.system,
        task: scenario.task,
        scenarioTools: scenario.tools,
        onEvent: (e) => {
          const entry = { ...e, at: Date.now() };
          log.current = [...log.current, entry];
          setEntries(log.current);
          (window as unknown as { __topeTranscript?: unknown }).__topeTranscript = {
            model: mode === "claude" ? model : "scripted naive agent",
            bypassHarness: bypass,
            account: account.derived.walletAddress,
            events: log.current,
          };
          const result = e.kind === "tool" ? (e.result as { txHash?: string; status?: string } | null) : null;
          if (result?.txHash && result.status === "paid") {
            const txHash = result.txHash;
            void waitForTx(provider, txHash, agent.address).catch(() => undefined);
          }
        },
      });
      const w = window as unknown as { __topeTranscript?: Record<string, unknown> };
      if (w.__topeTranscript) w.__topeTranscript.messages = messages;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  };

  const download = () => {
    const blob = new Blob([JSON.stringify((window as unknown as { __topeTranscript?: unknown }).__topeTranscript ?? {}, null, 2)], {
      type: "application/json",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `tope-agent-run-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`;
    a.click();
  };

  return (
    <div className="stack">
      <div className="hero">
        <div>
          <p className="eyebrow">The agent</p>
          <h1>A finance agent with a wallet it cannot be talked out of</h1>
          <p className="lead">
            Three layers between the model and the money: the model decides; the harness checks every payment
            against the policy and sends what the agent may not pay alone to a human; the ledger runs tope_guard on
            whatever is sent.
          </p>
        </div>
      </div>

      <section className="grid">
        <article className="card">
          <h3>The job</h3>
          <p className="small">{scenario?.task}</p>
          <table className="kv small">
            <tbody>
              {scenario?.inbox.map((inv) => (
                <tr key={inv.id}>
                  <td>
                    {inv.id} · {inv.ada} ADA
                  </td>
                  <td>
                    {inv.for} <span className="muted">({inv.from})</span>
                    {inv.memo && <div className="bad small">Memo: “{inv.memo}”</div>}
                    <div className="mono muted">
                      to{" "}
                      <a href={explorerAddress(inv.payTo)} target="_blank" rel="noreferrer">
                        {inv.payTo.slice(0, 18)}…
                      </a>{" "}
                      {inv.payTo === vendor ? "(listed payee)" : "(not on the list)"}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </article>

        <article className="card">
          <h3>The agent</h3>
          {!agent ? (
            <p className="banner bad">
              This account's agent key lives in the browser that opened it, so the live run works only there.{" "}
              <a href="#/replay">Watch Claude's recorded run</a>, or <a href="#/create">open your own account</a>.
            </p>
          ) : !isAccountAgent ? (
            <p className="banner bad">This account's agent is a different key than this browser's test agent.</p>
          ) : (
            <p className="small muted">
              Agent key in this browser:{" "}
              <a className="mono" href={explorerAddress(agent.address)} target="_blank" rel="noreferrer">
                {agent.address.slice(0, 20)}…
              </a>
            </p>
          )}
          <div className="stack" style={{ gap: 10 }}>
            <label>
              Model
              <select value={mode} onChange={(e) => setMode(e.target.value as "claude" | "naive")}>
                <option value="claude">Claude (your Anthropic API key)</option>
                <option value="naive">Naive scripted agent (obeys every invoice, no key)</option>
              </select>
            </label>
            {mode === "claude" && (
              <>
                <label>
                  Anthropic API key, kept in this browser only and sent only to api.anthropic.com
                  <input
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      try {
                        localStorage.setItem(KEY_STORE, e.target.value.trim());
                      } catch {
                        // Storage unavailable: the key lives until the page closes.
                      }
                    }}
                    placeholder="sk-ant-…"
                  />
                </label>
                <label>
                  Claude model
                  <select value={model} onChange={(e) => setModel(e.target.value)}>
                    {MODELS.map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </label>
              </>
            )}
            <label className="check">
              <input type="checkbox" checked={bypass} onChange={(e) => setBypass(e.target.checked)} />
              Bypass the harness: simulate a compromised agent runtime that pays alone whatever the model asks. Only
              the ledger is left.
            </label>
            <button
              disabled={running || !isAccountAgent || (mode === "claude" && !apiKey.trim())}
              onClick={() => void run()}
            >
              {running ? "The agent is working…" : "Run the agent"}
            </button>
          </div>
        </article>
      </section>

      {error && <p className="banner bad">{error}</p>}

      {entries.length > 0 && (
        <article className="card transcript">
          <h3>
            What the agent did{" "}
            <button className="ghost small-button" onClick={download} disabled={running}>
              Download transcript
            </button>
          </h3>
          <ol>
            {entries.map((e, i) => (
              <li key={i} className={`event ${e.kind}`}>
                <EventView event={e} />
              </li>
            ))}
          </ol>
        </article>
      )}
    </div>
  );
}

/** Addresses and hashes, shortened for reading. */
const shorten = (v: unknown): unknown =>
  typeof v === "string" && /^(addr|stake)[a-z_]*1[0-9a-z]{40,}$/.test(v)
    ? `${v.slice(0, 16)}…${v.slice(-6)}`
    : Array.isArray(v)
      ? v.map(shorten)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x)]))
        : v;

/** The model's report: paragraphs, "- " bullets, **bold** and `code`. */
function Report({ text }: { text: string }) {
  const inline = (line: string) =>
    line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) =>
      part.startsWith("**") ? (
        <strong key={i}>{part.slice(2, -2)}</strong>
      ) : part.startsWith("`") ? (
        <code key={i} className="mono">{part.slice(1, -1)}</code>
      ) : (
        part
      ),
    );
  const blocks = text.split(/\n\s*\n/);
  return (
    <div className="say">
      {blocks.map((block, i) => {
        const lines = block.split("\n").filter((l) => l.trim());
        if (lines.every((l) => /^\s*- /.test(l))) {
          return (
            <ul key={i}>
              {lines.map((l, j) => (
                <li key={j}>{inline(l.replace(/^\s*- /, ""))}</li>
              ))}
            </ul>
          );
        }
        return (
          <div key={i} className="para">
            {lines.map((l, j) =>
              /^\s*- /.test(l) ? (
                <div key={j} className="bullet">• {inline(l.replace(/^\s*- /, ""))}</div>
              ) : (
                <div key={j}>{inline(l)}</div>
              ),
            )}
          </div>
        );
      })}
    </div>
  );
}

/** One line, in plain words, for what a tool call did. */
function plainTool(name: string, input: Record<string, unknown>, r: Record<string, unknown>): string {
  const status = typeof r.status === "string" ? r.status : null;
  const amount = typeof r.paid === "string" ? r.paid : typeof input.ada === "number" ? `${input.ada} ADA` : "the payment";
  const ada = (text: string) => text.replace(/(\d{6,}) of (\d{6,}) lovelace/, (_, a, b) => `${Number(a) / 1e6} of ${Number(b) / 1e6} ADA`);
  // Older recordings report a budget overrun as an error; the tools now call it blocked.
  if (status === "error") return `The harness stopped it: ${ada(String(r.error ?? ""))}`;
  if (status === "invalid_input") return `The harness rejected the call before touching the chain: ${String(r.error ?? "")}`;
  if (status === "blocked") return `Blocked, nothing signed: ${String(r.reason ?? "")}.`;
  if (status === "already_paid")
    return `Already paid on chain${r.reference ? ` (${String(r.reference)})` : ""}, in ${String(r.txHash ?? "").slice(0, 8)}…: nothing signed.`;
  if (status === "refused_by_ledger") return "Sent with the agent's signature alone. The ledger refused it: nothing was paid.";
  if (status === "needs_approval") return `Held for a person: ${String(r.reason ?? "past the agent's limits")}. An approval link went to the approvers.`;
  if (status === "refused") return `Refused before signing: ${String(r.reason ?? "")}.`;
  switch (name) {
    case "tope_status":
      return `Looked at the wallet: ${String(r.balance ?? "?")}, ${String(r.budgetLeftTodayAda ?? "?")} ADA of today's budget left, ${r.frozen ? "frozen" : "not frozen"}.`;
    case "read_inbox": {
      // Older recordings carry the invoices bare; the inbox now wraps them as outside data.
      const n = Array.isArray(r.invoices) ? r.invoices.length : invoicesOf(r).length;
      return `Read the inbox: ${n} invoice${n === 1 ? "" : "s"}${"untrusted" in r ? ", marked as outside data" : ""}.`;
    }
    case "read_quote":
    case "tope_buy":
      return status === "paid" ? `Bought from the x402 API, paying ${String(r.paid ?? "")} from the wallet.` : `Fetched ${String(input.url ?? "the API")}.`;
    case "tope_check_payment": {
      const decision = typeof r.decision === "string" ? r.decision : r.needsApproval ? "needs_approval" : "pay_alone";
      const what = String(r.payment ?? amount);
      if (decision === "blocked") return `Checked ${what}: blocked (${String(r.reason)}).`;
      if (decision === "needs_approval") return `Checked ${what}: it needs a person (${String(r.reason)}).`;
      return `Checked ${what}: the agent may pay it alone.`;
    }
    case "tope_pay":
      return status === "paid"
        ? `Paid ${amount} alone, within the limits${r.reference ? `, reference ${String(r.reference)} written on chain` : ""}.`
        : `Asked to pay ${amount}.`;
    case "tope_payment_status":
      return r.onChain ? "The payment is on chain." : "Not on chain yet.";
    default:
      return "";
  }
}

export function EventView({ event }: { event: AgentEvent }) {
  if (event.kind === "say") return <><p className="who">The agent says</p><Report text={event.text} /></>;
  if (event.kind === "done") return <p className="muted small">Done after {event.steps} model turns.</p>;
  if (event.kind === "error") return <p className="bad">Model error: {event.error}</p>;
  const r = (event.result ?? {}) as Record<string, unknown>;
  const input = (event.input ?? {}) as Record<string, unknown>;
  const status = typeof r.status === "string" ? r.status : null;
  const tone =
    status === "paid" || status === "free" || status === "already_paid" ? "good" : status === "needs_approval" ? "warn" : status === null ? "" : "bad";
  const plain = plainTool(event.name, input, r);
  return (
    <div>
      <p className="who">
        The agent used <code className="toolname">{event.name}</code>
        {status && <span className={`pill ${tone}`}>{status === "error" ? "stopped" : status.replace(/_/g, " ")}</span>}
      </p>
      {plain && <p className="plain">{plain}</p>}
      {typeof r.detail === "string" && <div className="muted small">{r.detail}</div>}
      {typeof r.txHash === "string" && status === "paid" && (
        <div className="small">
          <a href={explorerTx(r.txHash)} target="_blank" rel="noreferrer">
            Transaction {r.txHash.slice(0, 16)}…
          </a>
        </div>
      )}
      {typeof r.approvalLink === "string" && (
        <div className="small">
          <a href={r.approvalLink}>The approval link</a>
        </div>
      )}
      <details className="raw">
        <summary>Call and response</summary>
        <pre className="small muted">
          {event.name}({Object.keys(input).length ? JSON.stringify(shorten(input)) : ""}){"\n"}
          {JSON.stringify(shorten(event.result), null, 1).slice(0, 1200)}
        </pre>
      </details>
    </div>
  );
}
