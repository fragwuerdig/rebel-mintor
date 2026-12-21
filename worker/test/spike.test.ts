// U2 feasibility spike: cosmjs 0.38 in workerd. Live RPC part runs only with SPIKE_LIVE=1.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { stringToPath } from "@cosmjs/crypto";
import { SigningCosmWasmClient } from "@cosmjs/cosmwasm-stargate";
import { GasPrice, calculateFee } from "@cosmjs/stargate";
import { TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { connectComet } from "@cosmjs/tendermint-rpc";
import { ASSETS, buildMessage } from "../src/assets";

const MNEMONIC = "test test test test test test test test test test test junk";
const LIVE = (env as unknown as { SPIKE_LIVE?: string }).SPIKE_LIVE === "1";

describe("spike: cosmjs on workerd", () => {
  it("derives the Terra wallet and signs cw20 + native txs offline", async () => {
    const t0 = Date.now();
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(MNEMONIC, {
      prefix: "terra",
      hdPaths: [stringToPath("m/44'/330'/0'/0/0")],
    });
    const [acct] = await wallet.getAccounts();
    const client = await SigningCosmWasmClient.offline(wallet);
    const fee = calculateFee(300_000, GasPrice.fromString("29uluna"));
    const signer = { accountNumber: 1, sequence: 7, chainId: "rebel-2" };
    for (const name of ["usdt", "juris", "lunc"]) {
      const raw = await client.sign(acct.address, [buildMessage(ASSETS[name], acct.address, acct.address)], fee, "", signer, 123n);
      expect(TxRaw.encode(raw).finish().length).toBeGreaterThan(100);
    }
    console.log(`[spike] faucet-style address ${acct.address}; derive+3 signs wall ${Date.now() - t0}ms`);
    expect(acct.address.startsWith("terra1")).toBe(true);
  });

  it.runIf(LIVE)("reaches rebel-2 over HTTP RPC (status, height, getTx miss)", async () => {
    const comet = await connectComet("https://rpc.luncblaze.com");
    const status = await comet.status();
    expect(status.nodeInfo.network).toBe("rebel-2");
    const client = SigningCosmWasmClient.createWithSigner(
      comet,
      await DirectSecp256k1HdWallet.fromMnemonic(MNEMONIC, { prefix: "terra" }),
    );
    expect(await client.getHeight()).toBeGreaterThan(0);
    expect(await client.getTx("0".repeat(64))).toBeNull();
    console.log(`[spike] rebel-2 height ${status.syncInfo.latestBlockHeight}`);
  });
});
