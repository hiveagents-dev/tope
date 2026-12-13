import type { Asset, BuiltTxJSON } from "@meshsdk/core";

// A payment that needs approval travels to the humans as a link. The link
// carries everything: the transaction the agent built and signed (a Mesh
// BuiltTx JSON), what it pays and why. Nothing is stored on a server, and the
// approver's dashboard checks it against the chain before signing. Whoever
// relays the link can edit its JSON, so the dashboard shows what the
// transaction itself says (payee, amounts, memo, reference), not the copies.
//
// Compression uses the standard CompressionStream API, which Node 22 and
// every current browser provide, so this module runs in both.

export type PendingPayment = {
  version: 1;
  /** The account's wallet address, so the dashboard opens the right one. */
  wallet: string;
  to: string;
  assets: Asset[];
  /** Why the guard wants a human: "over the agent's allowance for ADA". */
  reason: string;
  /**
   * What the agent says the payment is for. A copy for display: the memo
   * that counts is the one in `tx`, under the agent's signature, and the
   * dashboard refuses a link whose copy differs from it.
   */
  memo: string;
  /**
   * The payer's id for what is paid (an invoice number), when the agent gave
   * one. Also a copy of what `tx` carries. Optional, so links issued before
   * it existed still decode as version 1.
   */
  reference?: string;
  createdAt: number;
  /** Last moment it can land (the transaction's validity upper bound). */
  expiresAt: number;
  tx: BuiltTxJSON;
};

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function pipe(
  bytes: Uint8Array,
  stream: TransformStream<Uint8Array, Uint8Array>,
): Promise<Uint8Array> {
  const reader = new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(stream).getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Encode a pending payment for a URL fragment. */
export async function encodePending(p: PendingPayment): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(p));
  return toBase64Url(await pipe(json, new CompressionStream("deflate-raw") as TransformStream<Uint8Array, Uint8Array>));
}

/** Decode what `encodePending` produced. Throws on anything else. */
export async function decodePending(text: string): Promise<PendingPayment> {
  const json = await pipe(fromBase64Url(text.trim()), new DecompressionStream("deflate-raw") as TransformStream<Uint8Array, Uint8Array>);
  const p = JSON.parse(new TextDecoder().decode(json)) as PendingPayment;
  if (p?.version !== 1 || p.tx?.kind !== "BuiltTx") throw new Error("Not a Tope pending payment");
  if (p.reference !== undefined && typeof p.reference !== "string") {
    throw new Error("Not a Tope pending payment: its reference is not text");
  }
  return p;
}

/** The dashboard link an approver opens. */
export async function approvalLink(dashboardUrl: string, p: PendingPayment): Promise<string> {
  return `${dashboardUrl.replace(/\/$/, "")}/#/approve/${await encodePending(p)}`;
}
