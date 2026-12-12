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

// A provider key can also be given at runtime, kept in this browser only, so a
// hosted build carries no key: the dashboard asks for one when it has none.
const PROVIDER_KEY = "tope.provider";

/** What the user pasted: a Blockfrost-compatible URL with its key, or a project id. */
export function storedProvider(): string | null {
  try {
    return localStorage.getItem(PROVIDER_KEY);
  } catch {
    return null;
  }
}

export function setStoredProvider(value: string | null): void {
  try {
    if (value) localStorage.setItem(PROVIDER_KEY, value.trim());
    else localStorage.removeItem(PROVIDER_KEY);
  } catch {
    // Not persisted; the session still works.
  }
}

function fromBuild(): { url?: string; projectId?: string; koiosKey?: string } {
  return {
    url: (import.meta.env.VITE_BLOCKFROST_URL ?? "").trim() || undefined,
    projectId: (import.meta.env.VITE_BLOCKFROST_KEY ?? "").trim() || undefined,
    koiosKey: (import.meta.env.VITE_KOIOS_API_KEY ?? "").trim() || undefined,
  };
}

/** True when the dashboard knows how to reach the chain without asking. */
export function providerConfigured(): boolean {
  if (NETWORK === "devnet") return true;
  const b = fromBuild();
  return Boolean(storedProvider() || b.url || b.projectId || b.koiosKey);
}

export function createProvider(): TopeProvider {
  if (NETWORK === "devnet") {
    return new YaciProvider(import.meta.env.VITE_INDEXER_URL ?? "http://localhost:8080/api/v1/");
  }
  const stored = storedProvider();
  if (stored === "koios") return new KoiosProvider(NETWORK === "mainnet" ? "api" : NETWORK);
  if (stored) return new BlockfrostProvider(stored);
  const b = fromBuild();
  if (b.url) return new BlockfrostProvider(b.url);
  if (b.projectId) return new BlockfrostProvider(b.projectId);
  const sub = NETWORK === "mainnet" ? "api" : NETWORK;
  return b.koiosKey ? new KoiosProvider(sub, b.koiosKey) : new KoiosProvider(sub);
}

/** Which provider the dashboard talks to, for the footer. */
export function providerName(): string {
  if (NETWORK === "devnet") return "Yaci devnet";
  const stored = storedProvider();
  const b = fromBuild();
  const v = stored ?? b.url ?? b.projectId ?? "koios";
  if (v === "koios") return "Koios";
  if (v.includes("demeter.run") || v.includes("dmtr.host")) return "Demeter";
  return "Blockfrost";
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
