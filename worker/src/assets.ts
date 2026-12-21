import type { EncodeObject } from "@cosmjs/proto-signing";
import { toUtf8 } from "@cosmjs/encoding";

/** How the faucet delivers an asset. */
export type Asset =
  | { kind: "cw20-mint"; contract: string; amount: string }
  | { kind: "cw20-transfer"; contract: string; amount: string }
  | { kind: "native"; denom: string; amount: string };

/**
 * Faucet asset table (rebel-2). Carried over from the Express handlers;
 * the `gold`/`silver` stubs were dropped (they never produced real txs).
 */
export const ASSETS: Readonly<Record<string, Asset>> = {
  lunc: { kind: "native", denom: "uluna", amount: "50250000000" },
  juris: {
    kind: "cw20-transfer",
    contract: "terra1w7d0jqehn0ja3hkzsm0psk6z2hjz06lsq0nxnwkzkkq4fqwgq6tqa5te8e",
    amount: "50000000000",
  },
  usdt: {
    kind: "cw20-mint",
    contract: "terra12yh4swzkm2acjsk57u77ems8v6q5nrc0aeekn37jxgpxdfrstnnsd7lqqq",
    amount: "1000000000",
  },
  paxg: {
    kind: "cw20-mint",
    contract: "terra10jv9jll42c765xwt5aw65htp3lc433qy2nefvkh4ushlente6fqqk6xsul",
    amount: "300000",
  },
  btc: {
    kind: "cw20-mint",
    contract: "terra12x7n2cpnpctghhhvn9xh7tl6yh0u9jyvr4kjhphw69jpp85x24nsphmqt0",
    amount: "100000",
  },
  usdc: {
    kind: "cw20-mint",
    contract: "terra154hadnff5fu6lj2nlf0zpqlfmaquy0qelhvd8qrpgtlsyvvtywkqsd05p3",
    amount: "1000000000",
  },
  eth: {
    kind: "cw20-mint",
    contract: "terra1jha0esm2dygyyvmupdxqt2vy59mq6kh5f2c3a8z8d6tjyq3ahtvqet3m82",
    amount: "300000",
  },
};

export function getAsset(name: string): Asset | undefined {
  return Object.prototype.hasOwnProperty.call(ASSETS, name) ? ASSETS[name] : undefined;
}

/** Builds the single message that delivers `asset` from the faucet `sender` to `receiver`. */
export function buildMessage(asset: Asset, sender: string, receiver: string): EncodeObject {
  if (asset.kind === "native") {
    return {
      typeUrl: "/cosmos.bank.v1beta1.MsgSend",
      value: {
        fromAddress: sender,
        toAddress: receiver,
        amount: [{ denom: asset.denom, amount: asset.amount }],
      },
    };
  }
  const execute =
    asset.kind === "cw20-mint"
      ? { mint: { recipient: receiver, amount: asset.amount } }
      : { transfer: { recipient: receiver, amount: asset.amount } };
  return {
    typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract",
    value: {
      sender,
      contract: asset.contract,
      msg: toUtf8(JSON.stringify(execute)),
      funds: [],
    },
  };
}
