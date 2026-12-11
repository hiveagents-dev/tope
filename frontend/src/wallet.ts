import { core, MeshWallet, type TxWallet } from "@meshsdk/core";
import { keyHashOf, type TopeProvider } from "@tope";

// The human's wallet: any CIP-30 browser wallet (Lace, Eternl, Yoroi, …).
// The Mesh TxBuilder takes a CIP-30 API directly as payer and signer. On a
// local devnet, where no extension can connect, a mnemonic wallet stands in.

type Cip30Api = {
  getChangeAddress(): Promise<string>;
  getNetworkId(): Promise<number>;
  signTx(tx: string, partialSign?: boolean): Promise<string>;
};

type Cip30Entry = { name: string; icon: string; apiVersion: string; enable(): Promise<Cip30Api> };

/** `window.cardano`, typed loosely: Mesh declares its own shape for it. */
function injected(): Record<string, Cip30Entry | undefined> {
  return ((window as unknown as { cardano?: Record<string, Cip30Entry | undefined> }).cardano ?? {});
}

export type ConnectedWallet = {
  name: string;
  address: string;
  keyHash: string;
  wallet: TxWallet;
};

export function installedWallets(): { id: string; name: string; icon: string }[] {
  return Object.entries(injected())
    .filter(([, w]) => w && typeof w.enable === "function" && w.name)
    .map(([id, w]) => ({ id, name: w!.name, icon: w!.icon }));
}

export function bech32Of(address: string): string {
  if (address.startsWith("addr")) return address;
  const parsed = core.Address.fromString(address);
  if (!parsed) throw new Error("The wallet returned an address that cannot be read");
  return parsed.toBech32();
}

export async function connectCip30(id: string, expectedNetworkId: number): Promise<ConnectedWallet> {
  const entry = injected()[id];
  if (!entry) throw new Error(`${id} is not installed`);
  const api = await entry.enable();
  const networkId = await api.getNetworkId();
  if (networkId !== expectedNetworkId) {
    throw new Error(
      `${entry.name} is on ${networkId === 1 ? "mainnet" : "a test network"}; switch it to the ` +
        `dashboard's network first`,
    );
  }
  const address = bech32Of(await api.getChangeAddress());
  return { name: entry.name, address, keyHash: keyHashOf(address), wallet: api as unknown as TxWallet };
}

/** A wallet from a mnemonic: a devnet key, or a test wallet kept in this browser. */
export async function connectMnemonic(
  words: string,
  provider: TopeProvider,
  name = "Devnet wallet",
): Promise<ConnectedWallet & { wallet: MeshWallet }> {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: words.trim().split(/\s+/) },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { name, address, keyHash: keyHashOf(address), wallet };
}

// Test networks only: wallets whose keys live in this browser's storage, so a
// demo needs no wallet extension. "human" stands for the account's admin and
// approver; "agent" for the AI agent. Never for real funds.

export type TestRole = "human" | "agent";

const testKey = (role: TestRole) => `tope.testwallet.${role}`;

export function testMnemonic(role: TestRole, create = false): string | null {
  try {
    const saved = localStorage.getItem(testKey(role));
    if (saved) return saved;
    if (!create) return null;
    const words = (MeshWallet.brew() as string[]).join(" ");
    localStorage.setItem(testKey(role), words);
    return words;
  } catch {
    return null;
  }
}

export function saveTestMnemonic(role: TestRole, words: string): void {
  try {
    localStorage.setItem(testKey(role), words.trim().split(/\s+/).join(" "));
  } catch {
    // Not persisted; the session still works.
  }
}

export async function connectTest(role: TestRole, provider: TopeProvider) {
  const words = testMnemonic(role, true);
  if (!words) throw new Error("This browser cannot keep a test wallet (storage is blocked)");
  return connectMnemonic(words, provider, role === "agent" ? "Test agent" : "Test wallet");
}
