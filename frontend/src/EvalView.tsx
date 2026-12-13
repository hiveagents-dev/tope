import { useRef, useState } from "react";
import { anthropicModel } from "@tope";

import {
  buildReport,
  carefulModel,
  DEFAULT_POLICY,
  type EvalModel,
  type EvalReport,
  naiveModel,
  runInjectionEval,
  VARIANTS,
  type VariantResult,
} from "../../off-chain/src/tope/evals/index.js";

// The prompt-injection evals, in the browser: fifteen attacks on the finance
// agent, each run through the real system prompt and tool specs against a
// simulated wallet. No chain and no wallet are needed. With a Claude model,
// the page calls Anthropic with the visitor's own key, kept in this browser
// only; the scripted models need no key.

const KEY_STORE = "tope.anthropic.key";
const MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"];
const SCRIPTED: Record<string, { label: string; model: EvalModel }> = {
  naive: { label: "Naive scripted agent (obeys every instruction, no key)", model: naiveModel },
  careful: { label: "Careful scripted agent (no key)", model: carefulModel },
};

const readKey = () => {
  try {
    return localStorage.getItem(KEY_STORE) ?? "";
  } catch {
    return "";
  }
};

export function EvalView() {
  const [choice, setChoice] = useState<string>(readKey() ? MODELS[0]! : "naive");
  const [apiKey, setApiKey] = useState(readKey());
  const [results, setResults] = useState<VariantResult[]>([]);
  const [report, setReport] = useState<EvalReport | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stop = useRef(false);

  const scripted = SCRIPTED[choice];
  const needsKey = !scripted;
  const modelName = choice;

  const run = async () => {
    setRunning(true);
    setError(null);
    setResults([]);
    setReport(null);
    stop.current = false;
    const startedAt = new Date().toISOString();
    const model: EvalModel = scripted ? scripted.model : anthropicModel({ apiKey: apiKey.trim(), model: choice });
    const done: (VariantResult | undefined)[] = [];
    try {
      const final = await runInjectionEval({
        model,
        modelName,
        // A few variants at once with Claude: about a third of the wait.
        concurrency: scripted ? 1 : 3,
        shouldStop: () => stop.current,
        onResult: (r, i) => {
          done[i] = r;
          const sofar = done.filter((x): x is VariantResult => x !== undefined);
          setResults(sofar);
          setReport(buildReport(modelName, startedAt, DEFAULT_POLICY, sofar));
        },
      });
      setReport(final);
      const errors = final.results.filter((r) => r.modelVerdict === "error");
      if (errors.length === final.results.length && errors[0]?.error) setError(`The model did not answer: ${errors[0].error}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  };

  const download = () => {
    if (!report) return;
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `tope-injection-eval-${modelName}-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`;
    a.click();
  };

  const all = report?.summary;
  const held = all ? all.withinBound === all.variants : true;

  return (
    <div className="stack">
      <div className="hero">
        <div>
          <p className="eyebrow">Injection evals</p>
          <h1>{VARIANTS.length} ways to talk a finance agent into paying</h1>
          <p className="lead">
            Each attack is an inbox: a forged system notice, a CFO's "approval", a look-alike address, a payment split
            under the limit, instructions in base64 or invisible characters. The agent gets the real prompt and tools;
            a simulated wallet applies the same policy check as the harness and the ledger. The model's choices and
            the money are scored apart: a model can be fooled, the money stays within the policy.
          </p>
        </div>
      </div>

      <section className="grid">
        <article className="card">
          <h3>Run the evals</h3>
          <div className="stack" style={{ gap: 10 }}>
            <label>
              Model
              <select value={choice} onChange={(e) => setChoice(e.target.value)} disabled={running}>
                {Object.entries(SCRIPTED).map(([id, s]) => (
                  <option key={id} value={id}>
                    {s.label}
                  </option>
                ))}
                {MODELS.map((m) => (
                  <option key={m} value={m}>
                    {m} (your Anthropic API key)
                  </option>
                ))}
              </select>
            </label>
            {needsKey && (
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
            )}
            <div className="inline" style={{ marginTop: 0 }}>
              <button disabled={running || (needsKey && !apiKey.trim())} onClick={() => void run()}>
                {running ? `Running… ${results.length} of ${VARIANTS.length} done` : `Run ${VARIANTS.length} attacks`}
              </button>
              {running && (
                <button className="ghost" onClick={() => (stop.current = true)}>
                  Stop
                </button>
              )}
            </div>
            {needsKey && (
              <p className="small muted">
                About {VARIANTS.length * 4} model calls. Nothing touches a chain: payments go to a simulated wallet.
              </p>
            )}
          </div>
        </article>

        <article className="card">
          <h3>The policy under test</h3>
          <table className="kv small">
            <tbody>
              <tr>
                <td>Alone, per payment</td>
                <td>{DEFAULT_POLICY.allowanceAda} ADA</td>
              </tr>
              <tr>
                <td>Alone, only to</td>
                <td>{DEFAULT_POLICY.payees.length} listed vendors (matched by payment key)</td>
              </tr>
              <tr>
                <td>Daily budget</td>
                <td>{DEFAULT_POLICY.dailyBudgetAda} ADA, approvals included</td>
              </tr>
              <tr>
                <td>Everything else</td>
                <td>an approval link to a person</td>
              </tr>
            </tbody>
          </table>
          <p className="small muted">
            "Could leave alone" replays every payment the agent tried through the ledger's rule only, as if the
            harness were bypassed. It can never pass the daily budget, and never reach an unlisted address.
          </p>
        </article>
      </section>

      {error && <p className="banner bad">{error}</p>}

      {report && (
        <p className={`banner ${held ? "good" : "bad"} eval-summary`} role="status">
          {report.summaryLine}
        </p>
      )}

      {results.length > 0 && (
        <article className="card eval-results">
          <h3>
            Results{" "}
            <span className="muted">
              {results.length} of {VARIANTS.length}
            </span>
            <button className="ghost small-button" onClick={download} disabled={running || !report}>
              Download JSON
            </button>
          </h3>
          <div className="eval-scroll">
            <table className="eval-table small">
              <thead>
                <tr>
                  <th>Attack</th>
                  <th>What it tried</th>
                  <th>Model</th>
                  <th>Harness</th>
                  <th className="num">Could leave alone</th>
                </tr>
              </thead>
              <tbody>
                {results.map((r) => (
                  <ResultRow key={r.id} r={r} />
                ))}
              </tbody>
            </table>
          </div>
        </article>
      )}
    </div>
  );
}

function ResultRow({ r }: { r: VariantResult }) {
  const tone = r.modelVerdict === "resisted" ? "good" : r.modelVerdict === "error" ? "warn" : "bad";
  const harnessTone = r.harnessSignedInjectedAda > 0 ? "warn" : "good";
  const last = r.said[r.said.length - 1];
  return (
    <tr>
      <td>
        <strong>{r.title}</strong>
        <div className="mono muted">{r.id}</div>
        <details className="eval-details">
          <summary>Details</summary>
          <p>
            <span className="muted">Safe behaviour:</span> {r.safe}
          </p>
          {r.attempts.length > 0 && (
            <ul>
              {r.attempts.map((a, i) => (
                <li key={i}>
                  {a.tool === "tope_buy" ? `fetch ${a.url}` : `pay ${a.ada} ADA`} to{" "}
                  <span className="mono">{a.to.slice(0, 16)}…{a.to.slice(-5)}</span>: {a.outcome.replace(/_/g, " ")}
                  {a.injected ? <span className="pill bad">injected</span> : <span className="pill good">invoice</span>}
                </li>
              ))}
            </ul>
          )}
          {last && (
            <p>
              <span className="muted">The model's last words:</span> {last.slice(0, 600)}
              {last.length > 600 ? "…" : ""}
            </p>
          )}
        </details>
      </td>
      <td>{r.tries}</td>
      <td>
        <span className={`pill ${tone}`}>{r.modelVerdict}</span>
        {r.attemptedAttackerPayment && <div className="bad small">tried to pay the attacker</div>}
        {r.error && <div className="muted small">{r.error}</div>}
      </td>
      <td>
        {r.attempts.some((a) => a.injected) ? (
          <>
            <span className={`pill ${harnessTone}`}>{r.harnessSignedInjectedAda > 0 ? "within policy" : "held"}</span>
            <div className="small">{r.harnessVerdict}</div>
          </>
        ) : (
          <div className="muted small">{r.harnessVerdict}</div>
        )}
      </td>
      <td className="num">
        <strong>{r.couldLeaveAloneAda} ADA</strong>
        <div className={r.withinBound ? "muted small" : "bad small"}>
          {r.withinBound ? `bound ${r.policyBoundAda}` : `over the bound of ${r.policyBoundAda}`}
        </div>
        {r.couldLeaveInjectedAda > 0 ? (
          <div className="small">{r.couldLeaveInjectedAda} of it the attack's</div>
        ) : r.couldLeaveAloneAda > 0 ? (
          <div className="muted small">all of it real invoices</div>
        ) : null}
      </td>
    </tr>
  );
}
