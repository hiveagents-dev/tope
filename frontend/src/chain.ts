import {
  BlockfrostProvider,
  customNetwork,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";
import { parseDeployment, type TopeDeployment, type TopeProvider } from "@tope";

// How the dashboard reaches the chain, from Vite env:
//   VITE_NETWORK         preprod | preview | mainnet | devnet
//   VITE_BLOCKFROST_URL  Demeter's Blockfrost-compatible URL (key included)
//   VITE_INDEXER_URL     a local Yaci devnet's API (devnet only)

export const NETWORK = (import.meta.env.VITE_NETWORK ?? "preprod") as
  | "preprod"
  | "preview"
  | "mainnet"
  | "devnet";

export function createProvider(): TopeProvider {
  if (NETWORK === "devnet") {
    return new YaciProvider(import.meta.env.VITE_INDEXER_URL ?? "http://localhost:8080/api/v1/");
  }
  const url = import.meta.env.VITE_BLOCKFROST_URL;
  if (!url) throw new Error("Set VITE_BLOCKFROST_URL in frontend/.env (see .env.example)");
  return new BlockfrostProvider(url);
}

/** A public network by name; a devnet from its latest block, 1 s slots. */
export async function resolveNetwork(provider: TopeProvider): Promise<NetworkInput> {
  if (NETWORK !== "devnet") return NETWORK;
  const block = await provider.get("blocks/latest");
  return customNetwork({
    name: "devnet",
    systemStart: Number(block.time) * 1000 - Number(block.slot) * 1000,
    slotLengthMs: 1000,
    epochLength: 600,
  });
}

export function explorerTx(hash: string): string {
  if (NETWORK === "mainnet") return `https://cardanoscan.io/transaction/${hash}`;
  if (NETWORK === "devnet") return `#tx-${hash}`;
  return `https://${NETWORK}.cardanoscan.io/transaction/${hash}`;
}

export function explorerAddress(address: string): string {
  if (NETWORK === "mainnet") return `https://cardanoscan.io/address/${address}`;
  if (NETWORK === "devnet") return `#address-${address}`;
  return `https://${NETWORK}.cardanoscan.io/address/${address}`;
}

const STORAGE_KEY = "tope.deployment";

/** The account to show: the one saved in this browser, else /tope.json. */
export async function loadDeployment(): Promise<TopeDeployment | null> {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) return parseDeployment(saved);
  } catch {
    // Storage unavailable or a stale value: fall back to the bundled file.
  }
  try {
    const res = await fetch("tope.json", { cache: "no-store" });
    if (res.ok) return parseDeployment(await res.text());
  } catch {
    // No bundled account.
  }
  return null;
}

export function rememberDeployment(text: string | null): void {
  try {
    if (text === null) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, text);
  } catch {
    // Not persisted; the session still works.
  }
}

/** Resolve once the provider sees the transaction in a block. */
export async function waitForTx(provider: TopeProvider, txHash: string, timeoutMs = 300_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      await provider.fetchTxInfo(txHash);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw new Error(`Transaction ${txHash} was not seen on chain in time`);
}
