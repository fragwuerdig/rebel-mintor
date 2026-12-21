import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { toBech32 } from "@cosmjs/encoding";
import { describe, expect, it } from "vitest";
import { BroadcastRejected } from "../src/chain";
import type { Coordinator, CoordinatorSettings } from "../src/coordinator";
import { FakeChain, deferred } from "./fake-chain";

const addr = (n: number) => toBech32("terra", new Uint8Array(20).fill(n));
let seq = 0;

async function setup(settings: Partial<CoordinatorSettings> = {}) {
  const chain = new FakeChain();
  const clock = { now: Date.now() };
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`test-${++seq}-${Math.random()}`));
  await runInDurableObject(stub, (instance: Coordinator) => {
    // Alarms are driven explicitly with runDurableObjectAlarm, so schedule them far out.
    instance.configureForTest({ chain, now: () => clock.now, settings: { alarmIntervalMs: 3_600_000, ...settings } });
  });
  return { chain, clock, stub };
}

describe("rate limits", () => {
  it("AE1: same address is limited per asset, other assets still work", async () => {
    const { stub } = await setup();
    expect((await stub.mint("usdt", addr(1), "1.1.1.1")).kind).toBe("ok");
    expect(await stub.mint("usdt", addr(1), "2.2.2.2")).toEqual({ kind: "limited", scope: "address" });
    expect((await stub.mint("btc", addr(1), "3.3.3.3")).kind).toBe("ok");
  });

  it("AE1: same IP with a different address is limited for that asset", async () => {
    const { stub } = await setup();
    expect((await stub.mint("usdt", addr(1), "1.1.1.1")).kind).toBe("ok");
    expect(await stub.mint("usdt", addr(2), "1.1.1.1")).toEqual({ kind: "limited", scope: "ip" });
  });

  it("limits expire after 24h", async () => {
    const { stub, clock } = await setup();
    expect((await stub.mint("eth", addr(1), "1.1.1.1")).kind).toBe("ok");
    clock.now += 24 * 60 * 60 * 1000 + 1;
    expect((await stub.mint("eth", addr(1), "1.1.1.1")).kind).toBe("ok");
  });

  it("rejects unknown assets without reserving anything", async () => {
    const { stub } = await setup();
    expect(await stub.mint("gold", addr(1), "1.1.1.1")).toEqual({ kind: "unknown-asset" });
  });
});

describe("signing and sequences", () => {
  it("AE2: concurrent mints get consecutive sequences and both return hashes", async () => {
    const { stub, chain } = await setup();
    const [a, b] = await Promise.all([stub.mint("usdt", addr(1), "1.1.1.1"), stub.mint("usdt", addr(2), "2.2.2.2")]);
    expect(a.kind).toBe("ok");
    expect(b.kind).toBe("ok");
    expect(chain.broadcasts.map((x) => x.sequence)).toEqual([5, 6]);
    expect(chain.broadcasts[0].timeoutHeight).toBe(120);
  });

  it("recovers from a sequence mismatch using the expected sequence from the error", async () => {
    const { stub, chain } = await setup();
    chain.mempoolSequence = 9; // e.g. txs sent by another process
    const result = await stub.mint("usdt", addr(1), "1.1.1.1");
    expect(result.kind).toBe("ok");
    expect(chain.broadcasts.map((x) => x.sequence)).toEqual([9]);
  });

  it("fails and releases slots when the retry mismatches again", async () => {
    const { stub, chain } = await setup();
    const reject = () => new BroadcastRejected(32, "account sequence mismatch, expected 42, got 5", 42, true);
    const original = chain.broadcast.bind(chain);
    let calls = 0;
    chain.broadcast = async (tx) => {
      calls++;
      if (calls <= 2) throw reject();
      return original(tx);
    };
    expect(await stub.mint("usdt", addr(1), "1.1.1.1")).toEqual({ kind: "failed" });
    chain.broadcast = original;
    chain.mempoolSequence = 42;
    expect((await stub.mint("usdt", addr(1), "1.1.1.1")).kind).toBe("ok");
  });

  it("CheckTx rejection releases slots, counts a failure, and allows a retry", async () => {
    const { stub, chain } = await setup();
    chain.nextBroadcastError = new BroadcastRejected(5, "insufficient funds", undefined, false);
    expect(await stub.mint("lunc", addr(1), "1.1.1.1")).toEqual({ kind: "failed" });
    expect((await stub.mint("lunc", addr(1), "1.1.1.1")).kind).toBe("ok");
  });

  it("an IP with too many request-attributable rejections is refused for the failure window", async () => {
    const { stub, chain, clock } = await setup({ maxFailuresPerIp: 2 });
    for (const n of [1, 2]) {
      chain.nextBroadcastError = new BroadcastRejected(7, "invalid address", undefined, false);
      expect(await stub.mint("usdt", addr(n), "6.6.6.6")).toEqual({ kind: "failed" });
    }
    expect(await stub.mint("usdt", addr(3), "6.6.6.6")).toEqual({ kind: "limited", scope: "failures" });
    expect((await stub.mint("usdt", addr(3), "7.7.7.7")).kind).toBe("ok");
    clock.now += 10 * 60 * 1000 + 1;
    expect((await stub.mint("btc", addr(4), "6.6.6.6")).kind).toBe("ok");
  });

  it("faucet-side rejections (fees, funds, mempool) never count against the IP", async () => {
    const { stub, chain } = await setup({ maxFailuresPerIp: 1 });
    for (const code of [5, 13, 20]) {
      chain.nextBroadcastError = new BroadcastRejected(code, "faucet problem", undefined, false);
      expect(await stub.mint("usdt", addr(code), "6.6.6.6")).toEqual({ kind: "failed" });
    }
    expect((await stub.mint("usdt", addr(1), "6.6.6.6")).kind).toBe("ok");
  });

  it("a simulate-time sequence mismatch retries at the expected sequence", async () => {
    const { stub, chain } = await setup();
    chain.mempoolSequence = 9;
    const prepare = chain.prepare.bind(chain);
    let first = true;
    chain.prepare = async (msg, sequence, timeoutHeight) => {
      if (first) {
        first = false;
        throw new Error("simulate: account sequence mismatch, expected 9, got 5: incorrect account sequence");
      }
      return prepare(msg, sequence, timeoutHeight);
    };
    expect((await stub.mint("usdt", addr(1), "1.1.1.1")).kind).toBe("ok");
    expect(chain.broadcasts.map((x) => x.sequence)).toEqual([9]);
  });

  it("a mismatch without a parsable expected sequence falls back to the committed sequence", async () => {
    const { stub, chain } = await setup();
    chain.committedSequence = 7;
    chain.mempoolSequence = 7;
    // Local sequence starts at 7 too (lazy init), so force a stale local value first.
    expect((await stub.mint("usdt", addr(1), "1.1.1.1")).kind).toBe("ok"); // seq 7, local -> 8
    chain.mempoolSequence = 7; // node dropped it
    const broadcast = chain.broadcast.bind(chain);
    let once = true;
    chain.broadcast = async (tx) => {
      if (once) {
        once = false;
        throw new BroadcastRejected(32, "account sequence mismatch", undefined, true);
      }
      return broadcast(tx);
    };
    expect((await stub.mint("usdt", addr(2), "2.2.2.2")).kind).toBe("ok");
    expect(chain.broadcasts.at(-1)?.sequence).toBe(7);
  });

  it("preparation failure (nothing broadcast) releases slots without counting a failure", async () => {
    const { stub, chain } = await setup({ maxFailuresPerIp: 1 });
    chain.prepareError = new Error("simulate: contract error");
    expect(await stub.mint("usdt", addr(1), "1.1.1.1")).toEqual({ kind: "failed" });
    chain.prepareError = undefined;
    expect((await stub.mint("usdt", addr(1), "1.1.1.1")).kind).toBe("ok");
  });

  it("chain init / sequence lookup failure releases slots and reports failed", async () => {
    const { stub, chain } = await setup();
    const init = chain.init.bind(chain);
    chain.init = async () => {
      throw new Error("faucet account does not exist on chain");
    };
    expect(await stub.mint("usdt", addr(1), "1.1.1.1")).toEqual({ kind: "failed" });
    chain.init = init;
    const getSequence = chain.getSequence.bind(chain);
    chain.getSequence = async () => {
      throw new Error("rpc down");
    };
    expect(await stub.mint("usdt", addr(1), "1.1.1.1")).toEqual({ kind: "failed" });
    chain.getSequence = getSequence;
    expect((await stub.mint("usdt", addr(1), "1.1.1.1")).kind).toBe("ok");
  });

  it("an ambiguous broadcast error is tracked as pending with its hash", async () => {
    const { stub, chain } = await setup();
    chain.nextBroadcastError = new Error("broadcast timed out after 10000ms");
    const result = await stub.mint("usdt", addr(1), "1.1.1.1");
    expect(result.kind).toBe("ok");
    const hash = (result as { txHash: string }).txHash;
    expect(await stub.status(hash)).toEqual({ status: "pending" });
    // Slots stay held while it may still land.
    expect(await stub.mint("usdt", addr(1), "2.2.2.2")).toEqual({ kind: "limited", scope: "address" });
  });
});

describe("queue", () => {
  it("returns busy without holding a slot when the queue is full", async () => {
    const { stub, chain } = await setup({ maxQueue: 1 });
    const gate = deferred();
    chain.gate = gate.promise;
    const first = stub.mint("usdt", addr(1), "1.1.1.1");
    await new Promise((r) => setTimeout(r, 20));
    expect(await stub.mint("usdt", addr(2), "2.2.2.2")).toEqual({ kind: "busy" });
    gate.resolve();
    chain.gate = undefined;
    expect((await first).kind).toBe("ok");
    expect((await stub.mint("usdt", addr(2), "2.2.2.2")).kind).toBe("ok");
  });

  it("a request that waits too long is cancelled, never broadcast, and its slots freed", async () => {
    const { stub, chain } = await setup({ queueWaitMs: 50 });
    const gate = deferred();
    chain.gate = gate.promise;
    const first = stub.mint("usdt", addr(1), "1.1.1.1");
    await new Promise((r) => setTimeout(r, 10));
    expect(await stub.mint("usdt", addr(2), "2.2.2.2")).toEqual({ kind: "busy" });
    gate.resolve();
    chain.gate = undefined;
    expect((await first).kind).toBe("ok");
    await new Promise((r) => setTimeout(r, 20));
    expect(chain.broadcasts).toHaveLength(1);
    expect((await stub.mint("usdt", addr(2), "2.2.2.2")).kind).toBe("ok");
  });
});

describe("inclusion tracking (alarm)", () => {
  async function mintOne(ctx: Awaited<ReturnType<typeof setup>>, n = 1) {
    const result = await ctx.stub.mint("usdt", addr(n), `10.0.0.${n}`);
    expect(result.kind).toBe("ok");
    return (result as { txHash: string }).txHash;
  }

  it("a landed tx with code 0 becomes included and keeps its slots", async () => {
    const ctx = await setup();
    const hash = await mintOne(ctx);
    ctx.chain.land(hash, 0);
    await runDurableObjectAlarm(ctx.stub);
    expect(await ctx.stub.status(hash)).toEqual({ status: "included" });
    expect(await ctx.stub.mint("usdt", addr(1), "9.9.9.9")).toEqual({ kind: "limited", scope: "address" });
  });

  it("a landed tx with a non-zero code becomes failed and releases its slots", async () => {
    const ctx = await setup();
    const hash = await mintOne(ctx);
    ctx.chain.land(hash, 11);
    await runDurableObjectAlarm(ctx.stub);
    expect(await ctx.stub.status(hash)).toEqual({ status: "failed" });
    expect((await ctx.stub.mint("usdt", addr(1), "10.0.0.1")).kind).toBe("ok");
  });

  it("AE3: a tx absent past timeout height + margin fails, frees slots and resyncs the sequence", async () => {
    const ctx = await setup();
    const hash = await mintOne(ctx);
    ctx.chain.evictMempool();
    ctx.chain.height = 100 + 20 + 3; // exactly at the margin: still pending
    await runDurableObjectAlarm(ctx.stub);
    expect(await ctx.stub.status(hash)).toEqual({ status: "pending" });
    ctx.chain.height = 124;
    await runDurableObjectAlarm(ctx.stub);
    expect(await ctx.stub.status(hash)).toEqual({ status: "failed" });
    expect((await ctx.stub.mint("usdt", addr(1), "10.0.0.1")).kind).toBe("ok");
    // The new tx reused the expired sequence.
    expect(ctx.chain.broadcasts.at(-1)?.sequence).toBe(5);
  });

  it("an RPC error during the check leaves txs pending", async () => {
    const ctx = await setup();
    const hash = await mintOne(ctx);
    ctx.chain.getTxError = new Error("rpc down");
    ctx.chain.height = 500;
    await runDurableObjectAlarm(ctx.stub);
    expect(await ctx.stub.status(hash)).toEqual({ status: "pending" });
  });

  it("does not free slots when the sequence was consumed but the indexer cannot find the tx", async () => {
    const ctx = await setup({ stalePendingMs: 60_000 });
    const hash = await mintOne(ctx);
    ctx.chain.committedSequence = 6; // sequence 5 consumed on chain, but getTx returns null
    ctx.chain.height = 500;
    await runDurableObjectAlarm(ctx.stub);
    expect(await ctx.stub.status(hash)).toEqual({ status: "pending" });
    expect(await ctx.stub.mint("usdt", addr(1), "11.0.0.1")).toEqual({ kind: "limited", scope: "address" });
    ctx.clock.now += 60_001;
    await runDurableObjectAlarm(ctx.stub);
    expect(await ctx.stub.status(hash)).toEqual({ status: "failed" });
    expect(await ctx.stub.mint("usdt", addr(1), "11.0.0.1")).toEqual({ kind: "limited", scope: "address" });
  });

  it("a getTx error for one tx does not block resolving the others", async () => {
    const ctx = await setup();
    const a = await mintOne(ctx, 1);
    const b = await mintOne(ctx, 2);
    ctx.chain.land(b);
    const getTx = ctx.chain.getTx.bind(ctx.chain);
    ctx.chain.getTx = async (hash) => {
      if (hash === a) throw new Error("rpc hiccup");
      return getTx(hash);
    };
    await runDurableObjectAlarm(ctx.stub);
    expect(await ctx.stub.status(a)).toEqual({ status: "pending" });
    expect(await ctx.stub.status(b)).toEqual({ status: "included" });
  });

  it("an expiry does not rewind the sequence below a tx that already landed", async () => {
    const ctx = await setup();
    const a = await mintOne(ctx, 1); // seq 5
    const b = await mintOne(ctx, 2); // seq 6
    // a lands late in a fork-free world: committed advances past both, b is absent.
    ctx.chain.land(a);
    ctx.chain.committedSequence = 7;
    ctx.chain.height = 200;
    await runDurableObjectAlarm(ctx.stub);
    expect(await ctx.stub.status(b)).toEqual({ status: "pending" }); // consumed: no rewind, no release
    ctx.chain.mempoolSequence = 7;
    expect((await ctx.stub.mint("btc", addr(3), "10.0.0.3")).kind).toBe("ok");
    expect(ctx.chain.broadcasts.at(-1)?.sequence).toBe(7);
  });

  it("status of an unknown hash is null", async () => {
    const { stub } = await setup();
    expect(await stub.status("F".repeat(64))).toBeNull();
  });

  it("the alarm stays armed while slots exist and sweeps them after 24h", async () => {
    const ctx = await setup();
    const hash = await mintOne(ctx);
    ctx.chain.land(hash);
    await runDurableObjectAlarm(ctx.stub);
    const alarm = await runInDurableObject(ctx.stub, (_i, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    ctx.clock.now += 24 * 60 * 60 * 1000 + 1;
    await runDurableObjectAlarm(ctx.stub);
    const rows = await runInDurableObject(ctx.stub, (_i, state) =>
      state.storage.sql.exec("SELECT COUNT(*) AS n FROM slots").one().n,
    );
    expect(rows).toBe(0);
    expect(await ctx.stub.status(hash)).toBeNull();
  });
});
