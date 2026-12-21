declare namespace Cloudflare {
  interface Env {
    COORDINATOR: DurableObjectNamespace<import("../src/coordinator").Coordinator>;
    MNEMONIC: string;
    RPC_URL: string;
    GAS_PRICE: string;
    LOG_LEVEL?: string;
    SPIKE_LIVE?: string;
  }
}
