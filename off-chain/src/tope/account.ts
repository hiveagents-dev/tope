import {
  CachedFetcher,
  type Asset,
  guard as guardPart,
  message,
  spend,
  validity,
  withdrawal,
  type BuiltTx,
  type BuiltTxJSON,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
  networkConfig,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveDataHash,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  feeCapScript,
  launchParts,
  lovelaceSpendingPeriodLimitScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  spendingPeriodStateToData,
  walletCloseParts,
  walletUpdatePermissionsParts,
  walletConfigToData,
  walletDatumToData,
  walletDepositParts,
  type WalletDatum,
  walletMintParts,
  walletSpendRedeemer,
  withdrawalScriptAddress,
} from "@contracts-library/meshjs";

import { mConStr0 } from "@meshsdk/core";

import { findSettingsUtxo } from "../common.js";
import {
  chainTime,
  ProtocolSettings,
  protocolSettingsData,
  type SettingsDeployment,
  settingsParams,
  settingsRefFor,
  settingsScriptFor as settingsTypedScriptFor,
} from "../settings.js";
import {
  type Allowance,
  depositGuardScript,
  guardScript,
  LOVELACE,
  needsApproval,
  type Outflow,
  type Payee,
  payeeOf,
} from "./guard.js";
import {
  type PaymentMessage,
  paymentMessageFromMetadata,
  paymentMessageLines,
  signedMessageOf,
  validateReference,
} from "./memo.js";

// The memo helpers travel with the account: the dashboard reads a pending
// payment's memo from its transaction with them.
export * from "./memo.js";

// A Tope account: a contracts-library smart wallet an AI agent can spend from
// under a policy. Its pieces, all derived from a `TopeDeployment`:
//
//   • the config Settings (contracts-library `settings`, untyped): the wallet's
//     M-of-N floor. Members are the agent and the approvers, threshold 1, so
//     the agent can sign on its own and so can any human.
//   • the control Settings (contracts-library `settings_typed`): the kill
//     switch, `TopeControl { frozen }`, read by the guard.
//   • the wallet (contracts-library `smart_wallet`), with three delegated
//     spender scripts: the Tope guard, the library's `fee_cap`, and optionally
//     the library's `lovelace_spending_period_limit` as a daily budget.
//
// The admin (a human key) owns both Settings and the wallet: it can freeze
// the agent, change the floor, and close the account, sweeping its funds.
//
// Like ../settings.ts this module has no Node-only dependencies, so the
// dashboard imports it in the browser.

export type TopeProvider = IFetcher & ISubmitter;

/** The rules an account's agent works under. */
export type TopePolicy = {
  /** Payment key hash of the AI agent's key. */
  agentKeyHash: string;
  /** Payment key hashes of the humans who can approve, freeze and spend. */
  approvers: string[];
  /** How many approvers must co-sign a payment that needs approval. */
  quorum: number;
  /** What the agent may move per transaction without a human. */
  allowances: Allowance[];
  /** Whom the agent may pay without a human; empty or absent means anyone. */
  payees?: Payee[];
  /** Hard cap on ADA leaving the wallet per UTC day, approvals included. */
  dailyLovelaceBudget?: bigint;
  /** Maximum fee of any wallet spend. */
  feeCapLovelace: bigint;
  /**
   * Payment key hashes that may add funds (the admin and the approvers, not
   * the agent). With a list, a deposit needs one of their signatures, checked
   * on chain by `tope_deposit`. Absent or empty, anyone may deposit: accounts
   * opened before the deposit guard existed are like that.
   */
  depositors?: string[];
};

/**
 * What is wrong, or weak, in a policy before an account is opened with it.
 * `errors` would defeat the point of the account (the agent approving itself,
 * the agent owning the account) and stop `createAccount`. `warnings` are
 * legitimate set-ups that concentrate power in one key; the dashboard shows
 * them so the owner chooses them knowingly.
 */
export function policyProblems(policy: TopePolicy, adminKeyHash?: string): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const approvers = [...new Set(policy.approvers)];
  if (!/^[0-9a-f]{56}$/.test(policy.agentKeyHash)) errors.push("The agent's key is not a payment key hash.");
  if (approvers.some((a) => !/^[0-9a-f]{56}$/.test(a))) errors.push("An approver is not a payment key hash.");
  if (approvers.includes(policy.agentKeyHash)) {
    errors.push("The agent's key is also an approver: the agent could approve its own payments. Use a different key for each.");
  }
  if (adminKeyHash !== undefined && adminKeyHash === policy.agentKeyHash) {
    errors.push("The agent's key is also the admin: the agent could change its own limits or close the account. Use a different key.");
  }
  if (!Number.isInteger(policy.quorum) || policy.quorum < 1) errors.push("The quorum must be at least 1 approver.");
  else if (policy.quorum > approvers.length) {
    errors.push(`The quorum is ${policy.quorum} but there are only ${approvers.length} distinct approvers.`);
  }
  if ((policy.depositors ?? []).includes(policy.agentKeyHash)) {
    errors.push("The agent's key is listed as a depositor. Deposits are for the admin and the approvers.");
  }
  if ((policy.depositors ?? []).some((k) => !/^[0-9a-f]{56}$/.test(k))) errors.push("A depositor is not a payment key hash.");
  if ((policy.payees ?? []).some((p) => p.kind === "key" && p.hash === policy.agentKeyHash)) {
    errors.push("The agent's own key is on the payee list. Remove it: the agent has no reason to pay itself.");
  }
  if (policy.allowances.some((a) => a.max < 0n)) errors.push("An allowance is negative.");
  if (policy.feeCapLovelace <= 0n) errors.push("The fee cap must be more than zero.");

  if (policy.quorum === 1) {
    warnings.push("One approver alone can lift the agent's limits. For real funds, require 2 or more approvers on separate devices.");
  }
  if (adminKeyHash !== undefined && approvers.includes(adminKeyHash)) {
    warnings.push("The admin is also an approver: one key can both change the rules and approve payments.");
  }
  if (!policy.payees || policy.payees.length === 0) {
    warnings.push("No payee list: within its allowance the agent may pay anyone.");
  }
  if (policy.depositors !== undefined && policy.depositors.length === 0) {
    warnings.push(
      "Deposits are open to anyone: an outsider's deposit moves the wallet's UTxO, which cancels payments waiting for approval and can fill the wallet with junk tokens. List the admin and approvers as depositors.",
    );
  }
  if (policy.dailyLovelaceBudget === undefined) {
    warnings.push("No daily budget: nothing caps how many payments within the allowance the agent makes in a day.");
  }
  if (policy.allowances.some((a) => a.unit !== "lovelace" && a.unit !== "" && a.max > 0n)) {
    warnings.push(
      "A native-token allowance has no daily cap: the daily budget covers ADA only, so a compromised agent could repeat token payments within the allowance to listed payees. Keep token allowances small or leave tokens to approvers.",
    );
  }
  return { errors, warnings };
}

type OutRef = { txHash: string; outputIndex: number };

/** Everything needed to re-derive an account. Persist it as JSON. */
export type TopeDeployment = {
  version: 1;
  networkId: 0 | 1;
  /** Payment key hash of the human who owns the account. */
  adminKeyHash: string;
  /** Hex asset name of the wallet's NFT. */
  walletTokenName: string;
  walletSeed: OutRef;
  configSeed: OutRef;
  controlSeed: OutRef;
  policy: TopePolicy;
  /**
   * Where each script is published as a reference script, by script hash.
   * Payments read them by reference instead of carrying ~14 KB of scripts;
   * one that is gone (spent) falls back to being attached.
   */
  referenceScripts?: Record<string, OutRef>;
};

export const DAY_MS = 86_400_000;
export const DEFAULT_WALLET_TOKEN_NAME = "746f7065"; // "tope"
/**
 * How long a payment stays valid. A pending payment must be approved within
 * it. It stays short so the upper bound is within the node's time horizon,
 * which is small on a devnet with short epochs.
 */
export const PAYMENT_TTL_MS = 180_000;
/** ADA kept in the wallet UTxO next to its NFT and datum. */
export const WALLET_MIN_LOVELACE = 5_000_000n;
/**
 * How many of the wallet's most recent transactions `findPaidReference`
 * reads: one page of the indexer's address history. A reference paid longer
 * ago than that is not found, and would be paid again. Every payment, deposit
 * and approval moves the wallet, so this is the last 100 of those.
 */
export const PAID_REFERENCE_SCAN = 100;
/** Requests to the indexer at once while scanning, to stay under rate limits. */
const SCAN_CONCURRENCY = 8;

/** A deployment as JSON, bigints written as strings tagged `n`. */
export function stringifyDeployment(d: TopeDeployment): string {
  return JSON.stringify(d, (_k, v) => (typeof v === "bigint" ? `${v.toString()}n` : v), 2);
}

export function parseDeployment(text: string): TopeDeployment {
  const d = JSON.parse(text, (_k, v) =>
    typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v,
  ) as TopeDeployment;
  if (d?.version !== 1 || !d.policy || !d.walletSeed) throw new Error("Not a Tope account file");
  return d;
}

// ------------------------------------------------------------ derivation

function settingsDeployment(seed: OutRef, adminKeyHash: string): SettingsDeployment {
  return { seedUtxo: seed, authKeyHash: adminKeyHash, applyDelay: 0 };
}

/** The scripts and identifiers of an account. */
export function deriveAccount(d: TopeDeployment) {
  const configScript = settingsScript(
    settingsParams(settingsDeployment(d.configSeed, d.adminKeyHash)),
  );
  const configPolicy = resolveScriptHash(configScript.code, configScript.version);
  const controlRef = settingsRefFor(
    settingsDeployment(d.controlSeed, d.adminKeyHash),
    d.networkId,
  );

  const walletScript = smartWalletScript({
    seedUtxo: d.walletSeed,
    settingsPolicy: configPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: d.walletTokenName,
    admin: { kind: "key", hash: d.adminKeyHash },
  });
  const walletHash = resolveScriptHash(walletScript.code, walletScript.version);
  const wallet = { kind: "script", hash: walletHash } as const;

  const guard = guardScript({
    walletHash,
    walletTokenName: d.walletTokenName,
    controlPolicy: controlRef.policyId,
    controlTokenName: controlRef.tokenName,
    approvers: d.policy.approvers,
    quorum: d.policy.quorum,
    allowances: d.policy.allowances,
    payees: d.policy.payees ?? [],
  });
  const feeCap = feeCapScript({
    wallet,
    walletTokenName: d.walletTokenName,
    maxFee: Number(d.policy.feeCapLovelace),
  });
  const budget =
    d.policy.dailyLovelaceBudget === undefined
      ? null
      : lovelaceSpendingPeriodLimitScript({
          wallet,
          walletTokenName: d.walletTokenName,
          interval: DAY_MS,
          maxSpend: Number(d.policy.dailyLovelaceBudget),
        });

  const hash = (s: PlutusScript) => resolveScriptHash(s.code, s.version);
  const spenderScripts = [guard, feeCap, ...(budget ? [budget] : [])];
  // Who may deposit, when the account restricts it (see `TopePolicy.depositors`).
  const depositGuard =
    d.policy.depositors && d.policy.depositors.length > 0
      ? depositGuardScript({ walletHash, walletTokenName: d.walletTokenName, depositors: d.policy.depositors })
      : null;

  return {
    configScript,
    configPolicy,
    configAddress: settingsScriptAddress(configScript, d.networkId),
    controlRef,
    walletScript,
    walletHash,
    walletAddress: smartWalletScriptAddress(walletScript, d.networkId),
    walletUnit: walletHash + d.walletTokenName,
    guard,
    guardHash: hash(guard),
    feeCap,
    feeCapHash: hash(feeCap),
    budget,
    budgetHash: budget ? hash(budget) : null,
    spenderScripts,
    depositGuard,
    depositGuardHash: depositGuard ? hash(depositGuard) : null,
  };
}

export type DerivedAccount = ReturnType<typeof deriveAccount>;

/** The wallet datum at creation: every spender with its initial state. */
export function initialWalletDatum(a: DerivedAccount): WalletDatum {
  const spenders = [
    { scriptHash: a.guardHash, data: 0 as Data },
    { scriptHash: a.feeCapHash, data: 0 as Data },
  ];
  if (a.budgetHash) {
    spenders.push({
      scriptHash: a.budgetHash,
      data: spendingPeriodStateToData({ period: 0, accSpend: 0 }),
    });
  }
  // The deposit guard is added by a second transaction (`setDepositGuard`):
  // registering it at mint, with the three spenders, would exceed the
  // 16 KB transaction limit.
  return { spenders, depositors: [] };
}

// --------------------------------------------------------- datum decoding

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  map?: { k: PlutusJson; v: PlutusJson }[];
  list?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

/** Plutus JSON (as Mesh decodes it) back into Mesh `Data`. */
function jsonToData(j: PlutusJson): Data {
  if (j.int !== undefined) return BigInt(j.int);
  if (j.bytes !== undefined) return j.bytes;
  if (j.list !== undefined) return j.list.map(jsonToData);
  if (j.map !== undefined) {
    return new Map(j.map.map(({ k, v }) => [jsonToData(k), jsonToData(v)]));
  }
  if (typeof j.constructor === "number" || typeof j.constructor === "bigint") {
    return { alternative: Number(j.constructor), fields: (j.fields ?? []).map(jsonToData) };
  }
  throw new Error("Unsupported Plutus data");
}

/** Decode a wallet UTxO's inline datum. */
export function decodeWalletDatum(datumCbor: string): WalletDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [spenders, depositors] = json.fields ?? [];
  const pairs = (m?: PlutusJson) =>
    (m?.map ?? []).map(({ k, v }) => ({ scriptHash: k.bytes!, data: jsonToData(v) }));
  return { spenders: pairs(spenders), depositors: pairs(depositors) };
}

/** The daily budget's `{ period, accSpend }` state, from its `Data`. */
function periodState(data: Data): { period: number; accSpend: number } {
  const constr = data as { fields: bigint[] };
  return { period: Number(constr.fields[0]), accSpend: Number(constr.fields[1]) };
}

// -------------------------------------------------------------- the value

/** A UTxO's value as a unit → quantity map. */
export function valueOf(utxo: UTxO): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const { unit, quantity } of utxo.output.amount) {
    out.set(unit, (out.get(unit) ?? 0n) + BigInt(quantity));
  }
  return out;
}

function toAssets(value: Map<string, bigint>): Asset[] {
  return [...value.entries()]
    .filter(([, q]) => q > 0n)
    .map(([unit, q]) => ({ unit, quantity: q.toString() }));
}

/** What a payment takes out of the wallet: the outflow the guard measures. */
export function outflowOf(payment: Asset[]): Outflow {
  const out: Outflow = {};
  for (const { unit, quantity } of payment) {
    out[unit] = (out[unit] ?? 0n) + BigInt(quantity);
  }
  return out;
}

/**
 * Some indexers (Yaci Store among them) report a `data_hash` for an inline
 * datum that is not the hash of the datum bytes they return, which Mesh
 * rightly refuses. For an inline datum the bytes are what scripts see, so
 * take the hash from them.
 */
export function normalizeUtxo(utxo: UTxO): UTxO {
  const data = utxo.output.plutusData;
  if (!data) return utxo;
  return { ...utxo, output: { ...utxo.output, dataHash: resolveDataHash(data, "CBOR") } };
}

// ------------------------------------------------------------- the account

export type TopeInput = {
  provider: TopeProvider;
  network: NetworkInput;
  deployment: TopeDeployment;
};

export type PayResult = {
  built: BuiltTx;
  /** Whether a human co-signature is required before it can be submitted. */
  needsApproval: boolean;
  reason: string | null;
  outflow: Outflow;
  /** The validity upper bound (POSIX ms): it must land, approved, by then. */
  expiresAt: number;
};

export class TopeAccount {
  readonly deployment: TopeDeployment;
  readonly derived: DerivedAccount;
  private readonly provider: TopeProvider;
  private readonly network: NetworkInput;
  private readonly builder: TxBuilder;

  constructor(input: TopeInput) {
    this.deployment = input.deployment;
    this.provider = input.provider;
    this.network = input.network;
    this.derived = deriveAccount(input.deployment);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  get policy(): TopePolicy {
    return this.deployment.policy;
  }

  /** The control Settings, driven through the template's Settings bindings. */
  control(wallet: TxWallet): ProtocolSettings {
    return new ProtocolSettings({
      provider: this.provider,
      wallet,
      network: this.network,
      deployment: settingsDeployment(this.deployment.controlSeed, this.deployment.adminKeyHash),
    });
  }

  async walletUtxo(): Promise<UTxO> {
    const utxos = await this.provider.fetchAddressUTxOs(
      this.derived.walletAddress,
      this.derived.walletUnit,
    );
    const utxo = utxos.find((u) =>
      u.output.amount.some((a) => a.unit === this.derived.walletUnit),
    );
    if (!utxo) throw new Error(`Tope wallet not found at ${this.derived.walletAddress}`);
    return normalizeUtxo(utxo);
  }

  async configUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, {
      policyId: this.derived.configPolicy,
      tokenName: SETTINGS_TOKEN_NAME,
      address: this.derived.configAddress,
    });
    if (!utxo) throw new Error("Tope config Settings not found");
    return normalizeUtxo(utxo);
  }

  async controlUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.derived.controlRef);
    if (!utxo) throw new Error("Tope control Settings not found");
    return normalizeUtxo(utxo);
  }

  /** The published reference scripts still on chain, by script hash. */
  async referenceUtxos(): Promise<Map<string, UTxO>> {
    const found = new Map<string, UTxO>();
    const refs = this.deployment.referenceScripts ?? {};
    await Promise.all(
      Object.entries(refs).map(async ([hash, ref]) => {
        try {
          const [utxo] = await this.provider.fetchUTxOs(ref.txHash, ref.outputIndex);
          if (utxo?.output.scriptRef) found.set(hash, utxo);
        } catch {
          // Gone or unreadable: the script is attached instead.
        }
      }),
    );
    return found;
  }

  /** The chain's current time (POSIX ms), from the latest block. */
  now(): Promise<number> {
    return chainTime(this.provider);
  }

  /**
   * Wait until a transaction someone else submitted (an x402 facilitator, an
   * approver) is on chain, then drop Mesh's cached UTxOs so the next build
   * does not spend what it spent.
   */
  async awaitTx(txHash: string, timeoutMs = 90_000, pollMs = 2500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await this.provider.fetchTxInfo(txHash);
        break;
      } catch {
        if (Date.now() > deadline) throw new Error(`Transaction ${txHash} was not seen on chain in time`);
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }
    CachedFetcher.wrap(this.provider).clearVolatile();
  }

  /** Resolve once the chain's time has reached `ms`. */
  async waitForChainTime(ms: number, pollMs = 5000): Promise<void> {
    while ((await this.now()) < ms) await new Promise((r) => setTimeout(r, pollMs));
  }

  /** Is the kill switch on? */
  async isFrozen(): Promise<boolean> {
    const utxo = await this.controlUtxo();
    const json = deserializeDatum<PlutusJson>(utxo.output.plutusData!);
    const flag = json.fields?.[0]?.fields?.[0]?.constructor;
    return Number(flag) === 1;
  }

  /** Wallet balance, without the NFT. */
  async balance(): Promise<Asset[]> {
    const value = valueOf(await this.walletUtxo());
    value.delete(this.derived.walletUnit);
    return toAssets(value);
  }

  /** The daily budget left today, if the account has one. */
  async budgetLeft(now?: number): Promise<bigint | null> {
    const { budgetHash } = this.derived;
    const max = this.policy.dailyLovelaceBudget;
    if (!budgetHash || max === undefined) return null;
    const datum = decodeWalletDatum((await this.walletUtxo()).output.plutusData!);
    const entry = datum.spenders.find((s) => s.scriptHash === budgetHash);
    const state = entry ? periodState(entry.data) : { period: 0, accSpend: 0 };
    const t = now ?? (await chainTime(this.provider));
    const period = (Math.floor(t / DAY_MS) + 1) * DAY_MS;
    const spent = state.period === period ? BigInt(state.accSpend) : 0n;
    return max - spent;
  }

  /**
   * Add funds to the wallet. When the account lists depositors, the payer
   * must be one of them: the deposit guard checks the signature on chain, so
   * an outsider cannot move the wallet's UTxO under a pending approval or
   * fill it with junk tokens. Accounts without the list accept any deposit.
   */
  async deposit(payer: TxWallet, assets: Asset[]): Promise<BuiltTx> {
    const walletUtxo = await this.walletUtxo();
    const datum = decodeWalletDatum(walletUtxo.output.plutusData!);
    // The guard applies once the wallet lists it (see `setDepositGuard`).
    const listed = datum.depositors.some((d) => d.scriptHash === this.derived.depositGuardHash);
    const guard = listed ? this.derived.depositGuard : null;
    const parts: PartEntry[] = [
      walletDepositParts({
        script: this.derived.walletScript,
        walletUtxo,
        datum,
        deposit: assets,
        depositorScripts: guard ? [guard] : [],
      }),
    ];
    if (guard) {
      const { changeAddress } = await this.builder.readPayer(payer);
      const keyHash = keyHashOf(changeAddress);
      if (!(this.policy.depositors ?? []).includes(keyHash)) {
        throw new Error(
          "This wallet accepts deposits only from the account's admin or approvers. Connect one of them to add funds.",
        );
      }
      // The guard reads the transaction's required signers.
      parts.push([guardPart.pubKey({ keyHash })]);
    }
    return this.builder.build(parts, { payer });
  }

  /**
   * Build a payment out of the wallet, signed by nobody yet. The agent's
   * wallet pays the fee and provides collateral; `signers` are the key
   * hashes the transaction will require (the agent, plus approvers when the
   * guard needs them).
   */
  async buildPayment(input: {
    payer: TxWallet;
    to: string;
    assets: Asset[];
    approvers?: string[];
    /** Validity window; longer gives approvers more time. Default 3 min. */
    ttlMs?: number;
    /**
     * The payer's id for what is paid (an invoice number). Written into the
     * transaction so a later run can tell it was paid.
     */
    reference?: string;
    /** The agent's note, written into the transaction under its signature. */
    memo?: string;
  }): Promise<PayResult> {
    // Checked before any chain read: a bad reference or an oversized memo is
    // the caller's mistake, not the chain's. A payment with neither carries
    // no message, exactly as before (x402 payments among them).
    const messageLines =
      input.reference !== undefined || input.memo
        ? paymentMessageLines({ reference: input.reference, memo: input.memo })
        : null;
    const [walletUtxo, configUtxo, controlUtxo, frozen, now] = await Promise.all([
      this.walletUtxo(),
      this.configUtxo(),
      this.controlUtxo(),
      this.isFrozen(),
      chainTime(this.provider),
    ]);

    const outflow = outflowOf(input.assets);
    const decision = needsApproval(outflow, this.policy.allowances, frozen, {
      to: payeeOf(input.to),
      payees: this.policy.payees,
    });

    // What stays in the wallet: everything minus the payment. The NFT and
    // the minimum ADA must stay.
    const value = valueOf(walletUtxo);
    for (const [unit, q] of Object.entries(outflow)) {
      const left = (value.get(unit) ?? 0n) - q;
      if (left < 0n) throw new Error(`The wallet does not hold enough ${unit}`);
      value.set(unit, left);
    }
    if ((value.get(LOVELACE) ?? 0n) < WALLET_MIN_LOVELACE) {
      throw new Error(
        `The wallet must keep at least ${WALLET_MIN_LOVELACE} lovelace next to its NFT`,
      );
    }

    // The daily budget state advances with every spend. Both validity bounds
    // must fall inside the same UTC day.
    const datum = decodeWalletDatum(walletUtxo.output.plutusData!);
    const validFrom = now;
    const dayEnd = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
    const validUntil = Math.min(now + (input.ttlMs ?? PAYMENT_TTL_MS), dayEnd);
    if (this.derived.budgetHash) {
      const entry = datum.spenders.find((s) => s.scriptHash === this.derived.budgetHash);
      const state = entry ? periodState(entry.data) : { period: 0, accSpend: 0 };
      const spend = Number(outflow[LOVELACE] ?? 0n);
      const accSpend = (state.period === dayEnd ? state.accSpend : 0) + spend;
      const max = Number(this.policy.dailyLovelaceBudget);
      if (accSpend > max) {
        throw new Error(
          `Over the daily budget: ${accSpend} of ${max} lovelace. No approval can lift it; ` +
            "the admin has to change the policy.",
        );
      }
      for (const s of datum.spenders) {
        if (s.scriptHash === this.derived.budgetHash) {
          s.data = spendingPeriodStateToData({ period: dayEnd, accSpend });
        }
      }
    }

    const signers = [this.policy.agentKeyHash];
    if (decision.required) {
      const approvers = input.approvers ?? this.policy.approvers.slice(0, this.policy.quorum);
      for (const a of approvers) if (!signers.includes(a)) signers.push(a);
    }

    // The library's `walletSpendParts`, with every script read by reference
    // when the account has published it: the transaction stays far below the
    // 16 KB limit and the fee drops.
    const refs = await this.referenceUtxos();
    const scriptInput = (script: PlutusScript) => {
      const hash = resolveScriptHash(script.code, script.version);
      const ref = refs.get(hash);
      return ref ? { reference: ref, scriptHash: hash } : script;
    };
    const parts: PartEntry[] = [
      signers.map((keyHash) => guardPart.pubKey({ keyHash })),
      this.derived.spenderScripts.map((script) =>
        withdrawal.plutus({
          script: scriptInput(script),
          redeemer: { data: mConStr0([]) },
          amount: 0n,
          rewardAddress: withdrawalScriptAddress(script, this.deployment.networkId),
        }),
      ),
      validity({ from: validFrom, until: validUntil }),
      spend.plutus({
        utxo: walletUtxo,
        script: scriptInput(this.derived.walletScript),
        redeemer: { data: walletSpendRedeemer() },
      }),
      referenceInput({ utxo: configUtxo }),
      referenceInput({ utxo: controlUtxo }),
      output({ address: input.to, value: input.assets }),
      output({
        label: "wallet",
        address: walletUtxo.output.address,
        value: toAssets(value),
        datum: { type: "inline", data: walletDatumToData(datum) },
      }),
      // A CIP-20 message: the marker, the reference, the memo. The body
      // commits to its hash, so the agent's signature (and an approver's)
      // covers it. No script reads it.
      ...(messageLines ? [message({ text: messageLines })] : []),
    ];
    const built = await this.builder.build(parts, { payer: input.payer });
    return {
      built,
      needsApproval: decision.required,
      reason: decision.reason,
      outflow,
      expiresAt: validUntil,
    };
  }

  // What history scans learned, per transaction hash. A transaction in a
  // block does not change, so neither expires; a rollback deep enough to
  // undo one is not something a payment agent can guard against here.
  private readonly messageCache = new Map<string, PaymentMessage | null>();
  private readonly payoutCache = new Map<string, boolean>();

  /**
   * Has this wallet already paid `reference`? Reads the wallet address's own
   * history, newest first, at most `PAID_REFERENCE_SCAN` transactions, and
   * returns the newest payment whose message carries the reference.
   *
   * Only a transaction that spent the wallet and took value out of it counts:
   * anyone can send ADA to the wallet's address, or deposit into it, with a
   * message of their choosing, but only the agent, an approver or the admin
   * can make the wallet pay. A transaction whose script failed (only its
   * collateral was taken) paid nothing and does not count either.
   *
   * It reads the indexer's Blockfrost-style API, which Blockfrost, Demeter
   * and Yaci Store all serve: `addresses/{a}/transactions`, then
   * `txs/{h}/metadata` (falling back to `txs/{h}/cbor`), and for a match
   * `txs/{h}` and `txs/{h}/utxos`. It fails closed: when the history cannot
   * be read it throws, so the caller pays nothing rather than maybe twice.
   *
   * A payment still waiting for a block or for its approvers is not in the
   * history. Asking again builds a second transaction on the same wallet
   * UTxO, and the ledger lets only one of them land.
   */
  async findPaidReference(reference: string): Promise<{ txHash: string } | null> {
    validateReference(reference);
    const address = this.derived.walletAddress;
    const cannot = (what: string, cause: unknown) =>
      new Error(
        `Could not ${what}, so Tope cannot tell whether reference ${reference} was already paid. ` +
          "Nothing was paid. Check the chain provider and try again." +
          (cause === undefined ? "" : ` (${cause instanceof Error ? cause.message : String(cause)})`),
        { cause },
      );

    // The wallet always has history (at least its mint), so an error or an
    // empty answer here means the provider cannot be read, not "never paid".
    let hashes: string[];
    try {
      const page: unknown = await this.provider.get(
        `addresses/${address}/transactions?page=1&count=${PAID_REFERENCE_SCAN}&order=desc`,
      );
      if (!Array.isArray(page)) throw new Error("the provider's answer is not a list of transactions");
      hashes = page.map((e: { tx_hash?: unknown }) => e?.tx_hash) as string[];
      if (hashes.length === 0 || !hashes.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) {
        throw new Error("the provider returned no usable transaction hashes for this wallet");
      }
    } catch (e) {
      throw cannot("read this wallet's transaction history", e);
    }

    for (let i = 0; i < hashes.length; i += SCAN_CONCURRENCY) {
      const batch = hashes.slice(i, i + SCAN_CONCURRENCY);
      const messages = await Promise.all(
        batch.map((h) =>
          this.paymentMessageOf(h).catch((e: unknown) => {
            throw cannot(`read the message of transaction ${h}`, e);
          }),
        ),
      );
      for (const [j, h] of batch.entries()) {
        if (messages[j]?.reference !== reference) continue;
        let payout: boolean;
        try {
          payout = await this.isWalletPayout(h);
        } catch (e) {
          throw cannot(`check transaction ${h}, which names this reference`, e);
        }
        if (payout) return { txHash: h };
      }
    }
    return null;
  }

  /** The Tope message a transaction on chain carries, or null. */
  private async paymentMessageOf(txHash: string): Promise<PaymentMessage | null> {
    if (this.messageCache.has(txHash)) return this.messageCache.get(txHash)!;
    let message: PaymentMessage | null;
    try {
      const entries: unknown = await this.provider.get(`txs/${txHash}/metadata`);
      // Anything but a list is not an answer we understand: fail, don't skip.
      if (!Array.isArray(entries)) throw new Error("the metadata answer is not a list");
      message = paymentMessageFromMetadata(entries);
    } catch (first) {
      // An indexer without the metadata endpoint may still serve the
      // transaction's bytes; read the message from its auxiliary data.
      try {
        const answer = (await this.provider.get(`txs/${txHash}/cbor`)) as { cbor?: unknown };
        if (typeof answer?.cbor !== "string") throw first;
        const read = signedMessageOf(answer.cbor);
        message = read.kind === "signed" ? read.message : null;
      } catch {
        throw first;
      }
    }
    this.messageCache.set(txHash, message);
    return message;
  }

  /**
   * Did this transaction make the wallet pay? True when it spent the wallet
   * UTxO (the NFT went in), put the wallet back (the NFT came out) holding
   * less of some asset, and its scripts succeeded.
   */
  private async isWalletPayout(txHash: string): Promise<boolean> {
    const cached = this.payoutCache.get(txHash);
    if (cached !== undefined) return cached;
    type IndexerUtxo = {
      address?: string;
      amount?: { unit: string; quantity: string }[];
      collateral?: boolean;
      reference?: boolean;
    };
    const [info, utxos] = await Promise.all([
      this.provider.fetchTxInfo(txHash),
      this.provider.get(`txs/${txHash}/utxos`) as Promise<{ inputs?: IndexerUtxo[]; outputs?: IndexerUtxo[] }>,
    ]);
    if (!Array.isArray(utxos?.inputs) || !Array.isArray(utxos?.outputs)) {
      throw new Error("the provider's answer has no inputs and outputs");
    }
    const { walletAddress, walletUnit } = this.derived;
    const isWallet = (u: IndexerUtxo) =>
      u.address === walletAddress && (u.amount ?? []).some((a) => a.unit === walletUnit);
    const before = utxos.inputs.find((u) => isWallet(u) && !u.collateral && !u.reference);
    const after = utxos.outputs.find(isWallet);
    let payout = false;
    if (info.validContract !== false && before && after) {
      const held = (u: IndexerUtxo, unit: string) =>
        (u.amount ?? []).filter((a) => a.unit === unit).reduce((n, a) => n + BigInt(a.quantity), 0n);
      payout = (before.amount ?? []).some((a) => held(after, a.unit) < held(before, a.unit));
    }
    this.payoutCache.set(txHash, payout);
    return payout;
  }

  /**
   * What each of these inputs holds on chain, or null when the chain does
   * not know it. The approver's check reads a transaction's inputs from the
   * chain with this, never from the request that carries the transaction.
   */
  async resolveInputs(
    refs: { txHash: string; outputIndex: number }[],
  ): Promise<({ address: string; value: Record<string, bigint> } | null)[]> {
    return Promise.all(
      refs.map(async (ref) => {
        const found = await this.provider.fetchUTxOs(ref.txHash, ref.outputIndex).catch(() => []);
        const utxo = found.find((u) => u.input.txHash === ref.txHash && u.input.outputIndex === ref.outputIndex);
        if (!utxo) return null;
        const value: Record<string, bigint> = {};
        for (const a of utxo.output.amount) value[a.unit] = (value[a.unit] ?? 0n) + BigInt(a.quantity);
        return { address: utxo.output.address, value };
      }),
    );
  }

  /** Restore a pending payment so an approver can sign it. */
  restore(json: BuiltTxJSON): Promise<BuiltTx> {
    return this.builder.restore(json);
  }

  /** Whether the wallet on chain lists the deposit guard right now. */
  async depositGuardActive(): Promise<boolean> {
    const walletUtxo = await this.walletUtxo();
    const datum = decodeWalletDatum(walletUtxo.output.plutusData!);
    return datum.depositors.some((d) => d.scriptHash === this.derived.depositGuardHash);
  }

  /**
   * The admin turns the deposit guard on or off: one `UpdatePermissions`
   * that adds the guard to the wallet's `depositors` map and registers it,
   * or removes and unregisters it. On: only the account's depositors can add
   * funds. Off is needed before closing (see `closeAccount`).
   */
  async setDepositGuard(admin: TxWallet, on: boolean): Promise<BuiltTx> {
    const guard = this.derived.depositGuard;
    const hash = this.derived.depositGuardHash;
    if (!guard || !hash) throw new Error("This account's policy lists no depositors, so it has no deposit guard.");
    const walletUtxo = await this.walletUtxo();
    const datum = decodeWalletDatum(walletUtxo.output.plutusData!);
    const listed = datum.depositors.some((d) => d.scriptHash === hash);
    if (listed === on) throw new Error(`The deposit guard is already ${on ? "on" : "off"}.`);
    return this.builder.build(
      walletUpdatePermissionsParts({
        script: this.derived.walletScript,
        walletUtxo,
        newDatum: {
          spenders: datum.spenders,
          depositors: on ? [{ scriptHash: hash, data: 0 as Data }] : [],
        },
        admin: { kind: "key", hash: this.deployment.adminKeyHash },
        ...(on ? { registerScripts: [guard] } : { deregisterScripts: [guard] }),
      }),
      { payer: admin },
    );
  }

  /** Wait until the wallet on chain lists the deposit guard, or no longer does. */
  private async awaitDepositGuard(on: boolean, timeoutMs = 180_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const active = await this.depositGuardActive().catch(() => !on);
      if (active === on) return;
      if (Date.now() > until) throw new Error("The wallet did not show the deposit guard change in time; check the chain and try again.");
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }

  /** Turn the deposit guard on and wait for the chain to show it. */
  async restrictDeposits(admin: TxWallet, submit: (built: BuiltTx) => Promise<unknown>): Promise<void> {
    await submit(await this.setDepositGuard(admin, true));
    await this.awaitDepositGuard(true);
  }

  /**
   * Close the account, in as many transactions as it takes: the deposit
   * guard is removed first when the wallet lists it (unregistering it with
   * the three spenders would not fit one transaction), then the wallet is
   * closed. `submit` signs, submits and waits for each. Returns the hash of
   * the closing transaction.
   */
  async closeAccount(admin: TxWallet, submit: (built: BuiltTx) => Promise<unknown>): Promise<string> {
    if (await this.depositGuardActive()) {
      await submit(await this.setDepositGuard(admin, false));
      await this.awaitDepositGuard(false);
    }
    const closing = await this.close(admin);
    await submit(closing);
    return closing.txHash;
  }

  /**
   * The closing transaction alone: the admin takes every remaining asset.
   * The deposit guard must be off; `closeAccount` does both steps.
   */
  async close(admin: TxWallet): Promise<BuiltTx> {
    if (await this.depositGuardActive()) {
      throw new Error("Remove the deposit guard before closing: use closeAccount, which does both steps.");
    }
    return this.builder.build(
      walletCloseParts({
        script: this.derived.walletScript,
        walletTokenName: this.deployment.walletTokenName,
        walletUtxo: await this.walletUtxo(),
        admin: { kind: "key", hash: this.deployment.adminKeyHash },
        deregisterScripts: this.derived.spenderScripts,
      }),
      { payer: admin },
    );
  }
}

// ------------------------------------------------------------- creation

/**
 * ADA an output carrying `script` as a reference script must hold: the
 * ledger's 4 310 lovelace per byte over the output's size, with margin.
 */
export function referenceMinLovelace(script: PlutusScript): bigint {
  return BigInt(Math.ceil((script.code.length / 2 + 500) * 4310)) + 1_000_000n;
}

/**
 * Publish the wallet's scripts as reference scripts, in outputs at the
 * admin's own address: they stay the admin's (an ordinary wallet spends a
 * reference-script UTxO only as a last resort), and payments read them
 * instead of carrying them. Two transactions, to keep each well under the
 * size limit. Returns the deployment with `referenceScripts` filled in.
 */
export async function publishReferenceScripts(input: {
  provider: TopeProvider;
  network: NetworkInput;
  admin: TxWallet;
  deployment: TopeDeployment;
  submit: (built: BuiltTx) => Promise<void>;
}): Promise<TopeDeployment> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const derived = deriveAccount(input.deployment);
  const { changeAddress } = await builder.readPayer(input.admin);
  const groups = [
    [derived.walletScript, derived.feeCap],
    [derived.guard, ...(derived.budget ? [derived.budget] : [])],
  ];
  const referenceScripts: Record<string, OutRef> = { ...(input.deployment.referenceScripts ?? {}) };
  for (const group of groups) {
    const built = await builder.build(
      group.map((script, i) =>
        output({
          label: `ref${i}`,
          address: changeAddress,
          value: { lovelace: referenceMinLovelace(script) },
          scriptRef: script,
        }),
      ),
      { payer: input.admin },
    );
    await input.submit(built);
    group.forEach((script, i) => {
      const out = built.outputs.find((o) => o.label === `ref${i}`);
      if (!out) throw new Error("Reference script output not found in the built transaction");
      referenceScripts[resolveScriptHash(script.code, script.version)] = {
        txHash: built.txHash,
        outputIndex: out.outputIndex,
      };
    });
  }
  return { ...input.deployment, referenceScripts };
}

/**
 * `walletMintParts` puts 1.5 ADA next to the wallet NFT, the library's
 * default, which is below the minimum for a datum holding three spender
 * scripts. Replace that output (its last part) with one holding
 * `WALLET_MIN_LOVELACE`, under the same label the mint redeemer points at.
 */
function withWalletLovelace(
  parts: PartEntry[],
  derived: DerivedAccount,
  datum: WalletDatum,
): PartEntry[] {
  const replaced = parts.slice(0, -1);
  replaced.push(
    output({
      label: "wallet",
      address: derived.walletAddress,
      value: { lovelace: WALLET_MIN_LOVELACE, [derived.walletUnit]: 1n },
      datum: { type: "inline", data: walletDatumToData(datum) },
    }),
  );
  return replaced;
}

/** The payment key hash behind an address. */
export function keyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key`);
  return pubKeyHash;
}

/**
 * Create an account in three transactions, all paid and signed by the admin:
 *
 *   1. launch the config Settings (the wallet's M-of-N floor);
 *   2. launch the control Settings (the kill switch);
 *   3. mint the wallet with its spender scripts registered.
 *
 * `submit` signs, submits and waits for a built transaction; it lets the
 * caller choose how (a Node wallet in tests, a browser wallet in the app).
 */
export async function createAccount(input: {
  provider: TopeProvider;
  network: NetworkInput;
  admin: TxWallet;
  policy: TopePolicy;
  walletTokenName?: string;
  submit: (built: BuiltTx) => Promise<void>;
  /**
   * Native-token allowances have no daily cap on chain (the period limit
   * covers ADA only). An account with one is refused unless its owner says
   * here that they accept that.
   */
  acceptUncappedTokenAllowances?: boolean;
  /** Called after each step, e.g. to save progress. */
  onStep?: (step: "settings" | "wallet" | "deposits", deployment: Partial<TopeDeployment>) => void;
}): Promise<TopeDeployment> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
  const { utxos, changeAddress } = await builder.readPayer(input.admin);
  const adminKeyHash = keyHashOf(changeAddress);
  // Refuse a policy that defeats the account before anything is submitted.
  const { errors } = policyProblems(input.policy, adminKeyHash);
  if (errors.length > 0) throw new Error(`This policy cannot be used: ${errors.join(" ")}`);
  if (!input.acceptUncappedTokenAllowances && input.policy.allowances.some((a) => a.unit !== "lovelace" && a.unit !== "" && a.max > 0n)) {
    throw new Error(
      "This policy gives the agent a native-token allowance, and tokens have no daily cap: a compromised agent could repeat " +
        "token payments within the allowance to its listed payees. Leave tokens to the approvers (no token allowance), or " +
        "accept this explicitly (acceptUncappedTokenAllowances).",
    );
  }
  // Deposits are restricted unless the caller says otherwise: by default the
  // admin and the approvers may add funds, and nobody else. An explicit empty
  // list leaves deposits open.
  const policy: TopePolicy = {
    ...input.policy,
    depositors: input.policy.depositors ?? [...new Set([adminKeyHash, ...input.policy.approvers])],
  };

  // Three distinct seeds from the admin's UTxOs, largest first: two for the
  // Settings now, one kept back for the wallet, which the Settings
  // transaction must not select.
  const sorted = [...utxos].sort((a, b) =>
    b.value.lovelace > a.value.lovelace ? 1 : b.value.lovelace < a.value.lovelace ? -1 : 0,
  );
  if (sorted.length < 3) {
    throw new Error("The admin wallet needs at least three UTxOs to seed an account");
  }
  const [configSeed, controlSeed, walletSeed] = sorted
    .slice(0, 3)
    .map((u) => ({ txHash: u.txHash, outputIndex: u.outputIndex }));
  const deployment: TopeDeployment = {
    version: 1,
    networkId,
    adminKeyHash,
    walletTokenName: input.walletTokenName ?? DEFAULT_WALLET_TOKEN_NAME,
    walletSeed: walletSeed!,
    configSeed: configSeed!,
    controlSeed: controlSeed!,
    policy,
  };
  const derived = deriveAccount(deployment);
  const same = (u: { txHash: string; outputIndex: number }, ref: OutRef) =>
    u.txHash === ref.txHash && u.outputIndex === ref.outputIndex;
  const seedUtxo = (ref: OutRef) => toMeshUtxo(utxos.find((u) => same(u, ref))!);
  const admin = { kind: "key", hash: adminKeyHash } as const;

  // 1. The config Settings, then the control Settings: the Settings
  //    validator accepts one settings NFT minted per transaction. Neither may
  //    select the seed kept back for the wallet.
  const members = [...new Set([input.policy.agentKeyHash, ...input.policy.approvers])];
  const keepSeeds = (u: { txHash: string; outputIndex: number }) =>
    !same(u, deployment.walletSeed) && !same(u, deployment.controlSeed);
  await input.submit(
    await builder.build(
      launchParts({
        script: derived.configScript,
        seedUtxo: seedUtxo(deployment.configSeed),
        datum: {
          current: walletConfigToData({ members, threshold: 1 }),
          next: null,
          nextApply: null,
        },
        applyAuth: admin,
        networkId,
      }),
      { payer: input.admin, canSelect: keepSeeds },
    ),
  );
  const afterConfig = await builder.readPayer(input.admin);
  const controlSeedUtxo = afterConfig.utxos.find((u) => same(u, deployment.controlSeed));
  if (!controlSeedUtxo) throw new Error("The control seed was spent before its launch");
  await input.submit(
    await builder.build(
      launchParts({
        script: settingsTypedScriptFor(settingsDeployment(deployment.controlSeed, adminKeyHash)),
        seedUtxo: toMeshUtxo(controlSeedUtxo),
        datum: { current: protocolSettingsData(false), next: null, nextApply: null },
        applyAuth: admin,
        networkId,
      }),
      { payer: input.admin, canSelect: (u) => !same(u, deployment.walletSeed) },
    ),
  );
  input.onStep?.("settings", deployment);

  // 2. The wallet, with its scripts registered.
  const fresh = await builder.readPayer(input.admin);
  const walletSeedUtxo = fresh.utxos.find((u) => same(u, deployment.walletSeed));
  if (!walletSeedUtxo) {
    throw new Error("The wallet seed was spent before the wallet could be minted");
  }
  const walletTx = await builder.build(
    withWalletLovelace(
      walletMintParts({
        script: derived.walletScript,
        walletTokenName: deployment.walletTokenName,
        seedUtxo: toMeshUtxo(walletSeedUtxo),
        datum: initialWalletDatum(derived),
        admin,
        registerScripts: derived.spenderScripts,
        networkId,
      }),
      derived,
      initialWalletDatum(derived),
    ),
    { payer: input.admin },
  );
  await input.submit(walletTx);
  input.onStep?.("wallet", deployment);

  // 3. Restrict deposits to the account's depositors. Until this lands the
  //    wallet accepts any deposit, as accounts without the guard do; if it
  //    fails, `restrictDeposits` can be run again on the saved account.
  if (derived.depositGuard) {
    const account = new TopeAccount({ provider: input.provider, network: input.network, deployment });
    const until = Date.now() + 180_000;
    while (!(await account.walletUtxo().then(() => true, () => false))) {
      if (Date.now() > until) throw new Error("The new wallet did not appear on chain in time.");
      await new Promise((r) => setTimeout(r, 2_000));
    }
    await account.restrictDeposits(input.admin, input.submit);
    input.onStep?.("deposits", deployment);
  }
  return deployment;
}

