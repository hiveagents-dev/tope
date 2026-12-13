import { core } from "@meshsdk/core";

// What a Tope payment says about itself, written into the transaction as a
// CIP-20 message (metadata label 674, `{ msg: [line, …] }`).
//
// Two reasons it lives in the transaction rather than next to it:
//
//   • The memo is covered by the agent's signature. The body of a transaction
//     commits to the hash of its auxiliary data, so whoever relays an approval
//     link cannot change the note the approver reads without breaking the
//     transaction (gap G2).
//   • The reference is the agent's write-once memory. A run that starts with
//     no memory reads the wallet's own history to see whether an invoice was
//     already paid (gap G1).
//
// The lines, each at most 64 bytes as CIP-20 requires:
//
//   Tope payment            ← marker, always first
//   ref:INV-201             ← only when there is a reference
//   Hosting for December…   ← the memo, cut into as many lines as it needs
//
// The marker and the reference line are fixed in place and the memo is
// everything after them. A memo that itself starts with "ref:" and has no
// reference before it gets an empty line in front, so it cannot be read as
// a reference (memo lines are never empty). A reference is at most 60
// characters so that "ref:" and the reference always fit one line: a
// reference is never cut.
//
// This module has no Node-only dependencies: the dashboard uses it too.

/** CIP-20's label. */
export const MESSAGE_LABEL = 674;
/** The first line of every message Tope writes. */
export const MESSAGE_MARKER = "Tope payment";
const REFERENCE_PREFIX = "ref:";
/** CIP-20 limits each line to 64 bytes of UTF-8. */
export const MESSAGE_LINE_BYTES = 64;
/** Longest reference: "ref:" plus the reference fits one 64-byte line. */
export const REFERENCE_MAX_LENGTH = MESSAGE_LINE_BYTES - REFERENCE_PREFIX.length;
/**
 * Longest memo written on chain, in UTF-8 bytes. Each byte costs fee, and a
 * note longer than this is not a note: put a link to the document instead.
 */
export const MEMO_MAX_BYTES = 1000;

const REFERENCE_PATTERN = /^[A-Za-z0-9._:/#-]+$/;

/** What a Tope payment says about itself. */
export type PaymentMessage = {
  /** The payer's id for what was paid, e.g. an invoice number. */
  reference?: string;
  /** The agent's note; "" when it wrote none. */
  memo: string;
};

/**
 * Why `reference` is not a valid payment reference, or null when it is.
 * Exported for the tool layer, which checks a reference before calling pay().
 */
export function referenceProblem(reference: unknown): string | null {
  if (typeof reference !== "string") return "A payment reference must be text.";
  if (reference.length === 0) return "A payment reference cannot be empty.";
  if (reference.length > REFERENCE_MAX_LENGTH) {
    return (
      `The payment reference is ${reference.length} characters long; ` +
      `the most Tope accepts is ${REFERENCE_MAX_LENGTH}. Use a shorter id, such as the invoice number.`
    );
  }
  if (!REFERENCE_PATTERN.test(reference)) {
    return (
      `The payment reference "${reference}" has characters Tope does not accept. ` +
      "Use letters, digits and . _ : / # - only (no spaces), e.g. INV-201."
    );
  }
  return null;
}

/** Throws a readable error unless `reference` is a valid payment reference. */
export function validateReference(reference: unknown): asserts reference is string {
  const problem = referenceProblem(reference);
  if (problem) throw new Error(problem);
}

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * Cut `text` into pieces of at most `maxBytes` UTF-8 bytes, only between
 * Unicode code points, so that joining the pieces gives `text` back exactly.
 */
export function splitUtf8(text: string, maxBytes = MESSAGE_LINE_BYTES): string[] {
  const lines: string[] = [];
  let line = "";
  let bytes = 0;
  for (const ch of text) {
    const n = utf8Length(ch);
    if (bytes + n > maxBytes) {
      lines.push(line);
      line = "";
      bytes = 0;
    }
    line += ch;
    bytes += n;
  }
  if (line !== "") lines.push(line);
  return lines;
}

/**
 * The CIP-20 lines for a payment. Every line is at most 64 bytes, so Mesh's
 * `message` part writes each one as it is.
 */
export function paymentMessageLines(input: { reference?: string; memo?: string }): string[] {
  const lines = [MESSAGE_MARKER];
  if (input.reference !== undefined) {
    validateReference(input.reference);
    lines.push(REFERENCE_PREFIX + input.reference);
  }
  const memo = input.memo ?? "";
  const size = utf8Length(memo);
  if (size > MEMO_MAX_BYTES) {
    throw new Error(
      `The memo is ${size} bytes; Tope writes at most ${MEMO_MAX_BYTES} bytes into a payment. ` +
        "Shorten it, or link to the document instead.",
    );
  }
  const memoLines = splitUtf8(memo);
  if (input.reference === undefined && memoLines[0]?.startsWith(REFERENCE_PREFIX)) {
    // Without this empty line the memo's first line would read as a reference.
    lines.push("");
  }
  lines.push(...memoLines);
  return lines;
}

/**
 * Read a payment back from its CIP-20 lines. Null when the lines are not a
 * message Tope wrote (no marker, or a reference line that is not valid).
 */
export function parsePaymentMessage(lines: readonly string[]): PaymentMessage | null {
  if (lines[0] !== MESSAGE_MARKER) return null;
  let rest = lines.slice(1);
  let reference: string | undefined;
  // Written by Tope, a reference line is always the second line and is
  // valid. A second line that starts with "ref:" but is not a valid
  // reference is not one Tope wrote: refuse it rather than guess. An empty
  // second line says "no reference; the memo starts with ref:".
  if (rest[0] === "") {
    rest = rest.slice(1);
  } else if (rest[0]?.startsWith(REFERENCE_PREFIX)) {
    const candidate = rest[0].slice(REFERENCE_PREFIX.length);
    if (referenceProblem(candidate) !== null) return null;
    reference = candidate;
    rest = rest.slice(1);
  }
  const memo = rest.join("");
  return reference === undefined ? { memo } : { reference, memo };
}

/**
 * The `msg` lines of a label-674 value, in any of the shapes it comes in: the
 * JSON an indexer returns (`{ msg: [...] }`, Blockfrost and Yaci Store), or a
 * decoded metadatum (`Map { "msg" => [...] }`). Null when it has none.
 */
export function messageLinesOf(value: unknown): string[] | null {
  const msg =
    value instanceof Map
      ? value.get("msg")
      : value !== null && typeof value === "object"
        ? (value as Record<string, unknown>).msg
        : undefined;
  // CIP-20 allows a single string in place of a list.
  if (typeof msg === "string") return [msg];
  if (!Array.isArray(msg) || !msg.every((l) => typeof l === "string")) return null;
  return msg as string[];
}

/**
 * The payment message an indexer reports for a transaction, from its
 * `txs/{hash}/metadata` answer (`[{ label: "674", json_metadata }]`, the
 * shape Blockfrost and Yaci Store share). Null when it has no Tope message.
 */
export function paymentMessageFromMetadata(entries: unknown): PaymentMessage | null {
  if (!Array.isArray(entries)) return null;
  const entry = entries.find(
    (e) => e && typeof e === "object" && String((e as { label?: unknown }).label) === String(MESSAGE_LABEL),
  ) as { json_metadata?: unknown } | undefined;
  if (!entry) return null;
  const lines = messageLinesOf(entry.json_metadata);
  return lines ? parsePaymentMessage(lines) : null;
}

/** What a transaction's own bytes say about the payment. */
export type SignedMessage =
  /** The transaction carries a Tope message, covered by its body. */
  | { kind: "signed"; message: PaymentMessage }
  /** The transaction has no Tope message (e.g. built before memos moved on chain). */
  | { kind: "none" }
  /**
   * The transaction's auxiliary data is not what its body commits to: it was
   * edited after the agent built it. The ledger would refuse it as it is.
   */
  | { kind: "tampered" };

/**
 * Read the Tope message from a transaction's CBOR, checking that the
 * auxiliary data is the one the body commits to (and so the one every
 * signature covers). The dashboard shows approvers this, not the link's copy.
 */
export function signedMessageOf(txCbor: string): SignedMessage {
  const { Serialization, Crypto } = core;
  const tx = Serialization.Transaction.fromCbor(Serialization.TxCBOR(txCbor));
  const aux = tx.auxiliaryData();
  const committed = tx.body().auxiliaryDataHash();
  if (!aux) return committed ? { kind: "tampered" } : { kind: "none" };
  // toCbor() gives back the bytes as they were read, so this is the hash of
  // the bytes the body committed to, not of a re-encoding.
  const actual = Crypto.blake2b.hash(aux.toCbor(), 32);
  if (!committed || actual !== committed) return { kind: "tampered" };
  const metadata = aux.metadata()?.toCore();
  const lines = messageLinesOf(metadata?.get(BigInt(MESSAGE_LABEL)));
  const message = lines ? parsePaymentMessage(lines) : null;
  return message ? { kind: "signed", message } : { kind: "none" };
}
