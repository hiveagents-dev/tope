import { describe, expect, it } from "vitest";
import { message } from "@meshsdk/core";

import {
  MEMO_MAX_BYTES,
  MESSAGE_LINE_BYTES,
  MESSAGE_MARKER,
  messageLinesOf,
  parsePaymentMessage,
  paymentMessageFromMetadata,
  paymentMessageLines,
  REFERENCE_MAX_LENGTH,
  referenceProblem,
  splitUtf8,
  validateReference,
} from "./memo.js";

const bytes = (s: string) => new TextEncoder().encode(s).length;
const roundTrip = (input: { reference?: string; memo?: string }) =>
  parsePaymentMessage(paymentMessageLines(input));

describe("payment messages (CIP-20)", () => {
  it("writes the marker, the reference and the memo, and reads them back", () => {
    const lines = paymentMessageLines({ reference: "INV-201", memo: "Hosting for December" });
    expect(lines).toEqual([MESSAGE_MARKER, "ref:INV-201", "Hosting for December"]);
    expect(parsePaymentMessage(lines)).toEqual({ reference: "INV-201", memo: "Hosting for December" });
  });

  it("works without a reference, without a memo, and without either", () => {
    expect(roundTrip({ memo: "coffee" })).toEqual({ memo: "coffee" });
    expect(roundTrip({ reference: "A1" })).toEqual({ reference: "A1", memo: "" });
    expect(paymentMessageLines({})).toEqual([MESSAGE_MARKER]);
    expect(roundTrip({})).toEqual({ memo: "" });
  });

  it("splits a long memo into 64-byte lines that join back exactly", () => {
    const memo = "Quarterly retainer for design work, invoice attached. ".repeat(12).trimEnd() + " ";
    const lines = paymentMessageLines({ reference: "PO/2026-12#7", memo });
    expect(lines.length).toBeGreaterThan(10);
    for (const l of lines) expect(bytes(l)).toBeLessThanOrEqual(MESSAGE_LINE_BYTES);
    expect(parsePaymentMessage(lines)).toEqual({ reference: "PO/2026-12#7", memo });
  });

  it("never cuts a multi-byte character, and keeps unicode exact", () => {
    const memo = "Pago a Ñandú SRL 🦤 — 日本語のメモ ✓ ".repeat(9);
    const lines = paymentMessageLines({ memo });
    for (const l of lines) {
      expect(bytes(l)).toBeLessThanOrEqual(MESSAGE_LINE_BYTES);
      // A lone surrogate would mean a character was split.
      expect(l).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
    expect(roundTrip({ memo })).toEqual({ memo });
  });

  it("keeps leading and trailing spaces and blank-looking memos", () => {
    for (const memo of ["  padded  ", " ", "\n", "a\nb"]) expect(roundTrip({ memo })).toEqual({ memo });
  });

  it("does not mistake a memo starting with ref: for a reference", () => {
    expect(roundTrip({ memo: "ref:INV-9" })).toEqual({ memo: "ref:INV-9" });
    expect(roundTrip({ memo: "ref: the March invoice" })).toEqual({ memo: "ref: the March invoice" });
    expect(roundTrip({ reference: "INV-9", memo: "ref:INV-8 was wrong" })).toEqual({
      reference: "INV-9",
      memo: "ref:INV-8 was wrong",
    });
  });

  it("matches what Mesh's message part writes", () => {
    const lines = paymentMessageLines({ reference: "INV-201", memo: "Ñandú 🦤 ".repeat(20) });
    const part = message({ text: lines });
    expect(String(part.metadataLabel)).toBe("674");
    // Mesh keeps each line of at most 64 bytes as one line, in order.
    type M = { type: string; value: unknown };
    const plain = (m: M): unknown =>
      m.type === "LIST"
        ? (m.value as M[]).map(plain)
        : m.type === "MAP"
          ? new Map((m.value as [M, M][]).map(([k, v]) => [plain(k), plain(v)]))
          : m.value;
    expect(messageLinesOf(plain(part.value as M))).toEqual(lines);
  });

  it("refuses a memo too long to belong in a transaction", () => {
    expect(() => paymentMessageLines({ memo: "x".repeat(MEMO_MAX_BYTES + 1) })).toThrow(/at most 1000 bytes/);
    expect(() => paymentMessageLines({ memo: "x".repeat(MEMO_MAX_BYTES) })).not.toThrow();
  });
});

describe("payment references", () => {
  it("accepts invoice-like ids", () => {
    for (const r of ["INV-201", "a", "PO/2026-12#7", "order:42", "x.y_z", "A".repeat(REFERENCE_MAX_LENGTH)]) {
      expect(referenceProblem(r)).toBeNull();
      expect(roundTrip({ reference: r })).toEqual({ reference: r, memo: "" });
      expect(bytes(`ref:${r}`)).toBeLessThanOrEqual(MESSAGE_LINE_BYTES);
    }
  });

  it("refuses empty, too long, spaced or non-ASCII references with a reason", () => {
    expect(referenceProblem("")).toMatch(/empty/);
    expect(referenceProblem("A".repeat(REFERENCE_MAX_LENGTH + 1))).toMatch(/at most|most Tope accepts/);
    expect(referenceProblem("INV 201")).toMatch(/letters, digits/);
    expect(referenceProblem("Ñ-1")).toMatch(/letters, digits/);
    expect(referenceProblem("a\nb")).toMatch(/letters, digits/);
    expect(referenceProblem(42)).toMatch(/text/);
    expect(() => validateReference("INV 201")).toThrow(/INV 201/);
    expect(() => paymentMessageLines({ reference: "INV 201" })).toThrow(/letters, digits/);
  });
});

describe("reading messages back", () => {
  it("ignores messages Tope did not write", () => {
    expect(parsePaymentMessage(["Invoice #42 paid"])).toBeNull();
    expect(parsePaymentMessage([])).toBeNull();
    // A reference line Tope could not have written.
    expect(parsePaymentMessage([MESSAGE_MARKER, "ref:has spaces"])).toBeNull();
  });

  it("reads the indexer's metadata answer (Blockfrost and Yaci Store)", () => {
    const answer = [
      { label: "721", json_metadata: {} },
      { label: "674", json_metadata: { msg: [MESSAGE_MARKER, "ref:INV-201", "Hosting ", "for December"] } },
    ];
    expect(paymentMessageFromMetadata(answer)).toEqual({ reference: "INV-201", memo: "Hosting for December" });
    expect(paymentMessageFromMetadata([])).toBeNull();
    expect(paymentMessageFromMetadata([{ label: "674", json_metadata: { msg: ["hello"] } }])).toBeNull();
    expect(paymentMessageFromMetadata(null)).toBeNull();
  });

  it("accepts the shapes a label-674 value comes in", () => {
    expect(messageLinesOf({ msg: ["a", "b"] })).toEqual(["a", "b"]);
    expect(messageLinesOf(new Map([["msg", ["a"]]]))).toEqual(["a"]);
    expect(messageLinesOf({ msg: "single" })).toEqual(["single"]);
    expect(messageLinesOf({ msg: [1, 2] })).toBeNull();
    expect(messageLinesOf(undefined)).toBeNull();
  });

  it("splitUtf8 cuts only between code points", () => {
    expect(splitUtf8("")).toEqual([]);
    expect(splitUtf8("abcd", 2)).toEqual(["ab", "cd"]);
    expect(splitUtf8("🦤🦤", 5)).toEqual(["🦤", "🦤"]);
  });
});
