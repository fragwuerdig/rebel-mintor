---
date: 2026-12-21
topic: ci-security-scanning
---

# CI and Security Scanning

## Summary

rebel-mintor gets its first CI. Every push and pull request (PR) runs lint, typecheck, build and unit tests for both workspaces (`ui`, `worker`) and a TruffleHog secret scan. PRs also get GitHub's dependency review. A nightly job runs Trivy over the npm dependencies, scans the full Git history for secrets and checks the pinned Node version for end-of-life. Dependabot opens weekly grouped update PRs, and a TruffleHog pre-push hook catches secrets locally. `main` is protected, so changes arrive through PRs that pass these checks.

---

## Problem Frame

rebel-mintor is now the single repository for the `rebel-2` faucet: the UI deploys to Cloudflare Pages and the API to a Cloudflare Worker (`docs/brainstorms/2026-12-21-cloudflare-monorepo-deploy-requirements.md`). It has no `.github/` directory, no workflows and no hooks. The Worker holds a mnemonic as a Cloudflare secret, so a leaked credential or a vulnerable dependency has real cost.

The same measures already run in brute-move-ui (`docs/brainstorms/2026-12-09-ci-security-scanning-requirements.md` and `docs/security/ci-security.md` there). This repository differs in four ways:
- It is an npm-workspaces monorepo with two packages, `ui` and `worker`.
- It already has unit tests (Vitest in both workspaces).
- Only `ui` is linted today; `worker` has no ESLint setup.
- Its baseline is already clean: `npm audit` reports no advisories, `ui` lint passes, typecheck and build pass, and all tests pass. No green-first PR is needed.

Like brute-move-ui it is **public**, so issues, check output and workflow logs are world-readable, and it has no Docker image (the Docker/Express deployment was removed).

---

## Key Decisions

**Mirror brute-move-ui.** Same layers, same tools (TruffleHog, Trivy, GitHub dependency review, Dependabot), same failure and redaction rules. Deviations exist only where the monorepo requires them.

**rebel-mintor, not rebel-mintor-ui.** rebel-mintor holds both the page and the backend going forward. rebel-mintor-ui gets no CI.

**No issues for findings; secret values never appear in a public surface.** A failing nightly run triggers GitHub's failure email. Details live in the private Dependabot and secret-scanning alerts.

**Unit tests are a CI gate.** Both workspaces' existing test suites run on every push and PR.

**Worker gets linted.** "Lint" covers both workspaces, so `worker` gains an ESLint setup consistent with `ui`.

**PRs with required checks, binding the admin too.** Dependency review runs only on PRs, so direct pushes to `main` would skip it.

---

## Requirements

**Push and PR checks**

- R1. Every push and PR installs from the lockfile, then runs lint, typecheck, build and unit tests for both `ui` and `worker`.
- R2. `worker` has a lint configuration, and its lint passes before the check becomes required.
- R3. Every PR runs a dependency review that fails on High/Critical advisories the PR introduces or changes. Reviewed advisories without a fix are explicit exceptions. Existing findings on `main` never turn an unrelated PR red.
- R4. Every push and PR runs a TruffleHog scan over the pushed commits and fails on a detected secret. Its output never contains the secret value.

**Workflow trust (public repo)**

- R5. Workflows run with a read-only default token and elevate permissions per job only where needed.
- R6. Third-party actions are pinned to commit SHAs.
- R7. No workflow uses `pull_request_target` with a PR checkout, and no workflow holds Cloudflare credentials.
- R8. Workflow runs from outside contributors require approval.

**Nightly scan**

- R9. Trivy scans the npm dependencies of all workspaces on `main` once per night, devDependencies included.
- R10. The nightly run fails on High/Critical advisories with an available fix. Unfixable findings and reviewed exceptions are listed without failing the run.
- R11. The nightly run scans the full Git history for secrets, as its own job so a secret finding is distinguishable from CVE churn.
- R12. The nightly run checks the pinned Node version for end-of-life and annotates without failing.
- R13. Reviewed exceptions are recorded in one place, and CI fails when the dependency-review and Trivy copies drift apart.

**Secret hook**

- R14. A TruffleHog pre-push hook blocks pushes whose new commits contain a secret, using the same rules as CI.
- R15. The hook installs itself through `npm install`, with no extra manual step.
- R16. When TruffleHog is missing, the hook warns with install instructions and allows the push.

**Secret response**

- R17. Any secret detected by CI, the nightly scan or push protection counts as compromised and is rotated at its issuer immediately. For the mnemonic this means moving the faucet to a new wallet.

**Dependabot**

- R18. Dependabot opens update PRs against `main` for npm (all workspaces) and for GitHub Actions.
- R19. Version updates run weekly: minor and patch grouped into one PR per ecosystem, majors grouped into one PR.
- R20. Security updates open immediately as individual PRs. Every Dependabot PR is assigned to the maintainer.
- R21. Dependabot never auto-merges.

**Repository settings**

- R22. `main` requires a PR with the R1, R3 and R4 checks as required status checks, applying to administrators too. Force-pushes and deletion are blocked. No approving review is required. Protection is configured after the checks have run once.
- R23. Secret scanning with push protection, Dependabot alerts and Dependabot security updates are enabled.

**Documentation**

- R24. A security doc in the repository describes what runs when, how exceptions and false positives are handled, the secret-response rule and local hook setup.

---

## Acceptance Examples

- AE1. **Covers R3.** Given a PR that bumps a dependency in either workspace to a version with a High advisory, when CI runs, then dependency review fails and names the advisory, unless it is a reviewed exception.
- AE2. **Covers R3, R10.** Given a High CVE with a fix is published overnight for a dependency already on `main`, when an unrelated PR runs CI, then it passes. The next nightly run fails and the finding appears in Dependabot alerts. No issue is opened.
- AE3. **Covers R4, R14, R16, R17.** Given a developer without TruffleHog pushes a commit containing the mnemonic, then the hook warns but allows the push. Push protection or the CI secret scan catches it without printing the value, and the faucet wallet is rotated.
- AE4. **Covers R1, R2.** Given a PR that breaks a `worker` test or introduces a `worker` lint error, when CI runs, then the build check fails and the PR cannot merge.

---

## Scope Boundaries

- CI for rebel-mintor-ui. It is expected to be archived once the monorepo is live.
- Container image scanning, since there is no image.
- Deploying to Cloudflare from CI. Deploys stay manual through `npm run deploy:ui` and `npm run deploy:backend`.
- Auto-merging Dependabot PRs.
- Static analysis of first-party code (CodeQL/SAST).
- Opening GitHub issues for any finding.
- End-to-end browser tests.

---

## Dependencies / Assumptions

- brute-move-ui's files port with monorepo adjustments: `.githooks/pre-push`, `scripts/security/` (scan, sanitize, node-eol, pinned tool installer, exception lists), `.github/dependabot.yml`, `.github/dependency-review-config.yml` and both workflows.
- Repository admin access is available for branch protection and security settings.
- GitHub disables scheduled workflows on public repos after 60 days without activity. Dependabot alerts are the primary signal during quiet periods.
- The R11 history scan has not been run yet. The history includes the former Express backend, which handled the mnemonic. If the first scan finds a secret, R17 applies.

---

## Outstanding Questions

### Deferred to Planning

- Where to pin the Node version (`.nvmrc`, `engines`) so CI, local development and the R12 check share one version.
- Whether the Worker's lint config is shared with `ui` or standalone, given its different runtime (Workers types instead of DOM).
- Whether tests and lint run as one job or as a job per workspace.
