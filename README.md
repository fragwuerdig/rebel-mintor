## Terra Classic Testnet Faucet

Permissionless access to test tokens on the Terra Classic `rebel-2` testnet.

- `ui/` – React + MUI frontend, deployed to **Cloudflare Pages**.
- `worker/` – API, deployed as a **Cloudflare Worker** with one coordinator **Durable Object**. The coordinator holds the faucet wallet, signs one transaction at a time, stores the 24h rate limits, and tracks whether each transaction landed.

The UI and API share one custom domain. Pages serves the UI, and a Worker route sends `/v1/*` to the API. The UI therefore only ever calls relative `/v1/...` paths.

### API

| Method | Path | Result |
|---|---|---|
| `POST` | `/v1/mint/:asset` with JSON `{ "receiver": "terra1..." }` | `200 { success, txHash, message }` once the tx is broadcast |
| `GET` | `/v1/tx/:hash` | `200 { txHash, status }` where `status` is `pending`, `included` or `failed` |

Assets: `lunc`, `juris`, `usdt`, `usdc`, `btc`, `eth`, `paxg` (see `worker/src/assets.ts`).

Errors return `{ error }` with one of these statuses:
- 400: invalid receiver or body
- 404: unknown asset
- 413/415: body too large, or not JSON
- 429: rate limited (24h per asset, per IP and per address)
- 503: busy, retry later
- 502: the transaction could not be sent

Rate-limit slots are freed again when a transaction can no longer land. That means it was rejected by the node, it executed with an error, or it was still absent after its timeout height.

### Local development

```sh
npm install
cp worker/.dev.vars.example worker/.dev.vars   # put a funded rebel-2 test mnemonic in it
npm run dev                                    # wrangler dev (API + DO) and vite (UI, proxies /v1)
npm test                                       # Worker tests run inside workerd; UI tests in node
```

Optional: set `VITE_EXPLORER_TX_URL` (see `ui/.env.example`) to change the explorer link template.

### Deploying

You need a Cloudflare account with the faucet's zone (domain) in it.

```sh
npm run deploy
```

The script deploys the API (Worker) and then the UI (Pages project `rebel-mintor-ui`). Along the way it asks for anything it does not know yet:

- **Cloudflare login.** It runs `wrangler login` if you are not logged in.
- **Cloudflare account,** only when your login has more than one.
- **Hostname,** for example `faucet.example.com`, on the first run. Account and hostname are stored in `worker/.deploy.env` (gitignored), so the public repository never names them. The API goes to `<host>/v1/*`, and the UI is served on the same host. Change both with `npm run deploy -- --reconfigure`, or set `FAUCET_HOST` or `CLOUDFLARE_ACCOUNT_ID` for one run.
- **Faucet mnemonic,** on the first deploy (the Worker does not exist yet). Input is hidden and checked against the BIP39 wordlist and checksum. The script then shows the wallet address (`m/44'/330'/0'/0/0`) for you to confirm before uploading it with the Worker version. It is never printed, and the upload file lives in memory (`/dev/shm`) and is removed on every exit. Replace it with `npm run deploy -- --rotate-mnemonic`. If the script cannot tell whether the secret is set, it stops instead of asking.

At the end, the script checks that `https://<host>/` serves the UI and `https://<host>/v1/...` answers with JSON from the Worker.

**First deploy only:** in the Cloudflare dashboard, open Workers & Pages, then `rebel-mintor-ui`, then Custom domains, and add the same hostname. Then run `npm run deploy:verify`.

Other commands: `npm run deploy:backend` (API only), `npm run deploy:ui` (UI only), `npm run deploy:verify` (check only).

Notes:
- The coordinator derives the wallet once per Durable Object start. That takes about 90 ms of CPU, and each signature about 5 ms. The Workers Free plan allows 10 ms CPU per request, so plan on **Workers Paid**, or check the first mint on Free.
- `MNEMONIC` must never be committed or logged. `worker/.dev.vars` is gitignored.
- `workers_dev` is disabled, so the API is only reachable through your domain route.

### CI and security

Every push and pull request runs lint (type-aware [Oxlint](https://oxc.rs/docs/guide/usage/linter), configured per workspace in `ui/.oxlintrc.json` and `worker/.oxlintrc.json`), typecheck, build and unit tests for both workspaces, plus a secret and seed-phrase scan; pull requests also get a dependency review. A nightly workflow scans dependencies and the full Git history. `npm install` activates a pre-push hook that blocks secrets and seed phrases locally. Details, the secret-response procedure and the one-time repository settings: [`docs/security/ci-security.md`](docs/security/ci-security.md).

For lint results in your editor, install the Oxc extension (VS Code: `oxc.oxc-vscode`); it reads the same `.oxlintrc.json` files.

### Migrating from the Docker setup

This repo used to ship as two Docker images (Express backend + nginx UI from `rebel-mintor-ui`). Both are replaced by the Cloudflare setup above. The UI's history now lives under `ui/`, and the `rebel-mintor-ui` repository can be archived.
