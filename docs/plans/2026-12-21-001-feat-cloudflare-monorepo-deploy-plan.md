---
title: "feat: Faucet monorepo on Cloudflare Pages + Worker"
type: feat
date: 2026-12-21
origin: docs/brainstorms/2026-12-21-cloudflare-monorepo-deploy-requirements.md
---

# feat: Faucet monorepo on Cloudflare Pages + Worker

**Target repo:** `rebel-mintor` (the UI is imported from `rebel-mintor-ui`).

## Summary

Move the UI into `rebel-mintor`. The UI deploys to Cloudflare Pages and the API to a Worker, both on one custom domain, through `npm run deploy:ui` and `npm run deploy:backend`. The Worker hands every mint to a single coordinator Durable Object. The coordinator reserves the rate-limit slots, signs with a locally tracked account sequence, broadcasts in sync mode, and replies at once with the tx hash. The UI then polls a status endpoint until the coordinator reports the transaction as included or failed. A spike on the Workers runtime has to pass before Docker and Express are removed.

---

## Problem Frame

See origin: `docs/brainstorms/2026-12-21-cloudflare-monorepo-deploy-requirements.md`. Today two repos ship as two Docker images. The 24h rate limits are kept in memory, and concurrent mints from the one faucet wallet can collide on the account sequence. Neither the rate limits nor sequence safety survive a move to stateless, multi-isolate Workers without a coordinator.

---

## Requirements

Carried from the origin. Planning decisions marked *(updated)* refine the origin and are written back into it.

- R1–R3. One repo with the UI's history preserved. Docker and Express are removed only after the spike passes. The README documents dev, secrets and deploys.
- R4–R8. `deploy:ui` deploys to Pages and `deploy:backend` to a Worker. The mnemonic is a Cloudflare secret. UI and API share one custom domain, and the UI calls the API with relative paths. Local dev runs both.
- R9 *(updated)*. The API contract, assets, amounts and `terra1` validation stay the same, except that the `gold` and `silver` stubs are dropped.
- R10, R11. Durable per-asset 24h limits per IP and per address. Signing is serialized.
- R12 *(updated)*. The API replies right after broadcast with the tx hash.
- R13 *(updated)*. Rate-limit slots are released only when the transaction can no longer land: it was rejected at broadcast, or it is still absent after its timeout height.
- R14, R17, R18. The error contract for rejections, broadcast failures, queue timeouts and a full queue.
- R15. The UI links the hash to a `rebel-2` explorer.
- R16. The cosmjs-on-Workers spike gates the Docker and Express removal.
- R19 *(new)*. The API exposes the transaction status (`pending`, `included`, `failed`) for a hash the faucet issued. The UI polls it to show whether the transaction landed.

**Origin acceptance examples:** AE1 (limits hold across instances, per asset), AE2 (simultaneous mints both get hashes), and AE3 (a transaction that never lands frees the slots). AE3's timing now follows the updated R13.

---

## Key Technical Decisions

- **Pages + Worker, joined by a Worker route.** Pages serves the UI on the custom domain. A Worker route on that hostname for the `/v1/*` path sends API calls to the Worker. Pages can't define Durable Objects, so the coordinator lives in the Worker script. The user chose this split over a single Worker with static assets.
- **One coordinator Durable Object** (`idFromName("coordinator")`). It holds the derived wallet, the signing client, the local sequence, the rate-limit table and the pending-transaction table. The front Worker only validates input, reads `CF-Connecting-IP`, and forwards. Signing never runs in the front Worker, whose CPU budget on the Free plan is too small.
- **Explicit promise-chain mutex inside the coordinator.** Durable Object input gates do not cover outbound RPC `fetch`, so requests would interleave across awaits without it.
- **Reserve, then queue.** Validation and the rate-limit check-and-reserve run synchronously in SQLite before a request joins the signing chain. The reservation is rolled back if the request is rejected as busy, times out in the queue, or fails at broadcast.
- **Sync broadcast with local sequence and a timeout height.** Sign with explicit `accountNumber`/`sequence`, a fixed fee per message type (no `"auto"` simulate), and `timeoutHeight` set to the current height plus about 20 blocks. Then `broadcastTxSync`. The timeout height bounds how long a transaction can still land, which makes it safe to release slots after that point. If CheckTx reports a sequence mismatch, resync from the chain and retry once.
- **Alarm-driven inclusion tracking.** While pending transactions exist, a Durable Object alarm runs every few seconds. Each pending transaction is marked `included` once `getTx` finds it. It is marked `failed` once the chain height passes its timeout height without the transaction, which also releases its slots and resyncs the sequence. Expired rate-limit rows are swept on the same alarm.
- **Status endpoint backed by coordinator records**, not by the browser calling the chain directly. No public RPC CORS is needed, and the status the UI sees matches the slot state.
- **Upgrade cosmjs to 0.38.x.** That release dropped libsodium, axios and elliptic. Keep `nodejs_compat` on either way. If 0.38 breaks something in the spike, fall back to 0.33.
- **Monorepo layout:** `ui/` (the Vite app) and `worker/` (the API and coordinator). npm workspaces with root scripts. The UI history is brought in by moving its files under `ui/` in a throwaway clone and merging with `--allow-unrelated-histories`, so `git log --follow` works.
- **Local dev:** `wrangler dev` runs the Worker and Durable Object, with secrets in a gitignored `.dev.vars`. A Vite dev-server proxy sends `/v1` to it, so the same relative paths work everywhere.
- **Explorer URL as Worker-independent UI config** (a build-time Vite variable holding a transaction-URL template). The exact `rebel-2` explorer is chosen during implementation.

---

## High-Level Technical Design

Topology:

```mermaid
flowchart TB
  B[Browser] -->|"/ (static)"| P[Cloudflare Pages: ui build]
  B -->|"/v1/*" Worker route| W[Front Worker]
  W -->|"stub.fetch (body + client IP)"| D[(Coordinator DO: SQLite limits + txs)]
  D -->|sign + broadcastTxSync, getTx, status| R[rebel-2 RPC]
  D -.->|alarm loop| D
```

Mint flow:

```mermaid
sequenceDiagram
  participant UI
  participant W as Worker
  participant D as Coordinator
  participant C as Chain RPC
  UI->>W: POST /v1/mint/:asset {receiver}
  W->>W: validate asset + receiver, read client IP
  W->>D: mint(asset, receiver, ip)
  D->>D: check+reserve IP & address slots (SQLite, atomic)
  alt limited / queue full
    D-->>UI: 429 / 503 (no slot kept)
  end
  D->>D: await mutex turn (queue-time cap)
  D->>C: broadcastTxSync(signed with local seq, timeoutHeight)
  alt CheckTx ok
    D->>D: seq++, insert tx pending, ensure alarm
    D-->>UI: 200 {txHash}
  else rejected
    D->>D: release slots (resync seq on mismatch)
    D-->>UI: 502 generic error
  end
  loop every ~3s until terminal
    UI->>W: GET /v1/tx/:hash
    W->>D: status(hash)
    D-->>UI: pending | included | failed
  end
```

Transaction lifecycle in the coordinator:

```mermaid
stateDiagram-v2
  [*] --> pending: broadcast accepted
  pending --> included: alarm finds tx via getTx
  pending --> failed: height > timeoutHeight and tx absent
  failed --> [*]: slots released, sequence resynced
  included --> [*]: record kept ~24h, then swept
```

---

## Output Structure

```text
package.json            # workspaces + deploy:ui / deploy:backend / dev scripts
ui/                     # imported rebel-mintor-ui (Vite app)
worker/
  wrangler.jsonc
  src/index.ts          # front Worker router
  src/coordinator.ts    # Durable Object
  src/assets.ts         # asset table (cw20 mint, cw20 transfer, native)
  src/chain.ts          # signing client + sequence handling
  test/
```

---

## Implementation Units

### U1. Merge the UI into `rebel-mintor` and set up workspaces

**Goal:** One repo containing `ui/` (with its history) and the backend moved to `worker/`, with root workspace scripts.
**Requirements:** R1
**Dependencies:** none
**Files:** `package.json`, `ui/**` (imported), `worker/package.json`, `worker/tsconfig.json`, `worker/src/**` (moved from `src/`), `.gitignore`
**Approach:** Import with move-then-merge-unrelated-histories. Before merging, scan the UI history for committed secrets (`.env` files). Keep the Express server runnable from `worker/` until U7. Root scripts delegate to the workspaces.
**Test expectation:** none. This unit only restructures the repo.
**Verification:** `git log --follow ui/src/MintForm.tsx` shows the original UI commits. The UI builds and the Express server still starts from the new paths.

### U2. Feasibility spike: cosmjs signing in a Durable Object

**Goal:** Show that a cw20 mint and a native `uluna` send can be signed and sync-broadcast from a Durable Object on `rebel-2`, and record the CPU time used.
**Requirements:** R16. Gates U7.
**Dependencies:** U1
**Files:** `worker/wrangler.jsonc`, `worker/src/chain.ts`, `worker/src/coordinator.ts` (minimal), `worker/package.json`
**Approach:** Upgrade cosmjs to 0.38.x with `nodejs_compat`. Derive the wallet once per Durable Object instance. Check that explicit signer data, the fixed fee and `timeoutHeight` are all accepted. Run under `wrangler dev`, then deploy to a throwaway Worker on the intended plan. Write the CPU-time numbers and the chosen cosmjs version into the plan's Open Questions section or the README.
**Test expectation:** none. The spike's deliverable is a recorded manual result; U3 adds the automated coverage.
**Verification:** Two testnet tx hashes (one cw20 mint, one native send) produced from a deployed Durable Object, with CPU time recorded. If this fails, stop and revisit before U7.

### U3. Coordinator Durable Object

**Goal:** Serialized signing, durable rate limits, transaction records and inclusion tracking.
**Requirements:** R10, R11, R12, R13, R17, R18, R19. AE1, AE2, AE3.
**Dependencies:** U2
**Files:** `worker/src/coordinator.ts`, `worker/src/chain.ts`, `worker/src/assets.ts`, `worker/test/coordinator.test.ts`
**Approach:**
- SQLite tables for slots (key = asset plus IP or address, timestamp, tx hash) and transactions (hash, slot keys, timeout height, status, created time).
- Check-and-reserve both slots in one synchronous step, then join the mutex chain. A queue-depth cap and a queue-wait cap both reject with busy and roll back.
- Inside the turn: lazily init the account number and sequence, sign, `broadcastTxSync`, then either record the transaction as pending and arm the alarm, or roll back and resync the sequence on a mismatch.
- The alarm resolves pending transactions per the lifecycle diagram and sweeps rows older than 24h.
- Hide the chain behind a small interface so tests can inject a fake.
**Patterns to follow:** asset tables and message shapes in `src/handler_cw_mint.ts`, `src/handler_cw_send.ts`, `src/handler_native_send.ts`. Terra HD path and gas price in `src/env.ts`.
**Execution note:** Write the rate-limit and lifecycle tests against a fake chain first.
**Test scenarios:**
- Covers AE1. A second `usdt` request from the same address within 24h is rejected as limited. A `btc` request from that address succeeds. The same holds when the second request comes from a different IP.
- Covers AE1. A same-IP, different-address request for the same asset is rejected.
- Covers AE2. Two concurrent mints get distinct sequences N and N+1, and both return hashes.
- A broadcast that CheckTx rejects releases both slots, returns a failure, and a retry right after is accepted.
- A sequence mismatch triggers a resync and one retry. A second mismatch fails the request and releases its slots.
- When the queue is at its cap, the next request returns busy and holds no slot.
- When the queue wait exceeds its cap, the request returns busy and its slots are released.
- Covers AE3. A pending transaction that is absent after the chain passes its timeout height becomes `failed`, its slots are released, and the sequence is resynced.
- A pending transaction found by `getTx` becomes `included` and its slots stay held.
- Status for an unknown hash reports not found. Status for a known hash reports its current state.
- Rows older than 24h are swept by the alarm, and an expired slot no longer blocks.
- The wallet is derived once across several requests to the same instance.
**Verification:** The tests pass under the Workers test pool. A manual testnet burst of 3 to 5 requests produces sequential hashes, and all reach `included`.

### U4. Front Worker router and API contract

**Goal:** The public `/v1` API, which validates input and forwards to the coordinator.
**Requirements:** R9, R12, R14, R17, R18, R19
**Dependencies:** U3
**Files:** `worker/src/index.ts`, `worker/src/assets.ts`, `worker/test/router.test.ts`
**Approach:**
- `POST /v1/mint/:asset` keeps today's validation and error shape (`{ error }`). The asset set no longer includes `gold`/`silver`.
- The client IP comes from `CF-Connecting-IP`.
- `GET /v1/tx/:hash` returns the coordinator status.
- Status mapping: 400 invalid receiver, 404 unknown asset, 429 limited, 503 busy, 502 broadcast failure with a generic message, 200 `{ success, txHash }`.
- Anything outside `/v1` that isn't POST mint or GET tx returns 404/405.
**Patterns to follow:** validation and messages in `src/index.ts`.
**Test scenarios:**
- A valid mint returns 200 with `txHash` and forwards the IP header to the coordinator.
- A receiver without the `terra1` prefix returns 400. A missing body or receiver returns 400.
- An unknown asset returns 404, and `gold` returns 404.
- A coordinator result of limited, busy or failed maps to 429, 503 or 502, and the 502 body leaks no RPC error text.
- `GET /v1/tx/:hash` passes the status through, and an unknown hash returns 404.
- A GET on the mint route returns 405.
**Verification:** Router tests pass. `curl` against `wrangler dev` matches the contract.

### U5. UI: relative API, hash link, inclusion polling

**Goal:** The UI uses same-origin paths, shows the hash with an explorer link, and polls until the transaction is included or has failed.
**Requirements:** R7, R14, R15, R17, R19
**Dependencies:** U4
**Files:** `ui/src/MintForm.tsx`, `ui/src/txStatus.ts`, `ui/src/txStatus.test.ts`, `ui/vite.config.ts`, `ui/.env.example`
**Approach:** Drop `VITE_API_URL` in favour of relative `/v1/...`. After a 200, show "Submitted" with the hash link. Poll status every ~3s up to a ceiling of about 3 minutes, then show "Confirmed", "Failed – you can request again", or "Still pending". The result no longer auto-clears after 6s while a transaction is pending. Server error messages are shown as today. The polling logic lives in a small helper so it can be tested.
**Test scenarios:**
- The helper stops polling on `included` and reports success.
- It stops on `failed` and reports failure.
- It gives up at the ceiling and reports still pending.
- A network error during polling is retried until the ceiling.
- The explorer link is built from the configured template and the hash.
**Verification:** Against `wrangler dev` plus Vite, a mint shows the hash immediately and flips to "Confirmed" after inclusion.

### U6. Wrangler config, deploy scripts, local dev, routing

**Goal:** Working `deploy:ui`, `deploy:backend` and `dev`, with secrets and same-origin routing.
**Requirements:** R4, R5, R6, R7, R8
**Dependencies:** U4, U5
**Files:** `package.json`, `worker/wrangler.jsonc`, `ui/vite.config.ts`, `.gitignore`, `worker/.dev.vars.example`
**Approach:**
- `worker/wrangler.jsonc`: the Durable Object binding with a SQLite migration, `nodejs_compat`, `RPC_URL`/`LOG_LEVEL` vars, and a route `<domain>/v1/*` on the zone.
- `MNEMONIC` comes only from `wrangler secret put`, or from `.dev.vars` locally (gitignored).
- Root scripts: `deploy:backend` runs `wrangler deploy` in `worker/`. `deploy:ui` builds `ui/` and runs `wrangler pages deploy`. `dev` runs both.
- The Pages project gets the same custom domain.
**Test expectation:** none. This is configuration, covered by U6 verification and the U3/U4 tests.
**Verification:** From a clean checkout with secrets set, both deploy commands succeed. On the custom domain, `/` serves the UI and `/v1/tx/x` reaches the Worker (404 JSON). `git grep` finds no mnemonic.

### U7. Remove Docker/Express and document

**Goal:** Cloudflare is the only deployment path, and the README matches it.
**Requirements:** R2, R3
**Dependencies:** U2 passed, U6
**Files:** delete `Dockerfile`, `docker.sh`, `ui/Dockerfile`, `ui/docker.sh`, `ui/dockerfiles/default.conf`, and the old Express entry and handlers. Drop `express`, `cors`, `winston`, `dotenv`, `ts-node`. Update `README.md`.
**Approach:** Replace winston with `console` plus a log-level check. The README covers local dev, `.dev.vars`, the secrets and vars to set, the domain and route setup, both deploy commands, and the API (mint plus status). Archive `rebel-mintor-ui` with a pointer to this repo (a manual step, noted in the README).
**Test expectation:** none. This unit removes code and updates docs; the U3/U4 tests must still pass.
**Verification:** No Docker or Express references remain, a fresh `npm install` and `npm run dev` work, and the tests pass.

---

## Scope Boundaries

- Carried from the origin: no new assets or amounts, no captcha or anti-bot measures, no mainnet support.
- IPv6 /64 keying of the per-IP limit is not included (see Risks).

### Deferred to Follow-Up Work
- Archiving the `rebel-mintor-ui` GitHub repo (a manual owner action after U7).
- Observability beyond console logs (Workers Logs or Logpush).

---

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| cosmjs fails on workerd, or CPU limits are exceeded | U2 gates every deletion. Fall back to cosmjs 0.33 with `nodejs_compat`. Signing stays in the Durable Object, not the front Worker. |
| A dropped transaction leaves a sequence gap that stalls later ones | The timeout height bounds the gap. The alarm marks the transaction `failed`, resyncs the sequence, and later CheckTx mismatches trigger a resync. |
| The Worker route doesn't take precedence over Pages on the shared hostname | Verify in U6 on the real domain. Fallback: a Pages Function proxy with a service binding to the Worker. |
| The per-IP limit is bypassable via IPv6 rotation | Accepted for a testnet faucet. Revisit with /64 keying if abuse shows up. |
| A hung RPC call blocks the mutex | Set a per-call timeout on the RPC client. The queue-wait cap bounds how long callers wait. |
| Client IPs are stored as rate-limit keys | Swept after 24h. Never logged together with the mnemonic or full error objects. |
| Hot wallet exposure | The mnemonic lives only as a Cloudflare secret or in `.dev.vars`. Keep the faucet balance modest (operational). |

Depends on a Cloudflare-managed custom domain, Durable Objects (SQLite-backed, available on Free), and a reachable HTTP(S) `rebel-2` RPC.

---

## Open Questions

### Deferred to Implementation
- Which `rebel-2` explorer to use and its transaction-URL template (U5).
- The exact queue-depth cap, the queue-wait cap and the timeout-height margin. Start at 20 requests, 25s and 20 blocks, then tune against observed block time.
- Fixed gas limits per message type (U2 measures them).
- Whether cosmjs 0.38 holds up in the spike, or 0.33 is kept (U2).

---

## Sources & Research

- `src/index.ts`, `src/env.ts`, `src/handler_*.ts`: current contract, rate limits, signer setup.
- `rebel-mintor-ui` `src/MintForm.tsx`: UI call and result handling.
- Cloudflare docs: Durable Objects state, input/output gates, alarms and limits; Workers limits; Pages Functions bindings; secrets; `CF-Connecting-IP`.
- cosmjs CHANGELOG and 0.33.1 stargate source: `signAndBroadcast` polls for inclusion (60s timeout, 3s interval). `broadcastTxSync` and explicit `SignerData` support local sequence tracking.
