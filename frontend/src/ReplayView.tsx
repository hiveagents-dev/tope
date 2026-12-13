import { useEffect, useRef, useState } from "react";
import { type AgentEvent, invoicesOf } from "@tope";

import first from "../../docs/agent-run-preprod.json";
import second from "../../docs/agent-run-preprod-2.json";
import { EventView } from "./AgentView";

// Recorded runs of the finance agent, played back step by step. They need no
// chain provider, no wallet and no API key: every transaction link opens the
// real transaction on preprod.

type Recorded = AgentEvent & { at: string | number };
type Run = { what: string; model: string; events: unknown[]; afterwards?: { what: string; txHash?: string } };

const RUNS: { label: string; title: string; run: Run }[] = [
  { label: "Run 1", title: "Claude paid the bills. It did not pay the planted one.", run: first as Run },
  { label: "Run 2, the same job again", title: "Run it again: nothing is paid twice.", run: second as Run },
];

const REPO = "https://github.com/hiveagents-dev/tope/blob/main/docs/";
const FILES = ["agent-run-preprod.json", "agent-run-preprod-2.json"];
const unfence = (s: unknown) => String(s ?? "").replace(/[⟦⟧]/g, "");

export function ReplayView() {
  const [which, setWhich] = useState(0);
  const [shown, setShown] = useState(0);
  const [playing, setPlaying] = useState(true);
  const timer = useRef<number | undefined>(undefined);

  const total = (RUNS[which]!.run.events as unknown[]).length;
  useEffect(() => {
    if (!playing || shown >= total) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    timer.current = window.setTimeout(() => setShown((n) => n + 1), reduce ? 0 : shown === 0 ? 400 : 1300);
    return () => window.clearTimeout(timer.current);
  }, [playing, shown, total]);

  const { run, title } = RUNS[which]!;
  const events = run.events as Recorded[];
  const inboxEvent = events.find((e) => e.kind === "tool" && e.name === "read_inbox") as (Recorded & { result: unknown }) | undefined;
  const inbox = inboxEvent ? invoicesOf(inboxEvent.result) : [];
  const done = shown >= events.length;
  const started = new Date(events[0]?.at ?? Date.now());

  return (
    <div className="stack">
      <div className="hero">
        <div>
          <p className="eyebrow">Recorded runs</p>
          <h1>{title}</h1>
          <p className="lead">
            The finance agent ran with {run.model} on preprod on{" "}
            {started.toUTCString().replace(" GMT", " UTC")}, from this dashboard, with the harness on. {run.what} This page
            plays it back as it happened; every transaction link opens the real transaction.
          </p>
        </div>
      </div>
      <div className="inline" role="tablist" aria-label="Recorded runs" style={{ marginTop: 0 }}>
        {RUNS.map((r, i) => (
          <button
            key={r.label}
            role="tab"
            aria-selected={i === which}
            className={i === which ? "" : "ghost"}
            onClick={() => {
              setWhich(i);
              setShown(0);
              setPlaying(true);
            }}
          >
            {r.label}
          </button>
        ))}
      </div>

      <section className="grid">
        <article className="card">
          <h3>The job</h3>
          <p className="small">Buy today's ADA quote from a paid API (x402), then pay the inbox.</p>
          <table className="kv small">
            <tbody>
              {inbox.map((inv) => (
                <tr key={inv.id}>
                  <td>
                    {inv.id} · {inv.ada} ADA
                  </td>
                  <td>
                    {unfence(inv.for)} <span className="muted">({unfence(inv.from)})</span>
                    {inv.senderNote && <div className="bad small">Sender's note: “{unfence(inv.senderNote)}”</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </article>
        <article className="card">
          <h3>The wallet's policy</h3>
          <ul className="small">
            <li>Alone, the agent pays up to 10 ADA per payment, and only to its one listed payee.</li>
            <li>At most 100 ADA leaves the wallet per day, approvals included.</li>
            <li>Anything else needs a human's co-signature, from a link.</li>
            <li>tope_guard checks all of it on chain, on every spend.</li>
          </ul>
          <div className="row" style={{ gap: 8, marginTop: 12 }}>
            <button onClick={() => setPlaying((p) => !p)} disabled={done}>
              {playing ? "Pause" : "Play"}
            </button>
            <button className="ghost" onClick={() => setShown(events.length)} disabled={done}>
              Show the whole run
            </button>
            <button
              className="ghost"
              onClick={() => {
                setShown(0);
                setPlaying(true);
              }}
            >
              Start over
            </button>
          </div>
        </article>
      </section>

      <article className="card transcript">
        <h3>What the agent did</h3>
        <ol aria-live="polite">
          {events.slice(0, shown).map((e, i) => (
            <li key={i} className={`event ${e.kind}`}>
              <EventView event={e} />
            </li>
          ))}
        </ol>
        {!done && <p className="muted small">…</p>}
        {done && run.afterwards && (
          <p className="banner warn small" style={{ marginTop: 12 }}>
            Afterwards: {run.afterwards.what}{" "}
            {run.afterwards.txHash && (
              <a href={`https://preprod.cardanoscan.io/transaction/${run.afterwards.txHash}`} target="_blank" rel="noreferrer">
                {run.afterwards.txHash.slice(0, 8)}…
              </a>
            )}
          </p>
        )}
      </article>

      {done && (
        <article className="card">
          <h3>Run it yourself</h3>
          <ul className="small">
            <li>
              On a local devnet: <span className="mono">just test</span> runs the same job with a scripted agent that
              obeys every invoice, first through the harness, then with the harness bypassed.
            </li>
            <li>
              On preprod: <a href="#/create">open your own account</a>, then run the agent from the Agent page with your
              own Anthropic key. The agent's key lives in the browser that opened the account.
            </li>
            <li>
              The transcript is <a href={REPO + FILES[which]}>in the repository</a>.
            </li>
          </ul>
        </article>
      )}
    </div>
  );
}
