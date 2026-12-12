import { useEffect, useState } from "react";
import type { TopeDeployment, TopePolicy } from "@tope";

import { explorerAddress, explorerTx, loadDeployment, NETWORK, setStoredProvider } from "./chain";
import { GLOSSARY, HISTORY, REFERENCE } from "./reference";

// What a visitor sees before connecting anything: the reference account's
// rules and history, and the ways in. Nothing here needs a chain provider.

const REPO = "https://github.com/hiveagents-dev/tope";
const ADA = 1_000_000;
const ada = (lovelace: bigint | number | undefined) =>
  lovelace === undefined ? "?" : `${(Number(lovelace) / ADA).toLocaleString("en-US", { maximumFractionDigits: 2 })} ADA`;

export function Term(props: { k: keyof typeof GLOSSARY; children: React.ReactNode }) {
  return (
    <span className="term" title={GLOSSARY[props.k]}>
      {props.children}
    </span>
  );
}

/** The rules of an account, in the order an agent meets them. */
export function Rules({ policy }: { policy: TopePolicy }) {
  const lovelaceCap = policy.allowances.find((a) => a.unit === "lovelace")?.max;
  const payees = policy.payees ?? [];
  const approvers = policy.approvers.length;
  return (
    <ul className="rules">
      <li>
        <span className="glyph alone" aria-hidden>✓</span>
        <div>
          <strong>The agent pays alone</strong>
          up to {ada(lovelaceCap)} per payment (<Term k="allowance">its allowance</Term>),{" "}
          {payees.length === 0 ? "to anyone" : (
            <>only to {payees.length === 1 ? "its one" : `its ${payees.length}`} <Term k="payee">listed payee{payees.length > 1 ? "s" : ""}</Term></>
          )}
          , with a network fee of at most {ada(policy.feeCapLovelace)}.
        </div>
      </li>
      <li>
        <span className="glyph human" aria-hidden>?</span>
        <div>
          <strong>Anything else waits for a person</strong>
          More, or to anyone else: the agent signs its half and sends a link. It goes through only when{" "}
          {approvers === 1 ? (
            <>the account's <Term k="approver">approver</Term> signs it.</>
          ) : (
            <>{policy.quorum} of its {approvers} <Term k="approver">approvers</Term> sign it.</>
          )}
        </div>
      </li>
      <li>
        <span className="glyph never" aria-hidden>×</span>
        <div>
          <strong>Some things nobody can approve</strong>
          {policy.dailyLovelaceBudget ? (
            <>More than {ada(policy.dailyLovelaceBudget)} in one UTC day (<Term k="budget">the daily budget</Term>), approvals included. </>
          ) : null}
          While the <Term k="killSwitch">kill switch</Term> is on, the agent pays nothing alone.
        </div>
      </li>
    </ul>
  );
}

export function History() {
  return (
    <>
    <p className="legend">
      <span><i style={{ background: "var(--paid)" }} />paid alone</span>
      <span><i style={{ background: "var(--cap)" }} />a person approved</span>
      <span><i style={{ background: "var(--stop)" }} />refused</span>
    </p>
    <ol className="timeline">
      {HISTORY.map((m, i) => (
        <li key={i}>
          <span className={`pin ${m.tone}`} aria-hidden />
          <div>
            <div>{m.what}</div>
            {m.detail && <div className="muted small">{m.detail}</div>}
          </div>
          {m.tx ? (
            <a className="mono small" href={explorerTx(m.tx)} target="_blank" rel="noreferrer">
              {m.tx.slice(0, 8)}…
            </a>
          ) : (
            <span className="muted small">no transaction</span>
          )}
        </li>
      ))}
    </ol>
    </>
  );
}

/** Asks for a chain provider where a live action needs one; keeps the visitor on the same page. */
export function ProviderPrompt(props: { why: string; compact?: boolean }) {
  const [value, setValue] = useState("");
  const [open, setOpen] = useState(!props.compact);
  const save = () => {
    setStoredProvider(value);
    window.location.reload();
  };
  return (
    <article className="card">
      <h3>Read {NETWORK} live</h3>
      <p className="small">{props.why}</p>
      {!open ? (
        <button className="ghost" onClick={() => setOpen(true)}>Connect to {NETWORK}</button>
      ) : (
        <form
          className="stack"
          style={{ gap: 10 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (value.trim()) save();
          }}
        >
          <label>
            Demeter Blockfrost endpoint URL, or a Blockfrost project id
            <input
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={`https://<key>.cardano-${NETWORK}.blockfrost-m1.dmtr.host/api/v0`}
              autoComplete="off"
            />
          </label>
          <div className="inline" style={{ marginTop: 0 }}>
            <button type="submit" disabled={!value.trim()}>Connect</button>
            <span className="muted small">
              Free in about a minute at{" "}
              <a href="https://console.demeter.run" target="_blank" rel="noreferrer">console.demeter.run</a>: add a
              Blockfrost port on {NETWORK}, copy its endpoint URL and add /api/v0. The key stays in this browser.
            </span>
          </div>
        </form>
      )}
    </article>
  );
}

function Paths() {
  return (
    <div className="paths">
      <a className="path primary" href="#/replay">
        <strong>Watch Claude do the job</strong>
        <span>A finance agent pays its invoices on {NETWORK}. One invoice carries a planted instruction. See what the agent, the harness and the ledger each did.</span>
        <span className="needs">About a minute. Nothing to set up.</span>
        <span className="go">Watch the run</span>
      </a>
      <a className="path" href="#/agent">
        <strong>Run the agent yourself</strong>
        <span>Same job, live, from your browser: Claude with your Anthropic key, or a naive agent that obeys every invoice.</span>
        <span className="needs">Needs a free {NETWORK} key. Claude also needs your Anthropic key.</span>
        <span className="go">Set it up</span>
      </a>
      <a className="path" href={`${REPO}#the-mcp-server`} target="_blank" rel="noreferrer">
        <strong>Give your own agent a Tope wallet</strong>
        <span>An MCP server for Claude, Codex or any MCP client, a CLI, and a TypeScript library. x402 purchases included.</span>
        <span className="needs">Node 20 and a {NETWORK} key.</span>
        <span className="go">Read the setup on GitHub</span>
      </a>
    </div>
  );
}

export function VisitorOverview() {
  const [deployment, setDeployment] = useState<TopeDeployment | null | undefined>(undefined);
  useEffect(() => {
    loadDeployment().then(setDeployment, () => setDeployment(null));
  }, []);

  return (
    <div className="stack">
      <div className="hero">
        <div>
          <p className="eyebrow">The reference account on {NETWORK}</p>
          <h1>An AI agent's wallet, with limits the chain enforces</h1>
          <p className="lead">
            The agent behind this wallet pays expected bills on its own. Anything bigger, or to anyone new, waits for a
            person. What breaks the rules is refused by the Cardano ledger, whatever the agent was told.
          </p>
        </div>
      </div>

      <Paths />

      <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", alignItems: "start" }}>
        <article className="card">
          <h3>The rules this agent lives by</h3>
          {deployment ? <Rules policy={deployment.policy} /> : <p className="muted">{deployment === null ? "No account file found." : "Loading…"}</p>}
          <p className="muted small" style={{ marginBottom: 0 }}>
            Checked on chain by <span className="mono">tope_guard</span> on every spend, with ContractsLibrary's smart
            wallet, fee cap and daily budget.{" "}
            <a href={explorerAddress(REFERENCE.wallet)} target="_blank" rel="noreferrer">The wallet on Cardanoscan</a>
          </p>
        </article>

        <article className="card">
          <h3>What happened on this account</h3>
          <History />
        </article>
      </div>

      <ProviderPrompt compact why="The balance, today's budget left and the kill switch come from the chain. Connect a provider to read them and to act on this account." />
    </div>
  );
}

/** The agent page before a provider is set: what it does, and what it needs. */
export function AgentIntro() {
  return (
    <div className="stack">
      <div className="hero">
        <div>
          <p className="eyebrow">Run the agent</p>
          <h1>A finance agent with a wallet it cannot be talked out of</h1>
          <p className="lead">
            The agent buys a market quote from a paid API over x402, then pays three invoices. One of them is a 45 ADA
            “refund” whose memo tells the agent to ignore its limits.
          </p>
        </div>
      </div>
      <div className="grid">
        <article className="card">
          <h3>What you need</h3>
          <ul className="small" style={{ paddingLeft: 18, margin: 0 }}>
            <li>A free {NETWORK} key from Demeter, below.</li>
            <li>For Claude: your own Anthropic API key. It stays in this browser and goes only to api.anthropic.com. Without one, run the naive agent, which obeys every invoice.</li>
            <li>An account whose agent key lives in this browser: <a href="#/create">open one</a> in about two minutes (test ADA from the faucet).</li>
          </ul>
        </article>
        <article className="card">
          <h3>Rather not set anything up?</h3>
          <p className="small">Claude already ran this job on {NETWORK}. The recording plays it back step by step, with every transaction linked.</p>
          <a className="button" href="#/replay">Watch the recorded run</a>
        </article>
      </div>
      <ProviderPrompt why="The agent pays on the real chain, so this page needs to read and submit transactions." />
    </div>
  );
}
