import { BroadcastRejected, type Chain, type SignedTx, type TxResult } from "../src/chain";

export const FAUCET = "terra1x46rqay4d3cssq8gxxvqz8xt6nwlz4td20k38v"; // throwaway test address

/** In-memory chain: mempool sequence check, controllable heights, inclusion and failures. */
export class FakeChain implements Chain {
  height = 100;
  committedSequence = 5;
  mempoolSequence = 5;
  readonly included = new Map<string, TxResult>();
  readonly broadcasts: { hash: string; sequence: number; timeoutHeight: number }[] = [];
  private readonly meta = new Map<string, { sequence: number; timeoutHeight: number }>();
  private counter = 0;
  /** Await before each broadcast (to hold the mutex). */
  gate: Promise<void> | undefined;
  /** Throw this from the next broadcast instead of accepting. */
  nextBroadcastError: Error | undefined;
  prepareError: Error | undefined;
  getTxError: Error | undefined;

  async init() {
    return { address: FAUCET, accountNumber: 1, chainId: "rebel-2" };
  }
  async getSequence() {
    return this.committedSequence;
  }
  async getHeight() {
    return this.height;
  }
  async prepare(_msg: unknown, sequence: number, timeoutHeight: number): Promise<SignedTx> {
    if (this.prepareError) throw this.prepareError;
    const hash = (++this.counter).toString(16).toUpperCase().padStart(64, "A");
    this.meta.set(hash, { sequence, timeoutHeight });
    return { hash, bytes: new Uint8Array() };
  }
  async broadcast(tx: SignedTx) {
    if (this.gate) await this.gate;
    if (this.nextBroadcastError) {
      const error = this.nextBroadcastError;
      this.nextBroadcastError = undefined;
      throw error;
    }
    const { sequence, timeoutHeight } = this.meta.get(tx.hash)!;
    if (sequence !== this.mempoolSequence) {
      throw new BroadcastRejected(
        32,
        `account sequence mismatch, expected ${this.mempoolSequence}, got ${sequence}: incorrect account sequence`,
        this.mempoolSequence,
        true,
      );
    }
    this.mempoolSequence++;
    this.broadcasts.push({ hash: tx.hash, sequence, timeoutHeight });
  }
  async getTx(hash: string) {
    if (this.getTxError) throw this.getTxError;
    return this.included.get(hash) ?? null;
  }
  /** Commit a broadcast tx into a block with the given result code. */
  land(hash: string, code = 0) {
    this.included.set(hash, { height: this.height, code });
    this.committedSequence++;
  }
  /** Drop everything from the mempool (e.g. after timeout heights pass). */
  evictMempool() {
    this.mempoolSequence = this.committedSequence;
  }
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
