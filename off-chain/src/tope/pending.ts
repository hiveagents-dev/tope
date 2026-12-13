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

// A link comes from outside, so its size is bounded before and while it is
// inflated: a real request is a few kilobytes, and a crafted one must not be
// able to exhaust the approver's browser.
const MAX_ENCODED_CHARS = 200_000;
const MAX_DECODED_BYTES = 1_000_000;

async function inflateBounded(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as never]).stream().pipeThrough(
    new DecompressionStream("deflate-raw") as TransformStream<Uint8Array, Uint8Array>,
  );
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_DECODED_BYTES) {
      await reader.cancel();
      throw new Error("Not a Tope pending payment: it is too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

const isText = (v: unknown): v is string => typeof v === "string";

/** Decode what `encodePending` produced. Throws on anything else. */
export async function decodePending(text: string): Promise<PendingPayment> {
  const trimmed = text.trim();
  if (trimmed.length > MAX_ENCODED_CHARS) throw new Error("Not a Tope pending payment: it is too large");
  const json = await inflateBounded(fromBase64Url(trimmed));
  const p = JSON.parse(new TextDecoder().decode(json)) as PendingPayment;
  if (p?.version !== 1 || p.tx?.kind !== "BuiltTx") throw new Error("Not a Tope pending payment");
  // Every field is shown to a person or compared against the transaction, so
  // each must have the shape the page expects.
  const assetsOk =
    Array.isArray(p.assets) &&
    p.assets.length > 0 &&
    p.assets.length <= 64 &&
    p.assets.every((a) => a && isText(a.unit) && isText(a.quantity) && /^[0-9]{1,30}$/.test(a.quantity));
  if (!isText(p.wallet) || !isText(p.to) || !assetsOk || !isText(p.reason) || !isText(p.memo)) {
    throw new Error("Not a Tope pending payment: a field is missing or malformed");
  }
  if (!Number.isFinite(p.expiresAt) || !Number.isFinite(p.createdAt)) {
    throw new Error("Not a Tope pending payment: its dates are malformed");
  }
  if (p.reference !== undefined && typeof p.reference !== "string") {
    throw new Error("Not a Tope pending payment: its reference is not text");
  }
  return p;
}

/** The dashboard link an approver opens. */
export async function approvalLink(dashboardUrl: string, p: PendingPayment): Promise<string> {
  return `${dashboardUrl.replace(/\/$/, "")}/#/approve/${await encodePending(p)}`;
}
