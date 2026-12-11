import {
  BlockfrostProvider,
  CachedFetcher,
  customNetwork,
  KoiosProvider,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";
import { parseDeployment, type TopeDeployment, type TopeProvider } from "@tope";

// How the dashboard reaches the chain, from Vite env:
//   VITE_NETWORK          preprod | preview | mainnet | devnet
//   VITE_BLOCKFROST_URL   a Blockfrost-compatible URL with its key (Demeter), or
//   VITE_BLOCKFROST_KEY   a blockfrost.io project id, or
//   VITE_KOIOS_API_KEY    a Koios token; with none of these, Koios's public tier
//   VITE_INDEXER_URL      a local Yaci devnet's API (devnet only)

export const NETWORK = (import.meta.env.VITE_NETWORK ?? "preprod") as
  | "preprod"
  | "preview"
  | "mainnet"
  | "devnet";

export function createProvider(): TopeProvider {
  if (NETWORK === "devnet") {
    return new YaciProvider(import.meta.env.VITE_INDEXER_URL ?? "http://localhost:8080/api/v1/");
  }
  const url = (import.meta.env.VITE_BLOCKFROST_URL ?? "").trim();
  if (url) return new BlockfrostProvider(url);
  const projectId = (import.meta.env.VITE_BLOCKFROST_KEY ?? "").trim();
  if (projectId) return new BlockfrostProvider(projectId);
  const koiosKey = (import.meta.env.VITE_KOIOS_API_KEY ?? "").trim();
  const sub = NETWORK === "mainnet" ? "api" : NETWORK;
  return koiosKey ? new KoiosProvider(sub, koiosKey) : new KoiosProvider(sub);
}

/** Which provider the dashboard talks to, for the footer. */
export function providerName(): string {
  if (NETWORK === "devnet") return "Yaci devnet";
  if ((import.meta.env.VITE_BLOCKFROST_URL ?? "").trim()) return "Blockfrost API";
  if ((import.meta.env.VITE_BLOCKFROST_KEY ?? "").trim()) return "Blockfrost";
  return "Koios";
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
    const res = await fetch(`${import.meta.env.BASE_URL}tope.json`, { cache: "no-store" });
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

/**
 * Resolve once the provider sees the transaction in a block. With `watch`, also
 * wait (briefly) until that address's UTxOs show the transaction's outputs:
 * indexers can serve a transaction before its address set catches up, and the
 * next transaction must not select inputs this one already spent.
 */
export async function waitForTx(
  provider: TopeProvider,
  txHash: string,
  watch?: string,
  timeoutMs = 300_000,
): Promise<void> {
  const until = Date.now() + timeoutMs;
  let seen = false;
  while (Date.now() < until) {
    try {
      await provider.fetchTxInfo(txHash);
      seen = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  if (!seen) throw new Error(`Transaction ${txHash} was not seen on chain in time`);
  if (watch) {
    const settle = Date.now() + 45_000;
    while (Date.now() < settle) {
      try {
        const utxos = await provider.fetchAddressUTxOs(watch);
        if (utxos.some((u) => u.input.txHash === txHash)) break;
      } catch {
        // Retry until the deadline.
      }
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
  CachedFetcher.wrap(provider).clearVolatile();
}
