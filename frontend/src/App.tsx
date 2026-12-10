import { useCallback, useEffect, useMemo, useState } from "react";
import type { Asset, BuiltTx, NetworkInput } from "@meshsdk/core";
import {
  createAccount,
  decodePending,
  describeAssets,
  describeUnit,
  keyHashOf,
  parseDeployment,
  type PendingPayment,
  publishReferenceScripts,
  stringifyDeployment,
  TopeAccount,
  type TopeDeployment,
  type TopePolicy,
  type TopeProvider,
} from "@tope";

import {
  createProvider,
  explorerAddress,
  explorerTx,
  loadDeployment,
  NETWORK,
  rememberDeployment,
  resolveNetwork,
  waitForTx,
} from "./chain";
import {
  type ConnectedWallet,
  connectCip30,
  connectMnemonic,
  installedWallets,
} from "./wallet";

const ADA = 1_000_000;
const networkId = NETWORK === "mainnet" ? 1 : 0;

function useHashRoute(): string {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const on = () => setHash(window.location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash.replace(/^#/, "") || "/";
}

const short = (s: string, n = 8) => (s.length > 2 * n + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s);
const adaOf = (lovelace: bigint | number) => `${(Number(lovelace) / ADA).toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`;

let sharedProvider: TopeProvider | null = null;

async function signSubmitWait(built: BuiltTx, wallet: ConnectedWallet): Promise<string> {
  await built.sign({ signers: wallet.wallet as never });
  await built.submit();
  await waitForTx(sharedProvider!, built.txHash);
  return built.txHash;
}

// ------------------------------------------------------------------ the app

export function App() {
  const route = useHashRoute();
  const provider = useMemo<TopeProvider | null>(() => {
    try {
      sharedProvider = createProvider();
      return sharedProvider;
    } catch {
      return null;
    }
  }, []);
  const [network, setNetwork] = useState<NetworkInput | null>(null);
  const [deployment, setDeployment] = useState<TopeDeployment | null | undefined>(undefined);
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  useEffect(() => {
    if (!provider) {
      setFatal("Set VITE_BLOCKFROST_URL in frontend/.env to reach the chain (see .env.example).");
      return;
    }
    resolveNetwork(provider).then(setNetwork, (e) => setFatal(String(e?.message ?? e)));
    loadDeployment().then(setDeployment);
  }, [provider]);

  const account = useMemo(
    () => (provider && network && deployment ? new TopeAccount({ provider, network, deployment }) : null),
    [provider, network, deployment],
  );

  const useAccount = (d: TopeDeployment | null) => {
    rememberDeployment(d ? stringifyDeployment(d) : null);
    setDeployment(d);
  };

  return (
    <div className="shell">
      <header className="top">
        <a href="#/" className="brand">
          <span className="mark" aria-hidden>
            <span />
            <span />
          </span>
          Tope
        </a>
        <span className="net">{NETWORK}</span>
        <nav>
          <a href="#/" className={route === "/" ? "on" : ""}>Account</a>
          <a href="#/create" className={route === "/create" ? "on" : ""}>New account</a>
        </nav>
        <WalletButton wallet={wallet} onWallet={setWallet} provider={provider} />
      </header>

      <main>
        {fatal && <p className="banner bad">{fatal}</p>}
        {route.startsWith("/approve/") ? (
          <ApproveView code={route.slice("/approve/".length)} account={account} wallet={wallet} />
        ) : route === "/create" ? (
          <CreateView
            provider={provider}
            network={network}
            wallet={wallet}
            onCreated={(d) => {
              useAccount(d);
              window.location.hash = "#/";
            }}
          />
        ) : deployment === undefined ? (
          <p className="muted">Loading…</p>
        ) : account ? (
          <AccountView account={account} wallet={wallet} onForget={() => useAccount(null)} />
        ) : (
          <OpenAccount onOpen={useAccount} />
        )}
      </main>

      <footer>
        Tope keeps an AI agent's spending inside limits the Cardano ledger enforces. Built with{" "}
        <a href="https://github.com/input-output-hk/cardano-init">cardano-init</a> and{" "}
        <a href="https://github.com/input-output-hk/contracts-library">ContractsLibrary</a>.
      </footer>
    </div>
  );
}

// ---------------------------------------------------------------- wallet

function WalletButton(props: {
  wallet: ConnectedWallet | null;
  onWallet: (w: ConnectedWallet | null) => void;
  provider: TopeProvider | null;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mnemonic, setMnemonic] = useState("");
  const wallets = installedWallets();

  if (props.wallet) {
    return (
      <button className="ghost" onClick={() => props.onWallet(null)} title={props.wallet.address}>
        {props.wallet.name} · {short(props.wallet.address, 6)}
      </button>
    );
  }
  return (
    <div className="wallet-menu">
      <button onClick={() => setOpen(!open)}>Connect wallet</button>
      {open && (
        <div className="menu">
          {wallets.length === 0 && NETWORK !== "devnet" && (
            <p className="muted">No Cardano wallet found. Install Lace or Eternl.</p>
          )}
          {wallets.map((w) => (
            <button
              key={w.id}
              className="ghost row"
              onClick={async () => {
                setError(null);
                try {
                  props.onWallet(await connectCip30(w.id, networkId));
                  setOpen(false);
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              <img src={w.icon} alt="" width={18} height={18} /> {w.name}
            </button>
          ))}
          {NETWORK === "devnet" && props.provider && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  props.onWallet(await connectMnemonic(mnemonic, props.provider!));
                  setOpen(false);
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              <label className="muted">Devnet wallet (mnemonic)</label>
              <textarea value={mnemonic} onChange={(e) => setMnemonic(e.target.value)} rows={3} />
              <button type="submit">Use it</button>
            </form>
          )}
          {error && <p className="bad">{error}</p>}
        </div>
      )}
    </div>
  );
}

// --------------------------------------------------------------- account

type Snapshot = {
  balance: Asset[];
  frozen: boolean;
  budgetLeft: bigint | null;
};

function AccountView(props: { account: TopeAccount; wallet: ConnectedWallet | null; onForget: () => void }) {
  const { account, wallet } = props;
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<{ label: string; tx: string } | null>(null);
  const [depositAda, setDepositAda] = useState("50");

  const refresh = useCallback(async () => {
    try {
      const [balance, frozen, budgetLeft] = await Promise.all([
        account.balance(),
        account.isFrozen(),
        account.budgetLeft(),
      ]);
      setSnap({ balance, frozen, budgetLeft });
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [account]);

  useEffect(() => {
    void refresh();
    const id = setInterval(refresh, 20_000);
    return () => clearInterval(id);
  }, [refresh]);

  const policy = account.policy;
  const isAdmin = wallet?.keyHash === account.deployment.adminKeyHash;
  const isApprover = wallet ? policy.approvers.includes(wallet.keyHash) : false;

  const run = async (label: string, fn: () => Promise<string>) => {
    setBusy(label);
    setError(null);
    setDone(null);
    try {
      const tx = await fn();
      setDone({ label, tx });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const toggleFreeze = (freeze: boolean) =>
    run(freeze ? "Account frozen" : "Account unfrozen", async () => {
      const control = account.control(wallet!.wallet);
      const proposal = await control.proposePaused(freeze);
      await signSubmitWait(proposal.built, wallet!);
      // applyDelay is 0: the change can be applied as soon as the proposal's
      // validity window has closed.
      setBusy("Waiting for the proposal window to close");
      await account.waitForChainTime(proposal.applyAfter);
      setBusy("Sign the second transaction");
      return signSubmitWait(await control.apply(), wallet!);
    });

  const daily = policy.dailyLovelaceBudget;
  const spentShare = daily && snap?.budgetLeft !== null && snap?.budgetLeft !== undefined
    ? 1 - Number(snap.budgetLeft) / Number(daily)
    : 0;

  return (
    <section className="stack">
      <div className="hero">
        <div>
          <p className="eyebrow">Agent wallet</p>
          <h1>{snap ? describeAssets(snap.balance) || "Empty" : "…"}</h1>
          <a className="mono muted" href={explorerAddress(account.derived.walletAddress)} target="_blank" rel="noreferrer">
            {short(account.derived.walletAddress, 14)}
          </a>
        </div>
        <div className={`status ${snap?.frozen ? "frozen" : "live"}`}>
          <span className="dot" />
          {snap ? (snap.frozen ? "Frozen: the agent cannot pay alone" : "Live: the agent pays within limits") : "…"}
        </div>
      </div>

      {error && <p className="banner bad">{error}</p>}
      {done && (
        <p className="banner good">
          {done.label}. <a href={explorerTx(done.tx)} target="_blank" rel="noreferrer">View transaction</a>
        </p>
      )}

      <div className="grid">
        <article className="card">
          <h3>Alone, per payment</h3>
          <ul className="limits">
            {policy.allowances.map((a) => (
              <li key={a.unit}>
                <strong>{a.unit === "lovelace" ? adaOf(a.max) : `${a.max} ${describeUnit(a.unit)}`}</strong>
              </li>
            ))}
            <li className="muted">Anything else, or more, needs {policy.quorum} approver{policy.quorum > 1 ? "s" : ""}.</li>
          </ul>
        </article>

        <article className="card">
          <h3>Daily budget</h3>
          {daily ? (
            <>
              <p className="big">{snap?.budgetLeft != null ? adaOf(snap.budgetLeft) : "…"} <span className="muted">left of {adaOf(daily)}</span></p>
              <div className="bar"><span style={{ width: `${Math.min(100, Math.max(0, spentShare * 100))}%` }} /></div>
              <p className="muted small">A hard cap: approvals do not lift it. Resets at 00:00 UTC.</p>
            </>
          ) : (
            <p className="muted">No daily cap.</p>
          )}
        </article>

        <article className="card">
          <h3>Kill switch</h3>
          <p className="muted small">
            Freezing stops the agent from moving anything alone. Approvers can still pay. It takes two
            transactions, both signed by the account's admin.
          </p>
          {isAdmin ? (
            snap?.frozen ? (
              <button disabled={!!busy} onClick={() => toggleFreeze(false)}>
                {busy ? busy + "…" : "Unfreeze the agent"}
              </button>
            ) : (
              <button className="danger" disabled={!!busy} onClick={() => toggleFreeze(true)}>
                {busy ? busy + "…" : "Freeze the agent"}
              </button>
            )
          ) : (
            <p className="muted small">Connect the admin wallet to use it.</p>
          )}
        </article>

        <article className="card">
          <h3>Add funds</h3>
          <div className="inline">
            <input value={depositAda} onChange={(e) => setDepositAda(e.target.value)} inputMode="decimal" />
            <span className="muted">ADA</span>
            <button
              disabled={!wallet || !!busy}
              onClick={() =>
                run("Deposited", async () =>
                  signSubmitWait(
                    await account.deposit(wallet!.wallet, [
                      { unit: "lovelace", quantity: String(Math.round(Number(depositAda) * ADA)) },
                    ]),
                    wallet!,
                  ),
                )
              }
            >
              Deposit
            </button>
          </div>
          {!wallet && <p className="muted small">Connect a wallet to deposit.</p>}
        </article>
      </div>

      <article className="card">
        <h3>Who can do what</h3>
        <table>
          <tbody>
            <tr>
              <td>Agent</td>
              <td className="mono">{short(policy.agentKeyHash, 10)}</td>
              <td>pays within the limits above, alone</td>
            </tr>
            {policy.approvers.map((a) => (
              <tr key={a}>
                <td>Approver{wallet?.keyHash === a ? " (you)" : ""}</td>
                <td className="mono">{short(a, 10)}</td>
                <td>co-signs payments past the limits</td>
              </tr>
            ))}
            <tr>
              <td>Admin{isAdmin ? " (you)" : ""}</td>
              <td className="mono">{short(account.deployment.adminKeyHash, 10)}</td>
              <td>freezes, changes the floor, closes the account</td>
            </tr>
          </tbody>
        </table>
        {isApprover && <p className="muted small">Payments waiting for you arrive as links from the agent.</p>}
      </article>

      <details className="card">
        <summary>On-chain identifiers</summary>
        <table className="ids">
          <tbody>
            <tr><td>Smart wallet (ContractsLibrary)</td><td className="mono">{account.derived.walletHash}</td></tr>
            <tr><td>Tope guard</td><td className="mono">{account.derived.guardHash}</td></tr>
            <tr><td>Fee cap (ContractsLibrary)</td><td className="mono">{account.derived.feeCapHash}</td></tr>
            {account.derived.budgetHash && (
              <tr><td>Daily budget (ContractsLibrary)</td><td className="mono">{account.derived.budgetHash}</td></tr>
            )}
            <tr><td>Floor settings NFT</td><td className="mono">{account.derived.configPolicy}</td></tr>
            <tr><td>Kill switch settings NFT</td><td className="mono">{account.derived.controlRef.policyId}</td></tr>
          </tbody>
        </table>
        <div className="inline">
          <button
            className="ghost"
            onClick={() => {
              const blob = new Blob([stringifyDeployment(account.deployment)], { type: "application/json" });
              const a = document.createElement("a");
              a.href = URL.createObjectURL(blob);
              a.download = "tope.json";
              a.click();
            }}
          >
            Download account file
          </button>
          <button className="ghost" onClick={props.onForget}>Open another account</button>
          {isAdmin && (
            <button
              className="ghost danger-text"
              disabled={!!busy}
              onClick={() => {
                if (!confirm("Close the account? Every asset goes back to the admin wallet and the agent loses access.")) return;
                void run("Account closed", async () => signSubmitWait(await account.close(wallet!.wallet), wallet!));
              }}
            >
              Close account
            </button>
          )}
        </div>
      </details>
    </section>
  );
}

function OpenAccount(props: { onOpen: (d: TopeDeployment) => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <section className="stack narrow">
      <h1>Open an account</h1>
      <p className="muted">
        Paste the account file (<span className="mono">tope.preprod.json</span>) or{" "}
        <a href="#/create">create a new account</a>.
      </p>
      <textarea rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder='{"version": 1, …}' />
      <button
        onClick={() => {
          try {
            props.onOpen(parseDeployment(text));
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      >
        Open
      </button>
      {error && <p className="bad">{error}</p>}
    </section>
  );
}

// --------------------------------------------------------------- approve

function ApproveView(props: { code: string; account: TopeAccount | null; wallet: ConnectedWallet | null }) {
  const { account, wallet } = props;
  const [pending, setPending] = useState<PendingPayment | null>(null);
  const [built, setBuilt] = useState<BuiltTx | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [paid, setPaid] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    decodePending(props.code).then(setPending, () => setProblem("This approval link is broken or incomplete."));
  }, [props.code]);

  useEffect(() => {
    if (!pending || !account) return;
    if (pending.wallet !== account.derived.walletAddress) {
      setProblem("This payment is for a different Tope account than the one open here.");
      return;
    }
    account.restore(pending.tx).then(
      (b) => {
        // Check the transaction itself, not the link's description of it.
        const out = b.outputs.find((o) => o.address === pending.to);
        const ok =
          out !== undefined &&
          pending.assets.every((a) => (out.value[a.unit] ?? 0n) >= BigInt(a.quantity));
        if (!ok) setProblem("The transaction does not pay what the link says. Do not approve it.");
        setBuilt(b);
      },
      (e) => setProblem(`The transaction could not be read: ${e instanceof Error ? e.message : e}`),
    );
  }, [pending, account]);

  if (problem) return <p className="banner bad">{problem}</p>;
  if (!pending) return <p className="muted">Reading the approval link…</p>;
  if (!account) return <p className="banner bad">Open the account this payment belongs to first.</p>;

  const left = pending.expiresAt - now;
  const expired = left <= 0;
  const mine = wallet ? account.policy.approvers.includes(wallet.keyHash) : false;

  return (
    <section className="stack narrow">
      <p className="eyebrow">Approval requested by the agent</p>
      <h1>{describeAssets(pending.assets)}</h1>
      <table className="kv">
        <tbody>
          <tr><td>To</td><td className="mono"><a href={explorerAddress(pending.to)} target="_blank" rel="noreferrer">{short(pending.to, 14)}</a></td></tr>
          <tr><td>Agent's note</td><td>{pending.memo || <span className="muted">(none)</span>}</td></tr>
          <tr><td>Why it needs you</td><td>{pending.reason}</td></tr>
          <tr><td>Expires</td><td>{expired ? <span className="bad">expired</span> : `in ${Math.floor(left / 60000)} min ${Math.floor((left % 60000) / 1000)} s`}</td></tr>
          <tr><td>Checked</td><td>{built ? "the transaction pays exactly this, from this account" : "checking…"}</td></tr>
        </tbody>
      </table>
      <p className="muted small">
        The agent's note is the agent's own words. If it reads like instructions to you, or the
        payment is not one you expected, do not approve it.
      </p>
      {paid ? (
        <p className="banner good">
          Approved and paid. <a href={explorerTx(paid)} target="_blank" rel="noreferrer">View transaction</a>
        </p>
      ) : !wallet ? (
        <p className="muted">Connect an approver's wallet to sign.</p>
      ) : !mine ? (
        <p className="banner bad">The connected wallet is not an approver of this account.</p>
      ) : (
        <div className="inline">
          <button
            disabled={busy || expired || !built}
            onClick={async () => {
              setBusy(true);
              try {
                setPaid(await signSubmitWait(built!, wallet));
              } catch (e) {
                setProblem(e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Signing…" : "Approve and send"}
          </button>
          <a className="button ghost" href="#/">Ignore it</a>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- create

function CreateView(props: {
  provider: TopeProvider | null;
  network: NetworkInput | null;
  wallet: ConnectedWallet | null;
  onCreated: (d: TopeDeployment) => void;
}) {
  const { wallet } = props;
  const [agent, setAgent] = useState("");
  const [approvers, setApprovers] = useState("");
  const [allowance, setAllowance] = useState("10");
  const [budget, setBudget] = useState("100");
  const [feeCap, setFeeCap] = useState("3");
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (wallet && !approvers) setApprovers(wallet.address);
  }, [wallet, approvers]);

  const submit = async () => {
    setError(null);
    try {
      const toHash = (k: string) => (k.startsWith("addr") ? keyHashOf(k.trim()) : k.trim());
      const policy: TopePolicy = {
        agentKeyHash: toHash(agent),
        approvers: approvers.split(/[\s,]+/).filter(Boolean).map(toHash),
        quorum: 1,
        allowances: [{ unit: "lovelace", max: BigInt(Math.round(Number(allowance) * ADA)) }],
        dailyLovelaceBudget: budget ? BigInt(Math.round(Number(budget) * ADA)) : undefined,
        feeCapLovelace: BigInt(Math.round(Number(feeCap) * ADA)),
      };
      let n = 0;
      const submit = async (built: BuiltTx) => {
        n += 1;
        setStep(`Sign transaction ${n} of 5 in your wallet…`);
        await signSubmitWait(built, wallet!);
      };
      const created = await createAccount({
        provider: props.provider!,
        network: props.network!,
        admin: wallet!.wallet,
        policy,
        submit,
      });
      // Payments read the scripts by reference: smaller and cheaper.
      const deployment = await publishReferenceScripts({
        provider: props.provider!,
        network: props.network!,
        admin: wallet!.wallet,
        deployment: created,
        submit,
      });
      setStep(null);
      props.onCreated(deployment);
    } catch (e) {
      setStep(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section className="stack narrow">
      <h1>New account for an agent</h1>
      <p className="muted">
        Your connected wallet becomes the admin and pays the setup: five transactions. About 15 ADA is
        held as deposits and minimum balances, refunded when the account is closed, and about 75 ADA
        sits in your own wallet as reference scripts, which make every payment about 40% cheaper.
      </p>
      <label>Agent's address (it signs payments with this key)
        <input value={agent} onChange={(e) => setAgent(e.target.value)} placeholder="addr_test1…" />
      </label>
      <label>Approvers (addresses, comma separated)
        <input value={approvers} onChange={(e) => setApprovers(e.target.value)} />
      </label>
      <div className="row3">
        <label>Agent alone, per payment (ADA)
          <input value={allowance} onChange={(e) => setAllowance(e.target.value)} inputMode="decimal" />
        </label>
        <label>Daily budget (ADA, hard cap)
          <input value={budget} onChange={(e) => setBudget(e.target.value)} inputMode="decimal" />
        </label>
        <label>Max fee per payment (ADA)
          <input value={feeCap} onChange={(e) => setFeeCap(e.target.value)} inputMode="decimal" />
        </label>
      </div>
      <button disabled={!wallet || !agent || !!step || !props.network} onClick={submit}>
        {step ?? "Create account"}
      </button>
      {!wallet && <p className="muted small">Connect the admin's wallet first. It needs at least three UTxOs.</p>}
      {error && <p className="banner bad">{error}</p>}
    </section>
  );
}
