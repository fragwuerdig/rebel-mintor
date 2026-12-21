---
title: "feat: CI and security scanning"
type: feat
date: 2026-12-21
origin: docs/brainstorms/2026-12-21-ci-security-scanning-requirements.md
---

# feat: CI and security scanning

## Summary

Add rebel-mintor's first CI by porting brute-move-ui's setup to this npm-workspaces monorepo. Every push and PR runs lint, typecheck, build and unit tests for `ui` and `worker`, a TruffleHog scan, and (on PRs) dependency review. A nightly workflow runs Trivy, a full-history secret scan and a Node end-of-life check. Dependabot, a pre-push hook, CODEOWNERS and a security doc complete it. Repository settings are manual admin steps.

---

## Problem Frame

The repository has no `.github/`, no workflows and no hooks, while the Worker holds the faucet mnemonic as a Cloudflare secret. The baseline on `main` is clean: `npm audit` reports no advisories, `ui` lint passes, typecheck and build pass, and the existing Vitest suites pass. `worker` has no lint setup. See origin: `docs/brainstorms/2026-12-21-ci-security-scanning-requirements.md`.

---

## Requirements

All R-IDs refer to the origin document.

- **Push and PR checks:** R1 (lint, typecheck, build, tests for both workspaces), R2 (worker lint), R3 (dependency review), R4 (TruffleHog on pushed commits, redacted).
- **Workflow trust:** R5 (read-only token), R6 (SHA-pinned actions), R7 (no `pull_request_target`, no Cloudflare credentials), R8 (approval for outside contributors).
- **Nightly:** R9 (Trivy over all workspaces, devDependencies included), R10 (fail on fixable High/Critical only), R11 (separate full-history secret job), R12 (Node EOL, warn-only), R13 (single exception record with drift check).
- **Secret hook:** R14, R15, R16.
- **Secret response:** R17 (detected secret is compromised; rotate the faucet wallet).
- **Dependabot:** R18, R19, R20, R21.
- **Repository settings:** R22 (branch protection after first run), R23 (push protection, alerts, security updates).
- **Documentation:** R24.

---

## Key Technical Decisions

- **Port brute-move-ui's files almost verbatim.** `scripts/security/*`, `.githooks/pre-push`, both workflows, `dependabot.yml`, `dependency-review-config.yml`, `CODEOWNERS` and `docs/security/ci-security.md` already meet the redaction and trust rules. Adaptations are limited to workspace paths, the exclude list and doc wording.
- **Pin Node 24 in `.nvmrc`.** Node 24 is the maintenance LTS (EOL 2028-04) and matches the local toolchain. CI reads it with `node-version-file`; `node-eol.mjs` reads the same file. This resolves the origin's Node-pin question.
- **Root scripts orchestrate the workspaces.** The root `package.json` gains `lint` (both workspaces) and `test:security`; the existing root `typecheck` and `test` already cover both. CI calls only root scripts, so a new workspace is picked up without workflow edits.
- **Worker gets a standalone flat ESLint config.** It extends `@eslint/js` and `typescript-eslint` recommended, without the React plugins and without browser globals; Workers types come from the existing `tsconfig.json`. A shared root config would drag React rules into the Worker. This resolves the origin's lint-config question.
- **One `build` job runs lint, typecheck, build, unit tests and the security-script tests.** The repo is small and both suites finish in seconds, so one job keeps the required-check list short. No `e2e` job is ported. This resolves the origin's job-split question.
- **Security-script tests stay on `node:test`.** They run via `npm run test:security` and are independent of the workspaces' Vitest setups.
- **Tools installed by `install-tool.sh`** from pinned, checksum-verified releases in `tool-versions.env`, copied from brute-move-ui. The Trivy GitHub Actions are not used.
- **Trivy scans the repo root.** The single root `package-lock.json` covers both workspaces, satisfying R9 without per-workspace scans.
- **Dependabot uses one npm entry at `/`.** npm workspaces share the root lockfile, so one entry updates both workspaces (R18).
- **Repository settings are manual.** No stored token has admin scope on this repo. The security doc lists the exact UI steps, and the maintainer applies them (R8, R22, R23).

---

## High-Level Technical Design

```mermaid
flowchart TB
  subgraph Local
    H[pre-push hook] -->|scan-secrets.sh --range| S[(scripts/security)]
  end
  subgraph CI[ci.yml: push + pull_request]
    B[build: npm ci, lint, typecheck, build, test, test:security]
    SE[secrets: scan-secrets.sh over pushed range]
    DR[dependency-review: PR only]
  end
  subgraph Nightly[security-nightly.yml: cron + dispatch]
    T[deps: Trivy fs, fixable High/Critical]
    SH[secrets-history: scan-secrets.sh --all]
    NE[node-eol: warn-only]
  end
  S --> SE
  S --> SH
  S --> T
  X[unfixable-advisories.txt] -->|sync test in build| DRC[dependency-review-config allow-ghsas]
  X --> TI[trivyignore]
```

---

## Implementation Units

### U1. Node pin and root scripts

**Goal:** One Node version and root scripts that CI and the hook can call.

**Requirements:** R1, R12

**Dependencies:** none

**Files:** `.nvmrc`, `package.json`, `worker/package.json`

**Approach:** Add `.nvmrc` with `24`. Add root scripts `lint` (runs `lint` in each workspace) and `test:security` (`node:test` over `scripts/security/*.test.mjs`), and a `prepare` script that sets `core.hooksPath` to `.githooks` inside a Git work tree only. Add a `worker` `build` script (`wrangler deploy --dry-run --outdir dist`, which needs no Cloudflare credentials) and make root `build` run both workspaces. Keep the existing `test` and `typecheck`.

**Patterns to follow:** brute-move-ui `package.json` scripts `test:security` and `prepare`.

**Test expectation:** none -- script wiring only. U3 adds the tests `test:security` runs.

**Verification:** `npm ci` from a clean clone sets `core.hooksPath`; root `lint`, `typecheck`, `build` and `test` run both workspaces.

---

### U2. Worker lint

**Goal:** `worker` is linted with rules fitting a Workers runtime, and its lint passes.

**Requirements:** R1, R2

**Dependencies:** U1

**Files:** `worker/eslint.config.mjs`, `worker/package.json`, files under `worker/src/` and `worker/test/` that need lint fixes, `package-lock.json`

**Approach:** Add ESLint, `@eslint/js` and `typescript-eslint` as `worker` devDependencies at the versions `ui` uses. The config is `.mjs` because `worker/package.json` is not `type: module`. Flat config: recommended JS and TS rules for `src` and `test`, ignoring `.wrangler`. Add a `lint` script. Fix the reported errors without changing behavior; scoped `eslint-disable` lines need a reason comment.

**Patterns to follow:** `ui/eslint.config.js` without the React plugins and browser globals.

**Test scenarios:**
- Worker lint exits cleanly on the fixed tree.
- An unused variable added to `worker/src/` fails root `npm run lint`. Covers AE4.
- The existing worker test suite passes unchanged after the lint fixes.

**Verification:** Root `npm run lint`, `npm run typecheck` and `npm test` all pass.

---

### U3. Security toolkit

**Goal:** The secret scanner, sanitizer, tool installer, Node EOL check and exception record exist and are tested.

**Requirements:** R4, R12, R13, R14, R17

**Dependencies:** U1

**Files:** `scripts/security/scan-secrets.sh`, `scripts/security/sanitize-secrets.mjs`, `scripts/security/sanitize-secrets.test.mjs`, `scripts/security/install-tool.sh`, `scripts/security/tool-versions.env`, `scripts/security/node-eol.mjs`, `scripts/security/node-eol.test.mjs`, `scripts/security/exceptions-sync.mjs`, `scripts/security/exceptions-sync.test.mjs`, `scripts/security/unfixable-advisories.txt`, `scripts/security/trivyignore`, `scripts/security/trivy.yaml`, `scripts/security/secret-allowlist.txt`, `scripts/security/trufflehog-exclude.txt`, `scripts/security/scan-mnemonics.mjs`, `scripts/security/scan-mnemonics.test.mjs`

**Approach:** Copy from brute-move-ui. Empty the exception record, trivyignore and allowlist down to their headers, since this repo has no reviewed exceptions. Set the TruffleHog exclude list to `(^|/)package-lock\.json$`, which also covers `ui/package-lock.json` in imported history. TruffleHog has no seed-phrase detector, so add a mnemonic scanner that `scan-secrets.sh` runs over the same range or full history: it flags runs of 12 or 24 BIP39 wordlist words, prints only file, line and commit, and honours the allowlist (detector name `Mnemonic`). Run a local full-history scan once. The throwaway Hardhat mnemonic in `worker/vitest.config.mts` and the `.dev.vars.example` placeholder go in the allowlist with a reason when either scanner flags them. A real finding triggers R17 before the CI PR proceeds.

**Patterns to follow:** brute-move-ui `scripts/security/` and its tests.

**Test scenarios:**
- Sanitizer output for a TruffleHog finding contains detector, file, line and commit, never the raw secret.
- An allowlisted `detector|file|commit` entry is suppressed; a non-matching commit is not.
- `node-eol` reports nothing for a major more than 180 days from EOL, a warning within 180 days, an error past EOL, and status "unavailable" when the API is unreachable.
- Exceptions sync passes with all three exception copies empty, and fails when an ID exists in only one copy.
- Covers AE3. `scan-secrets.sh` exits 1 on a range containing a planted test secret and prints no secret value.
- Covers AE3. A planted 12-word BIP39 phrase makes `scan-secrets.sh` exit 1 without printing any of its words; 11 words, or 12 words with one outside the wordlist, pass.
- The allowlisted Hardhat test phrase is suppressed.

**Verification:** `npm run test:security` passes. A local full-history scan reports no unreviewed finding.

---

### U4. CI workflow

**Goal:** Every push and PR runs the build gate, the secret scan and dependency review.

**Requirements:** R1, R3, R4, R5, R6, R7

**Dependencies:** U1, U2, U3

**Files:** `.github/workflows/ci.yml`, `.github/dependency-review-config.yml`

**Approach:** Copy brute-move-ui's `ci.yml` and drop the `e2e` job. The `build` job runs `npm ci`, root `lint`, `typecheck`, `build`, `test` and `test:security` on Node from `.nvmrc`. Keep the `secrets` and `dependency-review` jobs, the concurrency rule and the top-level `permissions: contents: read`. No step receives Cloudflare credentials. Dependency review uses `fail-on-severity: high`, runtime and development scopes, and `allow-ghsas: []`. Re-verify action SHAs against current releases.

**Patterns to follow:** brute-move-ui `.github/workflows/ci.yml` and `.github/dependency-review-config.yml`.

**Test scenarios:**
- Covers AE4. A failing worker test or a worker lint error turns `build` red on the PR.
- Covers AE1. A PR bumping a dependency to a version with a High advisory fails `dependency-review`.
- Covers AE2. An unrelated PR passes while `main` carries a newly published advisory.
- A push to `main` whose `before` commit is unreachable, for example after a force push, falls back to a full-history scan in `secrets`.

**Verification:** The CI PR's own run is green on all three jobs. The workflow has no `pull_request_target`, no secrets references and only SHA-pinned actions.

---

### U5. Nightly security workflow

**Goal:** Nightly Trivy, full-history secret scan and Node EOL check on `main`.

**Requirements:** R5, R6, R9, R10, R11, R12, R13

**Dependencies:** U3

**Files:** `.github/workflows/security-nightly.yml`

**Approach:** Copy brute-move-ui's workflow unchanged apart from the header comment. Jobs: `deps` (Trivy filesystem scan at the repo root with `--include-dev-deps`: a non-blocking listing step, then a failing step with `--ignore-unfixed` on High/Critical), `secrets-history` and `node-eol`. Pass the config and ignore file explicitly. Keep `workflow_dispatch` for manual runs.

**Patterns to follow:** brute-move-ui `.github/workflows/security-nightly.yml`.

**Test scenarios:**
- A manual dispatch after merge is green on all three jobs against the clean baseline.
- Covers AE2. A fixable High advisory fails `deps`; an unfixable one appears only in the listing step.

**Verification:** A `workflow_dispatch` run on `main` completes and each job reports its own status.

---

### U6. Pre-push hook

**Goal:** Secrets are blocked locally before push.

**Requirements:** R14, R15, R16

**Dependencies:** U1, U3

**Files:** `.githooks/pre-push`

**Approach:** Copy brute-move-ui's hook verbatim and make it executable in Git.

**Patterns to follow:** brute-move-ui `.githooks/pre-push`.

**Test scenarios:**
- Covers AE3. With TruffleHog missing from `PATH`, the hook warns with install instructions and exits 0.
- A push of commits containing a planted test secret is blocked; a clean push passes.
- A branch deletion push is not scanned.

**Verification:** A clean push succeeds with the hook active.

---

### U7. Dependabot, CODEOWNERS and security doc

**Goal:** Dependency update PRs, gate-path ownership and the operating doc.

**Requirements:** R17, R18, R19, R20, R21, R24, plus documentation of R8, R22, R23

**Dependencies:** U4, U5, U6

**Files:** `.github/dependabot.yml`, `.github/CODEOWNERS`, `docs/security/ci-security.md`, `README.md`

**Approach:** Copy `dependabot.yml` (npm at `/`, github-actions, weekly Monday, minor/patch and major groups, assignee `fragwuerdig`, no auto-merge). Copy CODEOWNERS for `.github/`, `.githooks/` and `scripts/security/`. Adapt `ci-security.md`: what runs when (no e2e row), the secret-response rule naming the faucet wallet rotation, the exception and allowlist process, local hook setup, the review checklist for gate PRs, and a manual admin-settings checklist. Link the doc from `README.md`.

**Patterns to follow:** brute-move-ui `.github/dependabot.yml`, `.github/CODEOWNERS`, `docs/security/ci-security.md`.

**Test expectation:** none -- configuration and docs.

**Verification:** GitHub's Dependabot tab parses the config without errors after merge.

---

### U8. Repository settings (manual, maintainer)

**Goal:** Native protections on, and branch protection once the checks have run.

**Requirements:** R8, R22, R23

**Dependencies:** U4 merged and run once on `main`; U7 merged (provides the admin-settings checklist)

**Files:** none

**Approach:** The maintainer follows the checklist from U7. Enable Dependabot alerts and security updates, secret scanning and push protection, and approval for workflow runs from all outside contributors. After the first green run on `main`, protect `main`: require a PR, require `build`, `secrets` and `dependency-review`, include administrators, block force-push and deletion, and require no approving review.

**Test expectation:** none -- settings only.

**Verification:** A direct push to `main` is rejected, and the Settings pages show each protection enabled.

---

## Scope Boundaries

- CI for rebel-mintor-ui, container image scanning, deploys from CI, auto-merge, CodeQL/SAST, issues for findings and e2e browser tests (see origin).

### Deferred to Follow-Up Work

- Archiving rebel-mintor-ui once the monorepo is live.

---

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| The full-history scan finds a secret from the former Express backend | U3 runs it locally first; a finding triggers wallet rotation (R17) before the CI PR merges |
| `@cloudflare/vitest-plugin` behaves differently on the CI runner | U4's first run surfaces it; the worker suite has no network dependency except the skipped spike test |
| Lint fixes in `worker` change behavior | Fixes are mechanical; the worker suite must still pass in U2 |
| A PR edits its own gate config | CODEOWNERS is advisory; `ci-security.md` carries the review checklist |
| A Trivy release is compromised | Pinned version plus sha256 check; never the Trivy actions |
| Scheduled workflow disabled after 60 quiet days | Dependabot alerts remain the signal; the doc says how to re-enable |

---

## Sources & Research

- Origin: `docs/brainstorms/2026-12-21-ci-security-scanning-requirements.md`
- Reference implementation: brute-move-ui's `.github/`, `.githooks/pre-push`, `scripts/security/`, `docs/security/ci-security.md`, and its plan `docs/plans/2026-12-09-001-feat-ci-security-scanning-plan.md`
- Local baseline on `main`: `npm audit` clean, `ui` lint clean, typecheck and build pass, 56 tests pass with one skipped
- Test mnemonic: `worker/vitest.config.mts` binds a well-known throwaway mnemonic
