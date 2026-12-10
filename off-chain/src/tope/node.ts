import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { type BuiltTx, MeshWallet, type NetworkInput } from "@meshsdk/core";

import {
  type ChainProvider,
  createProvider,
  type GiftCardEnv,
  loadEnv,
  resolveNetwork,
  waitForTx,
} from "../node.js";
import type { TopeDeployment } from "./account.js";

// Node-only helpers for Tope: environment, wallets and the deployment file.
//
//   MNEMONIC          the admin's (human) wallet: creates, approves, freezes
//   AGENT_MNEMONIC    the AI agent's wallet: pays fees, signs payments
//   TOPE_DEPLOYMENT   where the account is saved (default tope.<network>.json)
//   TOPE_DASHBOARD    dashboard base URL for approval links

export type TopeEnv = {
  env: GiftCardEnv;
  provider: ChainProvider;
  network: NetworkInput;
  deploymentPath: string;
  dashboardUrl: string;
};

export async function loadTopeEnv(): Promise<TopeEnv> {
  const result = loadEnv();
  if (!result.ok) {
    throw new Error(`Missing configuration: ${result.missing.join(", ")}. See .env.example.`);
  }
  const provider = createProvider(result.env.provider);
  return {
    env: result.env,
    provider,
    network: await resolveNetwork(result.env, provider),
    deploymentPath: process.env.TOPE_DEPLOYMENT ?? `tope.${result.env.network}.json`,
    dashboardUrl: process.env.TOPE_DASHBOARD ?? "http://localhost:5173",
  };
}

export async function walletFrom(
  t: TopeEnv,
  words: string[] = t.env.mnemonic,
): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId: t.env.networkId,
    fetcher: t.provider,
    submitter: t.provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

export async function agentWallet(t: TopeEnv): Promise<MeshWallet> {
  const raw = (process.env.AGENT_MNEMONIC ?? "").trim();
  if (!raw) throw new Error("AGENT_MNEMONIC is not set");
  return walletFrom(t, raw.split(/\s+/));
}

/** JSON with bigints written as strings tagged `n`. */
export function stringifyDeployment(d: TopeDeployment): string {
  return JSON.stringify(
    d,
    (_k, v) => (typeof v === "bigint" ? `${v.toString()}n` : v),
    2,
  );
}

export function parseDeployment(text: string): TopeDeployment {
  return JSON.parse(text, (_k, v) =>
    typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v,
  ) as TopeDeployment;
}

export function loadDeployment(path: string): TopeDeployment {
  if (!existsSync(path)) throw new Error(`No Tope account at ${path}: run \`just tope-create\``);
  return parseDeployment(readFileSync(path, "utf-8"));
}

export function saveDeployment(path: string, d: TopeDeployment): void {
  writeFileSync(path, `${stringifyDeployment(d)}\n`);
}

/** Sign with the given wallet, submit, and wait until it is on chain. */
export function submitWith(t: TopeEnv, signer: MeshWallet) {
  return async (built: BuiltTx): Promise<void> => {
    await built.sign({ signers: signer });
    await built.submit();
    await waitForTx(t.provider, built.txHash);
  };
}
