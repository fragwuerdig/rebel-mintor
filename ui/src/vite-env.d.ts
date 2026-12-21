/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Explorer tx URL template containing `{hash}`. */
  readonly VITE_EXPLORER_TX_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
