import type { Coordinator } from "./coordinator";

export interface Env {
  COORDINATOR: DurableObjectNamespace<Coordinator>;
  /** Secret: set by `npm run deploy` (prod) or worker/.dev.vars (local). Never log it. */
  MNEMONIC: string;
  RPC_URL: string;
  GAS_PRICE: string;
  LOG_LEVEL?: string;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

/**
 * Structured console logging. Only pass plain, non-secret fields: never the env object,
 * the mnemonic, or raw RPC/signer error objects (log `errorMessage(e)` instead).
 */
export function createLogger(levelName: string | undefined) {
  const min = LEVELS[(levelName as Level) ?? "info"] ?? LEVELS.info;
  const emit = (level: Level, msg: string, fields?: Record<string, string | number | boolean | undefined>) => {
    if (LEVELS[level] < min) return;
    const line = JSON.stringify({ level, msg, ...fields });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  };
  return {
    debug: (msg: string, f?: Record<string, string | number | boolean | undefined>) => emit("debug", msg, f),
    info: (msg: string, f?: Record<string, string | number | boolean | undefined>) => emit("info", msg, f),
    warn: (msg: string, f?: Record<string, string | number | boolean | undefined>) => emit("warn", msg, f),
    error: (msg: string, f?: Record<string, string | number | boolean | undefined>) => emit("error", msg, f),
  };
}

export type Logger = ReturnType<typeof createLogger>;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
}
