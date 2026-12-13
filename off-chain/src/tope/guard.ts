import {
  applyParamsToScript,
  type Data,
  deserializeAddress,
  mConStr0,
  mConStr1,
  type PlutusScript,
  resolveScriptHash,
} from "@meshsdk/core";

import { findValidator, type Blueprint } from "../common.js";
import { bundledBlueprint } from "../blueprint.generated.js";

// Off-chain bindings for the `tope_guard` withdraw-0 spender script
// (../../on-chain/validators/tope_guard.ak). The rule lives on chain; this
// module builds the parameterised script and mirrors the rule in TypeScript
// so an agent can tell, before it builds anything, whether a payment needs a
// human co-signature.

/** The unit of lovelace in Mesh `Asset` lists. */
export const LOVELACE = "lovelace";

/**
 * How much of one asset class the agent may move per transaction on its own.
 * `unit` is `"lovelace"` or a policy id followed by the hex asset name.
 */
export type Allowance = { unit: string; max: bigint };

/**
 * Someone the agent may pay on its own, by payment credential: a key hash or
 * a script hash (a merchant's escrow contract, say). Staking parts are not
 * compared.
 */
export type Payee = { kind: "key" | "script"; hash: string };

/** The payee behind an address (its payment credential). */
export function payeeOf(address: string): Payee {
  const parts = deserializeAddress(address);
  if (parts.pubKeyHash) return { kind: "key", hash: parts.pubKeyHash };
  if (parts.scriptHash) return { kind: "script", hash: parts.scriptHash };
  throw new Error(`No payment credential in ${address}`);
}

/** Same payee: same kind of credential and same hash. */
export function samePayee(a: Payee, b: Payee): boolean {
  return a.kind === b.kind && a.hash.toLowerCase() === b.hash.toLowerCase();
}

export type GuardParams = {
  /** Script hash of the smart wallet (its payment credential and NFT policy). */
  walletHash: string;
  /** Hex asset name of the wallet's identifying NFT. */
  walletTokenName: string;
  /** Policy id (script hash) of the control Settings instance: the kill switch. */
  controlPolicy: string;
  /** Hex asset name of the control Settings NFT. */
  controlTokenName: string;
  /** Payment key hashes of the humans who can approve. */
  approvers: string[];
  /** How many distinct approvers must sign when approval is needed. */
  quorum: number;
  /** Per-transaction allowances for the agent acting alone. */
  allowances: Allowance[];
  /** Whom the agent may pay alone; empty means anyone. */
  payees?: Payee[];
};

/** Split a unit into the on-chain (policy id, asset name) pair. */
export function splitUnit(unit: string): { policy: string; name: string } {
  if (unit === LOVELACE || unit === "") return { policy: "", name: "" };
  return { policy: unit.slice(0, 56), name: unit.slice(56) };
}

/** `Credential::Script(hash)`: the second constructor of `Credential`. */
function scriptCredential(hash: string): Data {
  return mConStr1([hash]);
}

/** A payee as an on-chain `Credential`. */
export function payeeToData(p: Payee): Data {
  return p.kind === "key" ? mConStr0([p.hash]) : mConStr1([p.hash]);
}

/** `Allowance { policy, name, max }` as Plutus data. */
export function allowanceToData(a: Allowance): Data {
  const { policy, name } = splitUnit(a.unit);
  return mConStr0([policy, name, a.max]);
}

/** The guard's parameters, in the order the validator declares them. */
export function guardParamsToData(p: GuardParams): Data[] {
  return [
    scriptCredential(p.walletHash),
    p.walletTokenName,
    p.controlPolicy,
    p.controlTokenName,
    p.approvers,
    p.quorum,
    p.allowances.map(allowanceToData),
    (p.payees ?? []).map(payeeToData),
  ];
}

/** Check the parameters the way the guard's `publish` handler will. */
export function guardParamsProblem(p: GuardParams): string | null {
  const distinct = new Set(p.approvers).size;
  if (p.quorum <= 0) return "quorum must be at least 1";
  if (p.quorum > distinct) return `quorum ${p.quorum} exceeds the ${distinct} distinct approvers`;
  if (p.allowances.some((a) => a.max < 0n)) return "allowances cannot be negative";
  const units = p.allowances.map((a) => splitUnit(a.unit));
  const keys = new Set(units.map((u) => `${u.policy}.${u.name}`));
  if (keys.size !== units.length) return "one allowance per asset class";
  return null;
}

/** The compiled, unparameterised guard from the bundled blueprint. */
export function guardCompiledCode(blueprint: Blueprint | null = bundledBlueprint): string {
  if (!blueprint) throw new Error("No blueprint bundled: build the on-chain component first");
  return findValidator(blueprint, "tope_guard.withdraw");
}

/** The guard parameterised for one wallet. */
export function guardScript(p: GuardParams, blueprint?: Blueprint | null): PlutusScript {
  const problem = guardParamsProblem(p);
  if (problem) throw new Error(`Invalid guard parameters: ${problem}`);
  const code = applyParamsToScript(guardCompiledCode(blueprint), guardParamsToData(p), "Mesh");
  return { code, version: "V3" };
}

export function guardHash(p: GuardParams, blueprint?: Blueprint | null): string {
  const script = guardScript(p, blueprint);
  return resolveScriptHash(script.code, script.version);
}

// ---------------------------------------------------------- deposit guard

/** Parameters of `tope_deposit`: who may add funds to one wallet. */
export type DepositGuardParams = {
  walletHash: string;
  walletTokenName: string;
  /** Payment key hashes that may deposit (the admin and the approvers). */
  depositors: string[];
};

/**
 * The deposit guard parameterised for one wallet: a depositor script that
 * lets a deposit through only when one of `depositors` signs it.
 */
export function depositGuardScript(p: DepositGuardParams, blueprint: Blueprint | null = bundledBlueprint): PlutusScript {
  if (!blueprint) throw new Error("No blueprint bundled: build the on-chain component first");
  if (p.depositors.length === 0) throw new Error("Invalid deposit guard: it needs at least one depositor");
  const code = applyParamsToScript(
    findValidator(blueprint, "tope_deposit.withdraw"),
    [scriptCredential(p.walletHash), p.walletTokenName, p.depositors],
    "Mesh",
  );
  return { code, version: "V3" };
}

/** Net outflow per unit: what leaves the wallet in one payment. */
export type Outflow = Record<string, bigint>;

/**
 * Mirror of the on-chain rule: which units of an outflow exceed the agent's
 * allowances. Empty means the agent may pay alone (unless frozen).
 */
export function unitsOverAllowance(outflow: Outflow, allowances: Allowance[]): string[] {
  const limits = new Map(allowances.map((a) => [normalizeUnit(a.unit), a.max]));
  return Object.entries(outflow)
    .filter(([, quantity]) => quantity > 0n)
    .filter(([unit, quantity]) => {
      const max = limits.get(normalizeUnit(unit));
      return max === undefined || quantity > max;
    })
    .map(([unit]) => unit);
}

/** Whether a payment needs human approval under the guard. */
export function needsApproval(
  outflow: Outflow,
  allowances: Allowance[],
  frozen: boolean,
  payment?: { to: Payee; payees?: Payee[] },
): { required: boolean; reason: string | null } {
  if (frozen) return { required: true, reason: "the account is frozen" };
  const reasons: string[] = [];
  const over = unitsOverAllowance(outflow, allowances);
  if (over.length > 0) reasons.push(`over the agent's allowance for ${over.map(describeUnit).join(", ")}`);
  const payees = payment?.payees ?? [];
  if (payment && payees.length > 0 && !payees.some((p) => samePayee(p, payment.to))) {
    reasons.push("the payee is not on the agent's list");
  }
  if (reasons.length === 0) return { required: false, reason: null };
  return { required: true, reason: reasons.join("; ") };
}

function normalizeUnit(unit: string): string {
  return unit === "" ? LOVELACE : unit;
}

export function describeUnit(unit: string): string {
  if (normalizeUnit(unit) === LOVELACE) return "ADA";
  const { policy, name } = splitUnit(unit);
  const ascii = (name.match(/../g) ?? [])
    .map((byte) => String.fromCharCode(parseInt(byte, 16)))
    .join("");
  const printable = /^[\x20-\x7e]+$/.test(ascii) ? ascii : name;
  return `${printable} (${policy.slice(0, 8)}…)`;
}
