export type TxOutcome = "included" | "failed" | "pending";

export interface PollOptions {
  intervalMs?: number;
  /** Give up and report "pending" after this long. */
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const DEFAULT_EXPLORER = "https://finder.terra-classic.hexxagon.io/rebel-2/tx/{hash}";

/** Explorer link for a tx hash; template from VITE_EXPLORER_TX_URL (must contain `{hash}`). */
export function explorerTxUrl(hash: string, template: string | undefined = import.meta.env.VITE_EXPLORER_TX_URL): string {
  return (template || DEFAULT_EXPLORER).replace("{hash}", encodeURIComponent(hash));
}

/**
 * Polls GET /v1/tx/:hash until the faucet reports the tx as included or failed.
 * Network errors and non-200 answers are retried until the timeout.
 */
export async function pollTxStatus(hash: string, options: PollOptions = {}): Promise<TxOutcome> {
  const {
    intervalMs = 3000,
    // Covers expiry: ~20 blocks timeout + 3 margin + alarm interval, with room for slow blocks.
    timeoutMs = 300_000,
    fetchFn = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  } = options;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    try {
      const res = await fetchFn(`/v1/tx/${hash}`, { headers: { accept: "application/json" } });
      if (res.ok) {
        const { status } = (await res.json()) as { status?: string };
        if (status === "included" || status === "failed") return status;
      }
    } catch {
      // transient network error: keep polling
    }
    await sleep(intervalMs);
  }
  return "pending";
}
