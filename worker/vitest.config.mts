import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Throwaway test mnemonic (well-known, never funded).
        bindings: {
          MNEMONIC: "test test test test test test test test test test test junk",
          SPIKE_LIVE: process.env.SPIKE_LIVE ?? "",
        },
      },
    }),
  ],
});
