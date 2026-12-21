---
date: 2026-12-21
topic: cloudflare-monorepo-deploy
---

# Faucet on Cloudflare: Merged Repo, Pages UI, Worker Backend

## Summary

`rebel-mintor` becomes the one repo for the `rebel-2` faucet and holds both the UI and the backend. The UI deploys to Cloudflare Pages and the backend to a Cloudflare Worker, both on one domain, using `npm run deploy:ui` and `npm run deploy:backend`. The mnemonic lives in a Cloudflare secret. The mint API keeps its request contract, asset set and amounts. It now returns the transaction hash, keeps its 24h rate limits durable across instances, sends transactions one at a time, and releases rate-limit slots when a mint fails.

---

## Problem Frame

The faucet is split across two repos, `rebel-mintor` (Express backend) and `rebel-mintor-ui` (Vite/React UI). They are always changed and deployed together. Each repo ships as its own Docker image (Node for the backend, nginx for the UI), and the operator hosts and wires them up by hand. The mnemonic is read from a `.env` file. The UI gets the backend URL at build time.

Moving to Cloudflare means the backend can no longer rely on a single long-running process:
- The 24h rate limits are kept in memory today, which breaks across short-lived Worker isolates.
- Because every mint signs from one wallet, concurrent requests can collide on the account sequence. This already happens occasionally, and many isolates would make it more likely.

---

## Key Decisions

- **The UI moves into `rebel-mintor`.** `rebel-mintor` becomes the monorepo. `rebel-mintor-ui` is archived once the move is done, and its git history comes with the code.
- **Cloudflare is the only deployment target.** Dockerfiles, `docker.sh`, the nginx config and the Express entrypoint are removed. Local development uses wrangler and Vite. The removal waits until a spike shows cosmjs signing working on Workers (R16).
- **One coordinator handles all signing and rate-limit state.** Every mint passes through a single serialized point, which removes sequence collisions and makes the rate limits exact and durable. Under bursts, requests queue.
- **Same origin.** The UI and the API are served from one custom domain. There is no CORS setup, and the UI no longer needs an API URL at build time.
- **The response returns the tx hash right away.** The backend replies as soon as the transaction is broadcast, with its hash. The UI links to it and polls a status endpoint to learn whether it landed.
- **Pages + Worker over a single Worker with static assets.** This keeps the separate UI and backend deploys that were asked for. The cost is a custom domain and a Worker route for `/v1/*`.

---

## Requirements

**Repository**
- R1. `rebel-mintor` contains both the UI and the backend, and the UI's commit history is preserved.
- R2. All Docker and Express artifacts are removed from the merged repo, but only after R16 passes.
- R3. The README documents local development, the Cloudflare secrets and variables that must be set, and both deploy commands.

**Deployment**
- R4. `npm run deploy:ui` builds the UI and deploys it to Cloudflare Pages through wrangler.
- R5. `npm run deploy:backend` deploys the backend to a Cloudflare Worker through wrangler.
- R6. The mnemonic is a Cloudflare secret, never committed and never baked into a build. The RPC URL and log level are Worker configuration.
- R7. The UI and the API are reachable on the same custom domain, and the UI calls the API with relative paths.
- R8. Local development runs the UI and the Worker together without a deploy, with the same relative API paths working.

**Feasibility gate**
- R16. Before any Docker or Express artifact is removed, a spike sends one cw20 mint and one native transfer from the Workers runtime on the intended Cloudflare plan, and records the CPU time used.

**Mint behaviour**
- R9. The API keeps its existing contract (`POST /v1/mint/:name` with a `receiver`), the same asset set and amounts, and the same `terra1` receiver validation. The `gold`/`silver` stub handlers are dropped.
- R10. Each asset has two 24h limits, one per client IP and one per receiver address. Both hold across all Worker instances and survive restarts.
- R11. Faucet transactions are signed and broadcast one at a time, so concurrent requests never collide on the account sequence.
- R12. A successful request returns the transaction hash once the transaction is broadcast.
- R13. Both rate-limit slots for a request are released only once its transaction can no longer land: it was rejected at broadcast, or it is still absent after its timeout height.
- R14. A rejected request (invalid receiver, unknown asset, rate limited) returns the same kind of error as today, and the UI shows it.
- R17. If signing or broadcast fails, or the request times out while queued, the API returns a server error with a generic message, releases both rate-limit slots, and the UI shows the message.
- R18. Validation and the rate-limit check-and-reserve run before a request enters the signing queue. The queue depth is capped, and requests beyond the cap are rejected with a "busy, retry later" error that reserves no slot.

**UI**
- R15. After a successful mint, the UI shows the tx hash as a link to a `rebel-2` block explorer.
- R19. The API exposes the status of a faucet transaction (pending, included, failed), and the UI polls it to show whether the transaction landed.

---

## Acceptance Examples

- AE1. **Covers R10.** Given an address received `usdt` from a request less than 24h ago, which another Worker instance may have handled, when it requests `usdt` again, the request is rejected as rate limited. A request for `btc` from the same address succeeds.
- AE2. **Covers R11, R12.** Given two users submit mints at the same moment, both receive a tx hash and neither gets a sequence-mismatch error.
- AE3. **Covers R13.** Given a transaction was broadcast and its hash returned, but it never lands in a block, the same address and IP can request that asset again without waiting 24h.

---

## Scope Boundaries

- New assets, changed amounts, or changes to the 24h window.
- Captcha or other anti-bot measures beyond the existing rate limits.
- A mainnet setup or support for several networks.

---

## Dependencies / Assumptions

- A custom domain is managed on Cloudflare. Same-origin serving does not work with plain `*.pages.dev` and `*.workers.dev` URLs.
- The cosmjs signing stack runs on the Workers runtime, possibly with Node compatibility enabled. This has not been checked yet.
- Client IP comes from Cloudflare's connecting-IP header.

---

## Outstanding Questions

**Deferred to Planning**
- Which `rebel-2` block explorer to link to, and its URL format for transactions.
- How to bring the UI's history in (subtree merge or merging an unrelated history) and the folder layout.

---

## Sources

- `src/index.ts`: current route, in-memory rate limits, background inclusion check.
- `src/env.ts`: environment variables (`MNEMONIC`, `RPC_URL`, `LOG_LEVEL`, `PORT`), Terra HD path, gas price.
- `src/handler_cw_mint.ts`, `src/handler_cw_send.ts`, `src/handler_native_send.ts`: asset tables and transaction logic.
- `rebel-mintor-ui` `src/MintForm.tsx`: the UI's API call, which uses build-time `VITE_API_URL`.
