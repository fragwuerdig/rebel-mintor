import { SELF, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { toBech32 } from "@cosmjs/encoding";
import { beforeEach, describe, expect, it } from "vitest";
import { BroadcastRejected } from "../src/chain";
import type { Coordinator } from "../src/coordinator";
import { clientKey, isTerraAddress } from "../src/index";
import { FakeChain } from "./fake-chain";

const addr = (n: number) => toBech32("terra", new Uint8Array(20).fill(n));
let chain: FakeChain;

beforeEach(async () => {
  chain = new FakeChain();
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName("coordinator"));
  await runInDurableObject(stub, (instance: Coordinator) => {
    instance.configureForTest({ chain, settings: { alarmIntervalMs: 3_600_000 } });
  });
});

function mint(asset: string, body: unknown, init: { ip?: string; contentType?: string; method?: string } = {}) {
  return SELF.fetch(`https://faucet.test/v1/mint/${asset}`, {
    method: init.method ?? "POST",
    headers: {
      "content-type": init.contentType ?? "application/json",
      "CF-Connecting-IP": init.ip ?? "203.0.113.7",
    },
    body: init.method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /v1/mint/:asset", () => {
  it("returns the tx hash and passes the client IP to the coordinator", async () => {
    const res = await mint("usdt", { receiver: addr(1) }, { ip: "198.51.100.1" });
    expect(res.status).toBe(200);
    const body = await res.json<{ success: boolean; txHash: string }>();
    expect(body.success).toBe(true);
    expect(body.txHash).toMatch(/^[0-9A-F]{64}$/);
    // Same IP, different address: limited per IP.
    const again = await mint("usdt", { receiver: addr(2) }, { ip: "198.51.100.1" });
    expect(again.status).toBe(429);
    expect(await again.json()).toEqual({ error: "Rate limit exceeded for this IP. Try again later." });
  });

  it("rejects receivers without the terra1 prefix or with a bad checksum", async () => {
    expect((await mint("usdt", { receiver: "cosmos1abc" })).status).toBe(400);
    const bad = addr(3).slice(0, -1) + (addr(3).endsWith("q") ? "p" : "q");
    expect((await mint("usdt", { receiver: bad })).status).toBe(400);
    expect(chain.broadcasts).toHaveLength(0);
  });

  it("rejects a missing body field or invalid JSON with 400", async () => {
    expect((await mint("usdt", {})).status).toBe(400);
    expect((await mint("usdt", "{not json")).status).toBe(400);
  });

  it("requires a JSON content type and a small body", async () => {
    expect((await mint("usdt", { receiver: addr(4) }, { contentType: "text/plain" })).status).toBe(415);
    expect((await mint("usdt", { receiver: addr(4), pad: "x".repeat(2000) })).status).toBe(413);
  });

  it("unknown assets, including the dropped gold/silver stubs, return 404", async () => {
    for (const asset of ["gold", "silver", "doge"]) {
      const res = await mint(asset, { receiver: addr(5) });
      expect(res.status).toBe(404);
    }
  });

  it("maps a broadcast rejection to 502 without leaking node error text", async () => {
    chain.nextBroadcastError = new BroadcastRejected(5, "insufficient funds: 1uluna < 50250000000uluna", undefined, false);
    const res = await mint("lunc", { receiver: addr(6) }, { ip: "198.51.100.6" });
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain("insufficient");
  });

  it("same address from another IP is limited per address", async () => {
    expect((await mint("eth", { receiver: addr(8) }, { ip: "198.51.100.8" })).status).toBe(200);
    const res = await mint("eth", { receiver: addr(8) }, { ip: "198.51.100.9" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "Rate limit exceeded for this address. Try again later." });
  });

  it("IPv6 clients in the same /64 share one rate-limit slot", async () => {
    expect((await mint("paxg", { receiver: addr(10) }, { ip: "2001:db8:1:2::1" })).status).toBe(200);
    expect((await mint("paxg", { receiver: addr(11) }, { ip: "2001:db8:1:2:ffff::9" })).status).toBe(429);
    expect((await mint("paxg", { receiver: addr(12) }, { ip: "2001:db8:1:3::1" })).status).toBe(200);
  });

  it("returns 503 when the coordinator is busy", async () => {
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName("coordinator"));
    await runInDurableObject(stub, (instance: Coordinator) => instance.configureForTest({ settings: { maxQueue: 0 } }));
    const res = await mint("usdc", { receiver: addr(13) }, { ip: "198.51.100.13" });
    expect(res.status).toBe(503);
    await runInDurableObject(stub, (instance: Coordinator) => instance.configureForTest({ settings: { maxQueue: 20 } }));
  });

  it("an unexpected coordinator error is a 500 without details", async () => {
    chain.prepareError = undefined;
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName("coordinator"));
    // DO RPC refuses instance-level overrides, so the call itself fails inside the coordinator:
    // exactly the "unexpected coordinator error" path the router must turn into a bare 500.
    await runInDurableObject(stub, (instance: Coordinator) => {
      Object.defineProperty(instance, "mint", {
        configurable: true,
        value: async () => {
          throw new Error("secret-ish internal detail");
        },
      });
    });
    try {
      const res = await mint("usdc", { receiver: addr(14) }, { ip: "198.51.100.14" });
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain("secret-ish");
    } finally {
      await runInDurableObject(stub, (instance: Coordinator) => {
        delete (instance as unknown as Record<string, unknown>).mint;
      });
    }
  });

  it("a malformed percent-encoded asset is a 404, not a 500", async () => {
    expect((await mint("%E0%A4%A", { receiver: addr(15) })).status).toBe(404);
  });

  it("GET on the mint route is 405", async () => {
    expect((await mint("usdt", undefined, { method: "GET" })).status).toBe(405);
  });
});

describe("GET /v1/tx/:hash", () => {
  it("returns pending for a freshly sent tx and 404 for unknown hashes", async () => {
    const res = await mint("btc", { receiver: addr(7) }, { ip: "198.51.100.7" });
    const { txHash } = await res.json<{ txHash: string }>();
    const status = await SELF.fetch(`https://faucet.test/v1/tx/${txHash.toLowerCase()}`);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ txHash, status: "pending" });
    expect((await SELF.fetch(`https://faucet.test/v1/tx/${"E".repeat(64)}`)).status).toBe(404);
  });

  it("rejects malformed hashes before reaching the coordinator", async () => {
    expect((await SELF.fetch("https://faucet.test/v1/tx/not-a-hash")).status).toBe(400);
  });

  it("other paths are 404", async () => {
    expect((await SELF.fetch("https://faucet.test/v2/whatever")).status).toBe(404);
  });
});

describe("clientKey", () => {
  it("keeps IPv4, reduces IPv6 to its /64 and handles a missing header", () => {
    expect(clientKey("203.0.113.7")).toBe("203.0.113.7");
    expect(clientKey("2001:0db8:0001:0002:0000:0000:0000:0001")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clientKey("::1")).toBe("0:0:0:0::/64");
    expect(clientKey(null)).toBe("unknown");
  });
});

describe("isTerraAddress", () => {
  it("accepts 20- and 32-byte terra addresses and rejects other prefixes", () => {
    expect(isTerraAddress(addr(1))).toBe(true);
    expect(isTerraAddress(toBech32("terra", new Uint8Array(32).fill(1)))).toBe(true);
    expect(isTerraAddress(toBech32("cosmos", new Uint8Array(20).fill(1)))).toBe(false);
    expect(isTerraAddress(toBech32("terra", new Uint8Array(10).fill(1)))).toBe(false);
    expect(isTerraAddress(42)).toBe(false);
  });
});
