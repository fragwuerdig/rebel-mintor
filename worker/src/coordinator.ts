import { DurableObject } from "cloudflare:workers";
import { getAsset, buildMessage } from "./assets";
import { BroadcastRejected, CosmjsChain, expectedSequenceFromError, type Chain, type SignedTx } from "./chain";
import { createLogger, errorMessage, type Env, type Logger } from "./env";

export type MintResult =
  | { kind: "ok"; txHash: string }
  | { kind: "limited"; scope: "ip" | "address" | "failures" }
  | { kind: "busy" }
  | { kind: "failed" }
  | { kind: "unknown-asset" };

export type TxStatus = "pending" | "included" | "failed";

export interface CoordinatorSettings {
  rateLimitMs: number;
  maxQueue: number;
  queueWaitMs: number;
  /** Blocks after the current height until a tx can no longer land. */
  timeoutBlocks: number;
  /** Extra blocks past timeout height before "absent" counts as definitive (indexer lag). */
  expiryMarginBlocks: number;
  alarmIntervalMs: number;
  /** Request-attributable broadcast rejections per IP within failureWindowMs before the IP is refused. */
  maxFailuresPerIp: number;
  failureWindowMs: number;
  /** Give up on a tx still pending after this long (marked failed, slots kept: no double payout). */
  stalePendingMs: number;
}

/**
 * CheckTx codes caused by the faucet or the node, not by the request: they never count as a
 * strike against the requesting IP. (sdk: 5 insufficient funds, 11 out of gas, 13 insufficient
 * fee, 19 tx in mempool cache, 20 mempool full, 32 wrong sequence.)
 */
const FAUCET_SIDE_CODES = new Set([5, 11, 13, 19, 20, 32]);

export const DEFAULT_SETTINGS: CoordinatorSettings = {
  rateLimitMs: 24 * 60 * 60 * 1000,
  maxQueue: 20,
  queueWaitMs: 25_000,
  timeoutBlocks: 20,
  expiryMarginBlocks: 3,
  alarmIntervalMs: 4_000,
  maxFailuresPerIp: 5,
  failureWindowMs: 10 * 60 * 1000,
  stalePendingMs: 30 * 60 * 1000,
};

type PendingTx = {
  hash: string;
  sequence: number;
  timeout_height: number;
  created_at: number;
};

interface QueueEntry {
  started: boolean;
  cancelled: boolean;
}

/**
 * Single faucet coordinator (one instance, `idFromName("coordinator")`).
 * Owns the wallet, the locally tracked account sequence, the rate-limit slots and the
 * pending-transaction records. All sequence reads/writes run inside `exclusive()`.
 */
export class Coordinator extends DurableObject<Env> {
  private chain: Chain;
  private settings: CoordinatorSettings = DEFAULT_SETTINGS;
  private now: () => number = () => Date.now();
  private log: Logger;
  private tail: Promise<unknown> = Promise.resolve();
  private queued = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.log = createLogger(env.LOG_LEVEL);
    this.chain = new CosmjsChain({ rpcUrl: env.RPC_URL, mnemonic: env.MNEMONIC, gasPrice: env.GAS_PRICE });
    // Not awaited by design: the runtime holds incoming events until this settles.
    void ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS slots (key TEXT PRIMARY KEY, created_at INTEGER NOT NULL, tx_hash TEXT)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS txs (
        hash TEXT PRIMARY KEY, sequence INTEGER NOT NULL, timeout_height INTEGER NOT NULL,
        status TEXT NOT NULL, created_at INTEGER NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS failures (ip TEXT NOT NULL, created_at INTEGER NOT NULL)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
      // Reservations without a tx belong to requests that were queued in memory when the
      // object restarted; those requests are gone, so free their slots.
      sql.exec(`DELETE FROM slots WHERE tx_hash IS NULL`);
    });
  }

  /** Test hook: swap in a fake chain, clock or settings. */
  configureForTest(options: { chain?: Chain; now?: () => number; settings?: Partial<CoordinatorSettings> }) {
    if (options.chain) this.chain = options.chain;
    if (options.now) this.now = options.now;
    if (options.settings) this.settings = { ...this.settings, ...options.settings };
  }

  // ---------------------------------------------------------------- public RPC

  async mint(assetName: string, receiver: string, ip: string): Promise<MintResult> {
    const asset = getAsset(assetName);
    if (!asset) return { kind: "unknown-asset" };
    const now = this.now();
    const since = now - this.settings.rateLimitMs;
    const sql = this.ctx.storage.sql;

    // Synchronous SQLite section: check-and-reserve is atomic (no await in between).
    sql.exec(`DELETE FROM slots WHERE created_at <= ?`, since);
    const failures = sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM failures WHERE ip = ? AND created_at > ?`, ip, now - this.settings.failureWindowMs)
      .one().n;
    if (failures >= this.settings.maxFailuresPerIp) return { kind: "limited", scope: "failures" };
    const ipKey = `ip:${assetName}:${ip}`;
    const addrKey = `addr:${assetName}:${receiver}`;
    if (sql.exec(`SELECT 1 FROM slots WHERE key = ?`, ipKey).toArray().length) return { kind: "limited", scope: "ip" };
    if (sql.exec(`SELECT 1 FROM slots WHERE key = ?`, addrKey).toArray().length) return { kind: "limited", scope: "address" };
    if (this.queued >= this.settings.maxQueue) return { kind: "busy" };
    sql.exec(`INSERT INTO slots (key, created_at, tx_hash) VALUES (?, ?, NULL), (?, ?, NULL)`, ipKey, now, addrKey, now);
    const keys = [ipKey, addrKey];

    this.queued++;
    const entry: QueueEntry = { started: false, cancelled: false };
    try {
      const turn = this.exclusive(async () => {
        if (entry.cancelled) return undefined;
        entry.started = true;
        try {
          return await this.signAndBroadcast(buildMessage(asset, (await this.chain.init()).address, receiver), keys, ip);
        } catch (error) {
          // Anything that escapes signAndBroadcast happened before a broadcast (e.g. wallet/RPC
          // init or sequence lookup failed), so nothing can land: free the slots.
          this.log.error("mint failed before broadcast", { asset: assetName, error: errorMessage(error) });
          this.releaseSlots(keys);
          return { kind: "failed" } as const;
        }
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), this.settings.queueWaitMs);
      });
      const first = await Promise.race([turn, timedOut]);
      if (timer !== undefined) clearTimeout(timer);
      if (first === "timeout" && !entry.started) {
        entry.cancelled = true;
        this.releaseSlots(keys);
        this.log.warn("mint dropped after queue wait", { asset: assetName });
        return { kind: "busy" };
      }
      const result = first === "timeout" ? await turn : first;
      return result ?? { kind: "busy" };
    } finally {
      this.queued--;
      // Never let alarm bookkeeping replace the mint result (e.g. an already-broadcast tx hash).
      await this.ensureAlarm().catch((error) => this.log.warn("could not arm alarm", { error: errorMessage(error) }));
    }
  }

  async status(hash: string): Promise<{ status: TxStatus } | null> {
    const row = this.ctx.storage.sql
      .exec<{ status: TxStatus }>(`SELECT status FROM txs WHERE hash = ?`, hash.toUpperCase())
      .toArray()[0];
    return row ? { status: row.status } : null;
  }

  // ---------------------------------------------------------------- alarm

  override async alarm(): Promise<void> {
    const now = this.now();
    const sql = this.ctx.storage.sql;
    const since = now - this.settings.rateLimitMs;
    sql.exec(`DELETE FROM slots WHERE created_at <= ?`, since);
    sql.exec(`DELETE FROM failures WHERE created_at <= ?`, now - this.settings.failureWindowMs);
    sql.exec(`DELETE FROM txs WHERE created_at <= ? AND status != 'pending'`, since);

    const pending = sql
      .exec<PendingTx>(`SELECT hash, sequence, timeout_height, created_at FROM txs WHERE status = 'pending' ORDER BY sequence`)
      .toArray();
    if (pending.length) {
      try {
        await this.resolvePending(pending);
      } catch (error) {
        // RPC trouble: leave everything pending and try again next tick.
        this.log.warn("inclusion check failed", { error: errorMessage(error) });
      }
    }
    await this.ensureAlarm();
  }

  private async resolvePending(pending: PendingTx[]) {
    const height = await this.chain.getHeight();
    let committed: number | undefined;
    let expiredSequence: number | undefined;
    for (const tx of pending) {
      let found;
      try {
        found = await this.chain.getTx(tx.hash); // null = not indexed (yet)
      } catch (error) {
        // One bad lookup must not block the others; retry next tick.
        this.log.warn("getTx failed", { hash: tx.hash, error: errorMessage(error) });
        this.giveUpIfStale(tx);
        continue;
      }
      if (found && found.code === 0) {
        this.setTxStatus(tx.hash, "included");
      } else if (found) {
        // Included but execution failed: nothing was delivered. The sequence was consumed.
        this.setTxStatus(tx.hash, "failed");
        this.releaseSlotsOfTx(tx.hash);
        this.log.warn("tx failed on chain", { hash: tx.hash, code: found.code });
      } else if (height > tx.timeout_height + this.settings.expiryMarginBlocks) {
        committed ??= await this.chain.getSequence();
        if (committed <= tx.sequence) {
          // Its sequence was never consumed and it can no longer land: definitively failed.
          this.setTxStatus(tx.hash, "failed");
          this.releaseSlotsOfTx(tx.hash);
          expiredSequence ??= tx.sequence;
          this.log.warn("tx expired without landing", { hash: tx.hash, sequence: tx.sequence });
        } else {
          // The sequence was consumed but the indexer cannot find the tx: it may have landed.
          // Never free the slots on a guess; give up quietly once stale.
          this.giveUpIfStale(tx);
        }
      } else {
        this.giveUpIfStale(tx);
      }
    }
    if (expiredSequence !== undefined) {
      const failed = expiredSequence;
      await this.exclusive(async () => {
        const current = await this.chain.getSequence();
        // Only rewind if the chain confirms the expired tx's sequence was never consumed.
        if (current <= failed) this.setSequence(current);
      });
    }
  }

  /** Stop tracking a tx that stayed unresolvable for too long. Keeps its slots (no double payout). */
  private giveUpIfStale(tx: PendingTx) {
    if (this.now() - tx.created_at < this.settings.stalePendingMs) return;
    this.setTxStatus(tx.hash, "failed");
    this.log.error("gave up tracking tx; slots kept", { hash: tx.hash, sequence: tx.sequence });
  }

  // ---------------------------------------------------------------- signing

  private async signAndBroadcast(msg: Parameters<Chain["prepare"]>[0], keys: string[], ip: string): Promise<MintResult> {
    let sequence = await this.localSequence();
    for (let attempt = 0; attempt < 2; attempt++) {
      let tx: SignedTx;
      let timeoutHeight: number;
      try {
        timeoutHeight = (await this.chain.getHeight()) + this.settings.timeoutBlocks;
        tx = await this.chain.prepare(msg, sequence, timeoutHeight);
      } catch (error) {
        // Nothing was broadcast (simulation/sign/RPC failure before sending).
        const expected = expectedSequenceFromError(error);
        if (expected !== undefined && attempt === 0) {
          sequence = expected;
          this.setSequence(sequence);
          continue;
        }
        this.log.warn("mint preparation failed", { error: errorMessage(error) });
        this.releaseSlots(keys);
        return { kind: "failed" };
      }

      try {
        await this.chain.broadcast(tx);
      } catch (error) {
        if (error instanceof BroadcastRejected) {
          if (error.isSequenceMismatch && attempt === 0) {
            sequence = error.expectedSequence ?? (await this.chain.getSequence());
            this.setSequence(sequence);
            continue;
          }
          this.log.warn("broadcast rejected", { code: error.code });
          this.releaseSlots(keys);
          if (!FAUCET_SIDE_CODES.has(error.code)) this.recordFailure(ip);
          return { kind: "failed" };
        }
        // Ambiguous (timeout/transport): the node may have accepted it. Track it like a
        // sent tx; the alarm settles it by inclusion or timeout height.
        this.log.warn("broadcast outcome unknown, tracking as pending", { hash: tx.hash, error: errorMessage(error) });
      }
      this.recordSent(tx.hash, sequence, timeoutHeight, keys);
      return { kind: "ok", txHash: tx.hash };
    }
    this.releaseSlots(keys);
    return { kind: "failed" };
  }

  private recordSent(hash: string, sequence: number, timeoutHeight: number, keys: string[]) {
    const sql = this.ctx.storage.sql;
    sql.exec(
      `INSERT OR REPLACE INTO txs (hash, sequence, timeout_height, status, created_at) VALUES (?, ?, ?, 'pending', ?)`,
      hash,
      sequence,
      timeoutHeight,
      this.now(),
    );
    for (const key of keys) sql.exec(`UPDATE slots SET tx_hash = ? WHERE key = ?`, hash, key);
    this.setSequence(sequence + 1);
  }

  // ---------------------------------------------------------------- helpers

  /** Runs `fn` after every previously queued turn; turns never overlap. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async localSequence(): Promise<number> {
    const row = this.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM state WHERE k = 'sequence'`).toArray()[0];
    if (row) return Number(row.v);
    const sequence = await this.chain.getSequence();
    this.setSequence(sequence);
    return sequence;
  }

  private setSequence(sequence: number) {
    this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO state (k, v) VALUES ('sequence', ?)`, String(sequence));
  }

  private setTxStatus(hash: string, status: TxStatus) {
    this.ctx.storage.sql.exec(`UPDATE txs SET status = ? WHERE hash = ?`, status, hash);
  }

  private releaseSlots(keys: string[]) {
    for (const key of keys) this.ctx.storage.sql.exec(`DELETE FROM slots WHERE key = ?`, key);
  }

  private releaseSlotsOfTx(hash: string) {
    this.ctx.storage.sql.exec(`DELETE FROM slots WHERE tx_hash = ?`, hash);
  }

  private recordFailure(ip: string) {
    this.ctx.storage.sql.exec(`INSERT INTO failures (ip, created_at) VALUES (?, ?)`, ip, this.now());
  }

  /** Keep the alarm armed while txs are pending (fast) or any row still needs sweeping. */
  private async ensureAlarm() {
    const sql = this.ctx.storage.sql;
    const pending = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM txs WHERE status = 'pending'`).one().n;
    const oldest = sql
      .exec<{ t: number | null }>(
        `SELECT MIN(t) AS t FROM (SELECT MIN(created_at) AS t FROM slots UNION ALL SELECT MIN(created_at) FROM failures
          UNION ALL SELECT MIN(created_at) FROM txs)`,
      )
      .one().t;
    let next: number | undefined;
    if (pending > 0) next = this.now() + this.settings.alarmIntervalMs;
    else if (oldest !== null) next = Math.max(this.now() + 1000, oldest + this.settings.rateLimitMs + 1000);
    const current = await this.ctx.storage.getAlarm();
    if (next === undefined) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
    } else if (current === null || current > next) {
      await this.ctx.storage.setAlarm(next);
    }
  }
}
