import { useCallback, useEffect, useMemo, useState } from "react";
import { type Asset, type BuiltTx, type MeshWallet, type NetworkInput, output, TxBuilder } from "@meshsdk/core";
import {
  createAccount,
  decodePending,
  describeAssets,
  payeeOf,
  keyHashOf,
  parseDeployment,
  pay,
  type PendingPayment,
  publishReferenceScripts,
  type ApprovalCheck,
  policyProblems,
  type SignedMessage,
  signedMessageOf,
  verifyPending,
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
  providerConfigured,
  providerName,
  rememberDeployment,
  setStoredProvider,
  resolveNetwork,
  waitForTx,
} from "./chain";
import { AgentView } from "./AgentView";
import { ReplayView } from "./ReplayView";
import { EvalView } from "./EvalView";
import { AgentIntro, History, ProviderPrompt, Rules, VisitorOverview } from "./Visitor";
import { REFERENCE } from "./reference";
import {
  type ConnectedWallet,
  connectCip30,
  connectMnemonic,
  connectTest,
  installedWallets,
  saveTestMnemonic,
  testMnemonic,
} from "./wallet";

const ADA = 1_000_000;
const networkId = NETWORK === "mainnet" ? 1 : 0;
/** Test networks get wallets kept in the browser, so a demo needs no extension. */
const TEST_NET = NETWORK !== "mainnet";
const FAUCET = "https://docs.cardano.org/cardano-testnets/tools/faucet";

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

async function signSubmitWait(built: BuiltTx, wallet: ConnectedWallet, watchChange = true): Promise<string> {
  await built.sign({ signers: wallet.wallet as never });
  await built.submit();
  await waitForTx(sharedProvider!, built.txHash, watchChange ? wallet.address : undefined);
  return built.txHash;
}

/** ADA held at an address, from the provider. */
async function adaAt(address: string): Promise<{ lovelace: bigint; utxos: number }> {
  const utxos = await sharedProvider!.fetchAddressUTxOs(address);
  let lovelace = 0n;
  for (const u of utxos) {
    const l = u.output.amount.find((a) => a.unit === "lovelace");
    if (l) lovelace += BigInt(l.quantity);
  }
  return { lovelace, utxos: utxos.length };
}

/** Pay ADA from a wallet to a list of addresses, in one transaction. */
async function sendAda(
  network: NetworkInput,
  from: ConnectedWallet,
  to: { address: string; ada: number }[],
): Promise<string> {
  const builder = new TxBuilder({ network, provider: sharedProvider! });
  const built = await builder.build(
    to.map((t) => output({ address: t.address, value: { lovelace: BigInt(Math.round(t.ada * ADA)) } })),
    { payer: from.wallet },
  );
  return signSubmitWait(built, from);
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
      setFatal("No chain provider is configured (see frontend/.env.example).");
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

  const live = providerConfigured();
  const nav: [string, string][] = [
    ["/", "Overview"],
    ["/replay", "Watch the run"],
    ["/agent", "Run the agent"],
    ["/eval", "Injection evals"],
    ["/create", "Open an account"],
  ];
  const current = route.startsWith("/approve/") ? "" : route;

  return (
    <div className="shell">
      <a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById("main-content")?.focus(); }}>
        Skip to content
      </a>
      <header className="top">
        <a href={import.meta.env.BASE_URL.replace(/app\/$/, "")} className="brand" title="About Tope">
          <span className="mark" aria-hidden>
            <span />
            <span />
          </span>
          Tope
        </a>
        <nav aria-label="Dashboard">
          {nav.map(([to, label]) => (
            <a key={to} href={`#${to}`} className={current === to ? "on" : ""} aria-current={current === to ? "page" : undefined}>
              {label}
            </a>
          ))}
        </nav>
        {NETWORK !== "devnet" ? (
          <a
            href="#/provider"
            className={`conn ${live ? "on" : ""}`}
            title={live ? "Change the chain provider" : "Connect a chain provider to read the live state"}
          >
            <span className="dot" aria-hidden />
            {live ? `${NETWORK} · live via ${providerName()}` : `${NETWORK} · recorded data`}
          </a>
        ) : (
          <span className="conn on"><span className="dot" aria-hidden />devnet</span>
        )}
        {live && <WalletButton wallet={wallet} onWallet={setWallet} provider={provider} />}
      </header>

      <main id="main-content" tabIndex={-1}>
        {fatal && live && route !== "/replay" && route !== "/provider" && route !== "/eval" && (
          <p className="banner bad" style={{ marginBottom: 18 }}>
            The chain provider did not answer: {fatal} <a href="#/provider">Check or change the provider</a>
          </p>
        )}
        {route === "/replay" ? (
          <ReplayView />
        ) : route === "/eval" ? (
          <EvalView />
        ) : route === "/provider" ? (
          <ProviderSetup />
        ) : route.startsWith("/approve/") ? (
          <ApproveView code={route.slice("/approve/".length)} account={account} wallet={wallet} live={live} />
        ) : route === "/agent" ? (
          live ? <AgentView account={account} provider={provider} /> : <AgentIntro />
        ) : route === "/create" ? (
          live ? (
            <CreateView
              provider={provider}
              network={network}
              wallet={wallet}
              onCreated={(d) => {
                useAccount(d);
                window.location.hash = "#/";
              }}
            />
          ) : (
            <div className="stack narrow">
              <div className="hero">
                <div>
                  <p className="eyebrow">Open an account</p>
                  <h1>Give an agent its own wallet, with your limits</h1>
                  <p className="lead">
                    You choose what the agent may pay alone, to whom, how much per day, and who approves the rest.
                    Opening it takes a few transactions on {NETWORK}, paid with free test ADA.
                  </p>
                </div>
              </div>
              <ProviderPrompt why="Opening an account submits transactions, so this page needs a chain provider." />
            </div>
          )
        ) : !live ? (
          <VisitorOverview />
        ) : fatal && !account ? (
          <VisitorOverview />
        ) : deployment === undefined || (deployment && !network) ? (
          <p className="muted">Reading the account from {NETWORK}…</p>
        ) : account ? (
          <AccountView account={account} network={network!} wallet={wallet} onForget={() => useAccount(null)} />
        ) : (
          <OpenAccount onOpen={useAccount} />
        )}
      </main>

      <footer>
        Tope keeps an AI agent's spending inside limits the Cardano ledger enforces. Built by{" "}
        <a href="https://hiveagents.dev">Hive Agents</a> with{" "}
        <a href="https://github.com/input-output-hk/cardano-init">cardano-init</a> and{" "}
        <a href="https://github.com/input-output-hk/contracts-library">ContractsLibrary</a>.{" "}
        <a href="https://github.com/hiveagents-dev/tope">Source on GitHub</a>.
      </footer>
    </div>
  );
}

// -------------------------------------------------------------- provider

/** Ask for a chain provider key, kept in this browser only. */
function ProviderSetup() {
  const live = providerConfigured();
  return (
    <section className="stack narrow">
      <div className="hero">
        <div>
          <p className="eyebrow">Chain provider</p>
          <h1>{live ? `Reading ${NETWORK} via ${providerName()}` : `Connect to ${NETWORK}`}</h1>
          <p className="lead">
            The dashboard reads and submits transactions through a provider you choose. Its key is kept in this
            browser and sent only to that provider.
          </p>
        </div>
      </div>
      <ProviderPrompt why={live ? "Paste another endpoint to switch." : "Without one, the dashboard shows the reference account as recorded."} />
      {live && (
        <div className="inline">
          <button
            className="ghost"
            onClick={() => {
              setStoredProvider(null);
              window.location.hash = "#/";
              window.location.reload();
            }}
          >
            Forget this provider
          </button>
          <a className="button ghost" href="#/">Back to the overview</a>
        </div>
      )}
    </section>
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
          {wallets.length === 0 && !TEST_NET && (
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
          {TEST_NET && NETWORK !== "devnet" && props.provider && (
            <button
              className="ghost row"
              onClick={async () => {
                setError(null);
                try {
                  props.onWallet(await connectTest("human", props.provider!));
                  setOpen(false);
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              {testMnemonic("human") ? "This browser's test wallet" : "Create a test wallet in this browser"}
            </button>
          )}
          {TEST_NET && props.provider && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  if (NETWORK !== "devnet") saveTestMnemonic("human", mnemonic);
                  props.onWallet(await connectMnemonic(mnemonic, props.provider!, NETWORK === "devnet" ? "Devnet wallet" : "Test wallet"));
                  setOpen(false);
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              <label className="muted">{NETWORK === "devnet" ? "Devnet wallet (mnemonic)" : "Or import a test wallet (mnemonic)"}</label>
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

function AccountView(props: {
  account: TopeAccount;
  network: NetworkInput;
  wallet: ConnectedWallet | null;
  onForget: () => void;
}) {
  const { account, wallet } = props;
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<{ label: string; tx: string } | null>(null);
  const [depositAda, setDepositAda] = useState("50");
  // Whether the wallet on chain lists the deposit guard (null: not read yet).
  const [guardOn, setGuardOn] = useState<boolean | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [balance, frozen, budgetLeft] = await Promise.all([
        account.balance(),
        account.isFrozen(),
        account.budgetLeft(),
      ]);
      setSnap({ balance, frozen, budgetLeft });
      setGuardOn(await account.depositGuardActive().catch(() => null));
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
  // Accounts opened with a depositor list accept funds only from those keys.
  const restricted = (policy.depositors?.length ?? 0) > 0 && guardOn !== false;
  const mayDeposit = !restricted || (wallet ? policy.depositors!.includes(wallet.keyHash) : false);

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
          <p className="eyebrow">{account.derived.walletAddress === REFERENCE.wallet ? `The reference account on ${NETWORK}` : "Your agent's wallet"}</p>
          <h1>{snap ? describeAssets(snap.balance) || "Empty" : "…"}</h1>
          <a className="mono muted" href={explorerAddress(account.derived.walletAddress)} target="_blank" rel="noreferrer">
            {short(account.derived.walletAddress, 14)}
          </a>
          <p className="banner warn small" style={{ marginTop: 10, maxWidth: 560 }}>
            <strong>Never send funds to this address from a wallet or an exchange.</strong> Only a deposit made with
            “Add funds” below joins the wallet. A plain transfer to the address creates an output no one can ever
            spend: the funds are lost.
          </p>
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
              disabled={!wallet || !!busy || !mayDeposit}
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
          {wallet && !mayDeposit && (
            <p className="muted small">Only this account's admin and approvers may add funds. Connect one of them.</p>
          )}
          <p className="muted small">
            {restricted
              ? "Deposits are checked on chain: only the admin and the approvers can add funds."
              : (policy.depositors?.length ?? 0) > 0
                ? "The deposit guard is not on yet: until it is, anyone can deposit into this wallet."
                : "This account was opened before deposits were restricted: anyone can deposit into it."}
          </p>
          {(policy.depositors?.length ?? 0) > 0 && guardOn === false && isAdmin && (
            <button
              className="ghost small-button"
              style={{ marginLeft: 0 }}
              disabled={!!busy}
              onClick={() =>
                run("Deposits restricted", async () => {
                  let txHash = "";
                  await account.restrictDeposits(wallet!.wallet, async (built) => {
                    txHash = await signSubmitWait(built, wallet!);
                  });
                  return txHash;
                })
              }
            >
              Restrict deposits now
            </button>
          )}
        </article>
      </div>

      <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", alignItems: "start" }}>
        <article className="card">
          <h3>The rules this agent lives by</h3>
          <Rules policy={policy} />
        </article>
        {account.derived.walletAddress === REFERENCE.wallet ? (
          <article className="card">
            <h3>What happened on this account</h3>
            <History />
          </article>
        ) : (
          <article className="card">
            <h3>Try it</h3>
            <p className="small">Let an AI agent work with this wallet, or play the agent yourself below.</p>
            <a className="button" href="#/agent">Run the agent</a>
          </article>
        )}
      </div>

      {TEST_NET && (
        <AgentDemo account={account} network={props.network} human={wallet} onPaid={refresh} />
      )}

      <article className="card">
        <h3>Who can do what</h3>
        <table>
          <tbody>
            <tr>
              <td>Agent</td>
              <td className="mono">{short(policy.agentKeyHash, 10)}</td>
              <td>pays within the limits above, alone</td>
            </tr>
            {(policy.payees ?? []).map((p) => (
              <tr key={p.kind + p.hash}>
                <td>Payee</td>
                <td className="mono">{short(p.hash, 10)}</td>
                <td>{p.kind === "script" ? "a script the agent may pay alone" : "the agent may pay it alone"}</td>
              </tr>
            ))}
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
            <tr>
              <td>Deposits</td>
              <td className="mono">{restricted ? `${policy.depositors!.length} key${policy.depositors!.length > 1 ? "s" : ""}` : "anyone"}</td>
              <td>{restricted ? "only the admin and approvers may add funds, checked on chain" : "open: this account predates the deposit guard"}</td>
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
                void run("Account closed", async () => account.closeAccount(wallet!.wallet, (built) => signSubmitWait(built, wallet!)));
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

// ------------------------------------------------------------ agent demo

/**
 * Test networks only: play the AI agent from this browser. The agent's key is
 * a test wallet kept here; it pays exactly as the CLI and the MCP server do
 * (`pay` from the Tope library), so what the chain accepts or refuses here is
 * what it would accept or refuse from a real agent.
 */
function AgentDemo(props: {
  account: TopeAccount;
  network: NetworkInput;
  human: ConnectedWallet | null;
  onPaid: () => Promise<void>;
}) {
  const { account, human } = props;
  const [agent, setAgent] = useState<(ConnectedWallet & { wallet: MeshWallet }) | null>(null);
  const [funds, setFunds] = useState<bigint | null>(null);
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("5");
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<
    | { kind: "paid"; tx: string }
    | { kind: "approval"; link: string; reason: string }
    | { kind: "funded"; tx: string }
    | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!testMnemonic("agent")) return;
    connectTest("agent", sharedProvider!).then(setAgent, () => setAgent(null));
  }, []);

  const refreshFunds = useCallback(async () => {
    if (!agent) return;
    try {
      setFunds((await adaAt(agent.address)).lovelace);
    } catch {
      setFunds(null);
    }
  }, [agent]);

  useEffect(() => {
    void refreshFunds();
  }, [refreshFunds]);

  useEffect(() => {
    if (human && !to) setTo(human.address);
  }, [human, to]);

  const isAccountAgent = agent?.keyHash === account.policy.agentKeyHash;

  const act = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setResult(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <article className="card agent-demo">
      <h3>Play the agent (test network)</h3>
      <p className="muted small">
        The agent's key lives in this browser. It pays the way the CLI and the MCP server do: alone
        within the limits, and with a link for a human past them.
      </p>
      {!agent ? (
        <p className="muted small">
          This account's agent key lives in the browser that opened it. <a href="#/replay">Watch the recorded run</a>, or{" "}
          <a href="#/create">open an account</a> whose agent lives here.
        </p>
      ) : !isAccountAgent ? (
        <p className="banner bad">This account's agent is a different key than this browser's test agent.</p>
      ) : (
        <>
          <table className="kv">
            <tbody>
              <tr>
                <td>Agent</td>
                <td className="mono">
                  <a href={explorerAddress(agent.address)} target="_blank" rel="noreferrer">{short(agent.address, 12)}</a>
                </td>
              </tr>
              <tr>
                <td>Its own ADA (fees)</td>
                <td>
                  {funds === null ? "…" : adaOf(funds)}{" "}
                  {human && (
                    <button
                      className="ghost"
                      disabled={!!busy}
                      onClick={() =>
                        act("Sending 20 ADA to the agent", async () => {
                          const tx = await sendAda(props.network, human, [{ address: agent.address, ada: 20 }]);
                          setResult({ kind: "funded", tx });
                          await refreshFunds();
                        })
                      }
                    >
                      Send it 20 ADA for fees
                    </button>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
          <div className="row3">
            <label>Pay to
              <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="addr_test1…" />
            </label>
            <label>Amount (ADA)
              <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
            </label>
            <label>Agent's note
              <input value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="API credits for task 42" />
            </label>
          </div>
          <button
            disabled={!!busy || !to || !(Number(amount) > 0)}
            onClick={() =>
              act("The agent is paying", async () => {
                const outcome = await pay({
                  account,
                  agent: agent.wallet,
                  to: to.trim(),
                  assets: [{ unit: "lovelace", quantity: String(Math.round(Number(amount) * ADA)) }],
                  memo,
                  dashboardUrl: window.location.origin + window.location.pathname.replace(/index\.html$/, ""),
                  // A devnet cannot place a validity bound far in the future (its
                  // horizon is a few minutes); public networks can.
                  approvalTtlMs: NETWORK === "devnet" ? 150_000 : 30 * 60_000,
                });
                if (outcome.status === "paid") {
                  await waitForTx(sharedProvider!, outcome.txHash, agent.address);
                  setResult({ kind: "paid", tx: outcome.txHash });
                  await Promise.all([props.onPaid(), refreshFunds()]);
                } else if (outcome.status === "needs_approval") {
                  setResult({ kind: "approval", link: outcome.approvalLink, reason: outcome.reason });
                }
              })
            }
          >
            {busy ?? "Agent pays"}
          </button>
        </>
      )}
      {result?.kind === "paid" && (
        <p className="banner good">
          Paid by the agent alone, within its limits.{" "}
          <a href={explorerTx(result.tx)} target="_blank" rel="noreferrer">View transaction</a>
        </p>
      )}
      {result?.kind === "funded" && (
        <p className="banner good">
          Sent. <a href={explorerTx(result.tx)} target="_blank" rel="noreferrer">View transaction</a>
        </p>
      )}
      {result?.kind === "approval" && (
        <p className="banner warn">
          The agent cannot pay this alone ({result.reason}). It signed its part and asks a human:{" "}
          <a href={result.link}>open the approval link</a>
        </p>
      )}
      {error && <p className="banner bad">{error}</p>}
    </article>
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

function ApproveView(props: { code: string; account: TopeAccount | null; wallet: ConnectedWallet | null; live: boolean }) {
  const { account, wallet, live } = props;
  const [pending, setPending] = useState<PendingPayment | null>(null);
  const [built, setBuilt] = useState<BuiltTx | null>(null);
  // What the transaction itself says the payment is for (G2): the memo and
  // reference under the agent's signature, not the link's copies.
  const [signed, setSigned] = useState<SignedMessage | null>(null);
  // Everything the transaction takes out of the wallet, and to whom (H1).
  const [check, setCheck] = useState<ApprovalCheck | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [paid, setPaid] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    decodePending(props.code).then(setPending, () => setProblem("This approval link is broken or incomplete. Ask the agent's owner for a new one."));
  }, [props.code]);

  useEffect(() => {
    if (!pending || !account) return;
    if (pending.wallet !== account.derived.walletAddress) {
      setProblem("This payment belongs to a different Tope account than the one open in this browser. Open that account first.");
      return;
    }
    // Nothing in the link is believed but the signed transaction bytes: the
    // check decodes them again, measures everything that leaves the wallet,
    // and reads the note the agent signed (approval.ts).
    account.restore(pending.tx).then(
      async (b) => {
        let message: SignedMessage | null = null;
        try {
          message = signedMessageOf(b.tx);
        } catch {
          message = null;
        }
        setSigned(message);
        const result = await verifyPending(account, pending, b.tx);
        setCheck(result);
        if (!result.ok) setProblem(result.problem);
        setBuilt(b);
      },
      (e) => setProblem(`The transaction could not be read: ${e instanceof Error ? e.message : e}. Do not approve it.`),
    ).catch((e) => setProblem(`The transaction could not be checked against the chain: ${e instanceof Error ? e.message : e}`));
  }, [pending, account]);

  if (problem && !pending) return <p className="banner bad">{problem}</p>;
  if (!pending) return <p className="muted">Reading the approval link…</p>;

  const left = pending.expiresAt - now;
  const expired = left <= 0;
  const mine = wallet && account ? account.policy.approvers.includes(wallet.keyHash) : false;
  const mins = Math.floor(left / 60000);
  const secs = Math.floor((left % 60000) / 1000);

  return (
    <section className="stack narrow" style={{ margin: "0 auto", width: "100%" }}>
      <div className="approval">
        <div className="amount">
          <p className="eyebrow">An AI agent asks you to approve a payment</p>
          <h1>{describeAssets(pending.assets)}</h1>
          <p className="muted" style={{ margin: 0 }}>
            {expired ? <span className="bad">This request expired. Nothing was paid.</span> : `Expires in ${mins} min ${String(secs).padStart(2, "0")} s`}
          </p>
        </div>
        <div className="body">
          <table className="kv">
            <tbody>
              <tr><td>Why it needs you</td><td>{pending.reason}</td></tr>
              <tr><td>Pays to</td><td><a className="mono" href={explorerAddress(pending.to)} target="_blank" rel="noreferrer">{short(pending.to, 12)}</a></td></tr>
              <tr><td>From</td><td><a className="mono" href={explorerAddress(pending.wallet)} target="_blank" rel="noreferrer">{short(pending.wallet, 12)}</a> <span className="muted">(the agent's Tope wallet)</span></td></tr>
              {signed?.kind === "signed" ? (
                <>
                  {signed.message.reference && (
                    <tr><td>Reference</td><td className="mono">{signed.message.reference}</td></tr>
                  )}
                  <tr>
                    <td>The agent's note</td>
                    <td>
                      {signed.message.memo ? `“${signed.message.memo}”` : <span className="muted">none</span>}{" "}
                      <span className="muted small">(signed by the agent, inside the transaction)</span>
                    </td>
                  </tr>
                </>
              ) : (
                <>
                  {pending.reference && (
                    <tr><td>Reference</td><td className="mono">{pending.reference} <span className="muted small">(unverified: from the link)</span></td></tr>
                  )}
                  <tr>
                    <td>The agent's note</td>
                    <td>
                      {pending.memo ? `“${pending.memo}”` : <span className="muted">none</span>}{" "}
                      {pending.memo && (
                        <span className="muted small">
                          {signed?.kind === "none"
                            ? "(unverified: from the link; this transaction carries no note)"
                            : signed?.kind === "tampered"
                              ? "(from the link; the transaction's own note was altered)"
                              : "(from the link, not yet checked against the transaction)"}
                        </span>
                      )}
                    </td>
                  </tr>
                </>
              )}
              {check?.ok && (
                <tr>
                  <td>Leaves the wallet</td>
                  <td>
                    <strong>{describeAssets(check.leaves) || "nothing"}</strong>, all of it to the payee above
                    {check.recipients.filter((r) => r.role === "other").length > 0 && (
                      <div className="muted small">
                        Other outputs (
                        {check.recipients
                          .filter((r) => r.role === "other")
                          .map((r) => short(r.address, 8))
                          .join(", ")}
                        ) are change: each gets back no more than its own key put in for the fee.
                      </div>
                    )}
                  </td>
                </tr>
              )}
              <tr>
                <td>Checked</td>
                <td>
                  {built && problem
                    ? <span className="bad">{problem}</span>
                    : built && check?.ok
                      ? signed?.kind === "signed"
                        ? "Read from the signed transaction: nothing else leaves the wallet, the payee is the one named, and the note is the one shown."
                        : "Read from the signed transaction: nothing else leaves the wallet and the payee is the one named. It carries no note of its own."
                    : !live
                      ? "Not yet: connect to the chain below to check the transaction itself."
                      : !account
                        ? "Not yet: open the account this payment belongs to."
                        : problem ? <span className="bad">{problem}</span> : "Checking…"}
                </td>
              </tr>
            </tbody>
          </table>
          {signed?.kind === "signed" &&
            (signed.message.memo !== pending.memo || (signed.message.reference ?? "") !== (pending.reference ?? "")) && (
              <p className="banner bad small" style={{ marginTop: 14 }}>
                The link says this payment is for{" "}
                {pending.reference ? <><span className="mono">{pending.reference}</span>: </> : null}
                {pending.memo ? `“${pending.memo}”` : "nothing in particular"}, but the agent signed{" "}
                {signed.message.reference ? <><span className="mono">{signed.message.reference}</span>: </> : null}
                {signed.message.memo ? `“${signed.message.memo}”` : "no note"}. Someone changed the link on its way to
                you. Approving is disabled.
              </p>
            )}
          <p className="banner warn small" style={{ marginTop: 14 }}>
            The note is the agent's own words, and agents can be fooled. If it reads like instructions to you, or you
            did not expect this payment, ignore it: nothing moves without your signature.
          </p>
          {paid ? (
            <p className="banner good" style={{ marginTop: 14 }}>
              Approved and paid. <a href={explorerTx(paid)} target="_blank" rel="noreferrer">View the transaction</a>
            </p>
          ) : (
            <div className="actions">
              {live && wallet && mine && (
                <button
                  disabled={busy || expired || !built || !!problem || !check?.ok}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      // Check again at the moment of signing: the wallet may
                      // have changed since the page loaded.
                      const again = await verifyPending(account!, pending, built!.tx);
                      setCheck(again);
                      if (!again.ok) {
                        setProblem(again.problem);
                        return;
                      }
                      // The agent's wallet paid the fee: no change of the approver's to wait for.
                      setPaid(await signSubmitWait(built!, wallet, false));
                    } catch (e) {
                      setProblem(e instanceof Error ? e.message : String(e));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {busy ? "Signing…" : `Approve and pay ${describeAssets(pending.assets)}`}
                </button>
              )}
              <a className="button ghost" href="#/">Ignore it</a>
            </div>
          )}
          {live && !paid && (
            !wallet ? (
              <p className="muted small">Connect an approver's wallet (top right) to sign. Signing adds your half; the agent already signed its own.</p>
            ) : !mine ? (
              <p className="banner bad small" style={{ marginTop: 12 }}>The connected wallet is not an approver of this account.</p>
            ) : null
          )}
        </div>
      </div>
      {!live && <ProviderPrompt why="To check the transaction and sign it, this page reads the chain through a provider." />}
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
  const [payees, setPayees] = useState("");
  const [quorum, setQuorum] = useState("1");
  const [allowance, setAllowance] = useState("10");
  const [budget, setBudget] = useState("100");
  const [feeCap, setFeeCap] = useState("3");
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [funds, setFunds] = useState<{ lovelace: bigint; utxos: number } | null>(null);

  useEffect(() => {
    if (wallet && !approvers) setApprovers(wallet.address);
  }, [wallet, approvers]);

  useEffect(() => {
    if (!wallet || !props.provider) return;
    let live = true;
    const read = () => adaAt(wallet.address).then((f) => live && setFunds(f), () => undefined);
    void read();
    const id = setInterval(read, 15_000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [wallet, props.provider]);

  // The policy as typed so far, or why it cannot be read yet.
  const draft = (): TopePolicy => {
    const toHash = (k: string) => (k.startsWith("addr") ? keyHashOf(k.trim()) : k.trim());
    return {
      agentKeyHash: toHash(agent),
      approvers: approvers.split(/[\s,]+/).filter(Boolean).map(toHash),
      quorum: Number(quorum),
      allowances: [{ unit: "lovelace", max: BigInt(Math.round(Number(allowance) * ADA)) }],
      payees: payees.split(/[\s,]+/).filter(Boolean).map((a) => payeeOf(a.trim())),
      dailyLovelaceBudget: budget ? BigInt(Math.round(Number(budget) * ADA)) : undefined,
      feeCapLovelace: BigInt(Math.round(Number(feeCap) * ADA)),
    };
  };
  let review: { errors: string[]; warnings: string[] } = { errors: [], warnings: [] };
  if (agent && wallet) {
    try {
      review = policyProblems(draft(), wallet.keyHash);
    } catch (e) {
      review = { errors: [`A field cannot be read: ${e instanceof Error ? e.message : String(e)}`], warnings: [] };
    }
  }

  const submit = async () => {
    setError(null);
    try {
      const policy = draft();
      let n = 0;
      const sign = (what: string) => {
        n += 1;
        setStep(`Transaction ${n}: ${what}…`);
      };
      // The account is seeded from three distinct UTxOs of the admin's. A
      // fresh test wallet (one faucet UTxO) is split first, and the agent
      // gets a little ADA for its fees when its address was typed here.
      const have = await adaAt(wallet!.address);
      const outs = have.utxos < 4 ? [0, 1, 2].map(() => ({ address: wallet!.address, ada: 40 })) : [];
      if (agent.startsWith("addr") && (await adaAt(agent.trim())).lovelace < 10n * BigInt(ADA)) {
        outs.push({ address: agent.trim(), ada: 20 });
      }
      if (outs.length > 0) {
        sign("preparing your wallet's UTxOs and the agent's fee money");
        await sendAda(props.network!, wallet!, outs);
        // Let every cached read of the wallet's UTxOs expire before the
        // account's transactions pick their seeds from them.
        setStep("Waiting for the chain to settle…");
        await new Promise((r) => setTimeout(r, 12_000));
      }
      const submit = async (built: BuiltTx) => {
        sign(n < 4 ? "creating the account" : "publishing the reference scripts");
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

  const tooPoor = funds !== null && funds.lovelace < 150n * BigInt(ADA);

  return (
    <section className="stack narrow">
      <h1>New account for an agent</h1>
      <p className="muted">
        Your connected wallet becomes the admin and pays the setup: five transactions (six for a
        fresh wallet). About 15 ADA is held as deposits and minimum balances, refunded when the
        account is closed, and about 75 ADA sits in your own wallet as reference scripts, which make
        every payment about 40% cheaper.
      </p>
      {wallet && (
        <p className="wallet-info small">
          <span>Admin: <span className="mono">{short(wallet.address, 12)}</span></span>
          <span>{funds ? `${adaOf(funds.lovelace)} in ${funds.utxos} UTxO${funds.utxos === 1 ? "" : "s"}` : "…"}</span>
          {TEST_NET && tooPoor && (
            <span>
              Needs about 150 test ADA: <a href={FAUCET} target="_blank" rel="noreferrer">get them from the faucet</a>{" "}
              (network: preprod) for this address.
            </span>
          )}
        </p>
      )}
      <label>Agent's address (it signs payments with this key)
        <input value={agent} onChange={(e) => setAgent(e.target.value)} placeholder="addr_test1…" />
      </label>
      {TEST_NET && props.provider && (
        <button
          className="ghost"
          onClick={async () => {
            try {
              setAgent((await connectTest("agent", props.provider!)).address);
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            }
          }}
        >
          Use a test agent kept in this browser
        </button>
      )}
      <label>Approvers (addresses, comma separated)
        <input value={approvers} onChange={(e) => setApprovers(e.target.value)} />
      </label>
      <label>How many approvers must sign a payment past the limits
        <input value={quorum} onChange={(e) => setQuorum(e.target.value)} inputMode="numeric" style={{ maxWidth: 120 }} />
      </label>
      <label>Payees the agent may pay alone (addresses, comma separated; empty for anyone)
        <input value={payees} onChange={(e) => setPayees(e.target.value)} placeholder="addr_test1… (a merchant, an API provider)" />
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
      {review.errors.length > 0 && (
        <div className="banner bad small">
          <strong>This policy cannot be used.</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>{review.errors.map((e) => <li key={e}>{e}</li>)}</ul>
        </div>
      )}
      {review.warnings.length > 0 && (
        <div className="banner warn small">
          <strong>Before you create it:</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>{review.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </div>
      )}
      <button disabled={!wallet || !agent || !!step || !props.network || tooPoor || review.errors.length > 0} onClick={submit}>
        {step ?? "Create account"}
      </button>
      {!wallet && <p className="muted small">Connect the admin's wallet first.</p>}
      {error && <p className="banner bad">{error}</p>}
    </section>
  );
}
