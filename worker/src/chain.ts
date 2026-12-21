import { encodeSecp256k1Pubkey } from "@cosmjs/amino";
import { stringToPath, sha256 } from "@cosmjs/crypto";
import { toHex } from "@cosmjs/encoding";
import { DirectSecp256k1HdWallet, type EncodeObject } from "@cosmjs/proto-signing";
import { SigningCosmWasmClient } from "@cosmjs/cosmwasm-stargate";
import { BroadcastTxError, GasPrice, QueryClient, calculateFee, setupTxExtension } from "@cosmjs/stargate";
import { connectComet, type CometClient } from "@cosmjs/tendermint-rpc";
import { TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";

/** A signed transaction whose hash is known before broadcasting. */
export interface SignedTx {
  readonly hash: string;
  readonly bytes: Uint8Array;
}

/** Result of looking a transaction up on chain. */
export interface TxResult {
  readonly height: number;
  /** 0 = executed successfully; anything else = included but failed. */
  readonly code: number;
}

/**
 * The node rejected the transaction in CheckTx, so it can never land.
 * Every other broadcast error is ambiguous (the tx may still be in a mempool).
 */
export class BroadcastRejected extends Error {
  constructor(
    readonly code: number,
    readonly log: string,
    /** Set for sequence mismatches; parsed from "expected N, got M" when present. */
    readonly expectedSequence: number | undefined,
    readonly isSequenceMismatch: boolean,
  ) {
    super(`broadcast rejected (code ${code})`);
  }
}

/** Everything the coordinator needs from the chain. Faked in tests. */
export interface Chain {
  /** Faucet address, account number and chain id. Derives the wallet on first call. */
  init(): Promise<{ address: string; accountNumber: number; chainId: string }>;
  /** Committed account sequence (does not see the faucet's own mempool txs). */
  getSequence(): Promise<number>;
  getHeight(): Promise<number>;
  /** Simulates (at the given sequence), signs and returns the tx with its hash. */
  prepare(msg: EncodeObject, sequence: number, timeoutHeight: number): Promise<SignedTx>;
  /** Throws BroadcastRejected on CheckTx rejection; any other throw is ambiguous. */
  broadcast(tx: SignedTx): Promise<void>;
  /** null = not (yet) indexed. Throws on RPC failure — never conflate with "not found". */
  getTx(hash: string): Promise<TxResult | null>;
}

const SEQUENCE_MISMATCH_CODE = 32; // sdkerrors.ErrWrongSequence
const GAS_ADJUSTMENT = 1.4;
const RPC_TIMEOUT_MS = 10_000;

export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function parseExpectedSequence(log: string | undefined): number | undefined {
  const match = /expected (\d+)/.exec(log ?? "");
  return match ? Number(match[1]) : undefined;
}

/** Expected sequence from a sequence-mismatch error (simulate or CheckTx); undefined otherwise. */
export function expectedSequenceFromError(error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (!/sequence mismatch|incorrect account sequence/i.test(message)) return undefined;
  return parseExpectedSequence(message);
}

/** Maps a cosmjs broadcast error: definite CheckTx rejections become BroadcastRejected. */
export function classifyBroadcastError(error: unknown): unknown {
  if (!(error instanceof BroadcastTxError)) return error;
  const mismatch = error.code === SEQUENCE_MISMATCH_CODE && error.codespace === "sdk";
  return new BroadcastRejected(error.code, error.log ?? "", mismatch ? parseExpectedSequence(error.log) : undefined, mismatch);
}

export interface CosmjsChainConfig {
  rpcUrl: string;
  mnemonic: string;
  gasPrice: string;
}

/** Terra Classic (coin type 330) chain access through cosmjs over HTTP RPC. */
export class CosmjsChain implements Chain {
  private ready:
    | Promise<{
        comet: CometClient;
        client: SigningCosmWasmClient;
        query: QueryClient & ReturnType<typeof setupTxExtension>;
        address: string;
        pubkey: Uint8Array;
        accountNumber: number;
        chainId: string;
      }>
    | undefined;

  constructor(private readonly config: CosmjsChainConfig) {}

  private connect() {
    this.ready ??= (async () => {
      const wallet = await DirectSecp256k1HdWallet.fromMnemonic(this.config.mnemonic, {
        prefix: "terra",
        hdPaths: [stringToPath("m/44'/330'/0'/0/0")],
      });
      const [account] = await wallet.getAccounts();
      const comet = await withTimeout(connectComet(this.config.rpcUrl), RPC_TIMEOUT_MS, "connect");
      const client = SigningCosmWasmClient.createWithSigner(comet, wallet, {
        gasPrice: GasPrice.fromString(this.config.gasPrice),
      });
      const query = QueryClient.withExtensions(comet, setupTxExtension);
      const [chainId, onChain] = await Promise.all([
        withTimeout(client.getChainId(), RPC_TIMEOUT_MS, "chain id"),
        withTimeout(client.getAccount(account.address), RPC_TIMEOUT_MS, "account"),
      ]);
      if (!onChain) throw new Error(`faucet account ${account.address} does not exist on chain`);
      return {
        comet,
        client,
        query,
        address: account.address,
        pubkey: account.pubkey,
        accountNumber: Number(onChain.accountNumber),
        chainId,
      };
    })();
    // A failed connect must not poison every later request.
    this.ready.catch(() => (this.ready = undefined));
    return this.ready;
  }

  async init() {
    const { address, accountNumber, chainId } = await this.connect();
    return { address, accountNumber, chainId };
  }

  async getSequence() {
    const { client, address } = await this.connect();
    const { sequence } = await withTimeout(client.getSequence(address), RPC_TIMEOUT_MS, "sequence");
    return Number(sequence);
  }

  async getHeight() {
    const { client } = await this.connect();
    return withTimeout(client.getHeight(), RPC_TIMEOUT_MS, "height");
  }

  async prepare(msg: EncodeObject, sequence: number, timeoutHeight: number): Promise<SignedTx> {
    const { client, query, address, pubkey, accountNumber, chainId } = await this.connect();
    // Simulate at the locally tracked sequence: cosmjs' own simulate() would use the committed
    // sequence and fail while earlier faucet txs are still in the mempool. Simulation also
    // covers Terra Classic's tax-as-gas on native sends.
    const { gasInfo } = await withTimeout(
      query.tx.simulate([client.registry.encodeAsAny(msg)], "", encodeSecp256k1Pubkey(pubkey), sequence),
      RPC_TIMEOUT_MS,
      "simulate",
    );
    const gas = Math.ceil(Number(gasInfo?.gasUsed ?? 0) * GAS_ADJUSTMENT);
    const fee = calculateFee(gas, GasPrice.fromString(this.config.gasPrice));
    const raw = await client.sign(address, [msg], fee, "", { accountNumber, sequence, chainId }, BigInt(timeoutHeight));
    const bytes = TxRaw.encode(raw).finish();
    return { hash: toHex(sha256(bytes)).toUpperCase(), bytes };
  }

  async broadcast(tx: SignedTx): Promise<void> {
    const { client } = await this.connect();
    try {
      await withTimeout(client.broadcastTxSync(tx.bytes), RPC_TIMEOUT_MS, "broadcast");
    } catch (error) {
      throw classifyBroadcastError(error);
    }
  }

  async getTx(hash: string): Promise<TxResult | null> {
    const { client } = await this.connect();
    const tx = await withTimeout(client.getTx(hash), RPC_TIMEOUT_MS, "getTx");
    return tx ? { height: tx.height, code: tx.code } : null;
  }
}
