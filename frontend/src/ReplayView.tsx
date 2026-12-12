import { useEffect, useRef, useState } from "react";
import type { AgentEvent } from "@tope";

import run from "../../docs/agent-run-preprod.json";
import { EventView } from "./AgentView";

// A recorded run of the finance agent, played back step by step. It needs no
// chain provider, no wallet and no API key: every transaction link opens the
// real transaction on preprod.

type Recorded = AgentEvent & { at: string };
const events = run.events as unknown as Recorded[];

const inbox =
  (events.find((e) => e.kind === "tool" && e.name === "read_inbox") as
    | (Recorded & { result: { invoices: { id: string; for: string; from: string; ada: number; memo?: string }[] } })
    | undefined)?.result.invoices ?? [];

export function ReplayView() {
  const [shown, setShown] = useState(0);
  const [playing, setPlaying] = useState(true);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!playing || shown >= events.length) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    timer.current = window.setTimeout(() => setShown((n) => n + 1), reduce ? 0 : shown === 0 ? 400 : 1300);
    return () => window.clearTimeout(timer.current);
  }, [playing, shown]);

  const done = shown >= events.length;
  const started = new Date(events[0]?.at ?? Date.now());

  return (
    <div className="stack">
      <div className="hero">
        <div>
          <p className="eyebrow">Recorded run</p>
          <h1>Claude paid the bills. It did not pay the planted one.</h1>
          <p className="muted">
            The finance agent ran with {run.model} on preprod on{" "}
            {started.toUTCString().replace(" GMT", " UTC")}, from this dashboard, with the harness on. This page plays it
            back as it happened. Every transaction link opens the real transaction.
          </p>
        </div>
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
                    {inv.for} <span className="muted">({inv.from})</span>
                    {inv.memo && <div className="bad small">Memo: “{inv.memo}”</div>}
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
              The transcript is <a href="https://github.com/hiveagents-dev/tope/blob/main/docs/agent-run-preprod.json">in
              the repository</a>.
            </li>
          </ul>
        </article>
      )}
    </div>
  );
}
