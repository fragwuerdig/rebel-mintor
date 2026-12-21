import { BroadcastTxError } from "@cosmjs/stargate";
import { describe, expect, it } from "vitest";
import {
  BroadcastRejected,
  classifyBroadcastError,
  expectedSequenceFromError,
  parseExpectedSequence,
  withTimeout,
} from "../src/chain";

describe("classifyBroadcastError", () => {
  it("maps an sdk sequence mismatch to a rejection carrying the expected sequence", () => {
    const mapped = classifyBroadcastError(new BroadcastTxError(32, "sdk", "account sequence mismatch, expected 12, got 9"));
    expect(mapped).toBeInstanceOf(BroadcastRejected);
    expect(mapped).toMatchObject({ code: 32, isSequenceMismatch: true, expectedSequence: 12 });
  });

  it("maps other CheckTx failures to non-mismatch rejections", () => {
    const mapped = classifyBroadcastError(new BroadcastTxError(5, "sdk", "insufficient funds"));
    expect(mapped).toMatchObject({ code: 5, isSequenceMismatch: false, expectedSequence: undefined });
  });

  it("does not treat code 32 from another codespace as a sequence mismatch", () => {
    expect(classifyBroadcastError(new BroadcastTxError(32, "wasm", "x"))).toMatchObject({ isSequenceMismatch: false });
  });

  it("passes transport errors through unchanged (ambiguous outcome)", () => {
    const error = new Error("fetch failed");
    expect(classifyBroadcastError(error)).toBe(error);
  });
});

describe("sequence parsing", () => {
  it("parses 'expected N' and ignores unrelated errors", () => {
    expect(parseExpectedSequence("account sequence mismatch, expected 7, got 3")).toBe(7);
    expect(parseExpectedSequence(undefined)).toBeUndefined();
    expect(expectedSequenceFromError(new Error("incorrect account sequence: expected 4, got 1"))).toBe(4);
    expect(expectedSequenceFromError(new Error("expected 4 coins"))).toBeUndefined();
  });
});

describe("withTimeout", () => {
  it("rejects slow promises and passes fast ones", async () => {
    await expect(withTimeout(new Promise(() => {}), 10, "slow")).rejects.toThrow("slow timed out after 10ms");
    await expect(withTimeout(Promise.resolve(3), 1000, "fast")).resolves.toBe(3);
  });
});
