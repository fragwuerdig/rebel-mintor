import { fromBech32 } from "@cosmjs/encoding";
import { getAsset } from "./assets";
import type { MintResult } from "./coordinator";
import { createLogger, errorMessage, type Env } from "./env";

export { Coordinator } from "./coordinator";

const MAX_BODY_BYTES = 1024;
const TX_HASH = /^[0-9a-fA-F]{64}$/;
const BECH32_MAX_LENGTH = 90;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Full bech32 check: valid checksum, `terra` prefix, 20-byte account or 32-byte contract address. */
export function isTerraAddress(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("terra1")) return false;
  try {
    // Explicit limit: cosmjs 0.38's default (Infinity) is rejected by @scure/base >= 2.x.
    const { prefix, data } = fromBech32(value, BECH32_MAX_LENGTH);
    return prefix === "terra" && (data.length === 20 || data.length === 32);
  } catch {
    return false;
  }
}

function coordinator(env: Env) {
  return env.COORDINATOR.get(env.COORDINATOR.idFromName("coordinator"));
}

const MINT_RESPONSES: Record<Exclude<MintResult["kind"], "ok">, [number, string]> = {
  limited: [429, "Rate limit exceeded. Try again later."],
  busy: [503, "The faucet is busy. Try again in a minute."],
  failed: [502, "The faucet could not send the transaction. Try again later."],
  "unknown-asset": [404, "Unknown asset."],
};

async function handleMint(request: Request, env: Env, assetName: string): Promise<Response> {
  if (!getAsset(assetName)) return json(404, { error: `No handler for '${assetName}'` });
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json(415, { error: "Expected a JSON body." });
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json(413, { error: "Request body too large." });
  let receiver: unknown;
  try {
    receiver = (JSON.parse(raw) as { receiver?: unknown } | null)?.receiver;
  } catch {
    return json(400, { error: "Missing 'name' or 'receiver' field." });
  }
  if (receiver === undefined || receiver === "") return json(400, { error: "Missing 'name' or 'receiver' field." });
  if (!isTerraAddress(receiver)) return json(400, { error: "Missing or invalid 'receiver' field." });

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const result = await coordinator(env).mint(assetName, receiver, ip);
  if (result.kind === "ok") {
    return json(200, { success: true, txHash: result.txHash, message: `Mint request for ${receiver} accepted.` });
  }
  if (result.kind === "limited") {
    const scope = result.scope === "address" ? "this address" : "this IP";
    return json(429, { error: `Rate limit exceeded for ${scope}. Try again later.` });
  }
  const [status, error] = MINT_RESPONSES[result.kind];
  return json(status, { error });
}

async function handleStatus(env: Env, hash: string): Promise<Response> {
  if (!TX_HASH.test(hash)) return json(400, { error: "Invalid transaction hash." });
  const status = await coordinator(env).status(hash);
  return status ? json(200, { txHash: hash.toUpperCase(), ...status }) : json(404, { error: "Unknown transaction." });
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    const mint = /^\/v1\/mint\/([^/]+)$/.exec(pathname);
    const tx = /^\/v1\/tx\/([^/]+)$/.exec(pathname);
    try {
      if (mint) {
        if (request.method !== "POST") return json(405, { error: "Method not allowed." });
        return await handleMint(request, env, decodeURIComponent(mint[1]).toLowerCase());
      }
      if (tx) {
        if (request.method !== "GET") return json(405, { error: "Method not allowed." });
        return await handleStatus(env, tx[1]);
      }
      return json(404, { error: "Not found." });
    } catch (error) {
      createLogger(env.LOG_LEVEL).error("request failed", { path: pathname, error: errorMessage(error) });
      return json(500, { error: "Internal server error." });
    }
  },
} satisfies ExportedHandler<Env>;
