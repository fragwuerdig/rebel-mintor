# CI and Security Scanning

This document covers what runs on every push and pull request, what runs every night, how secrets are kept out of the repository, and the one-time repository settings. Requirements: `docs/brainstorms/2026-12-21-ci-security-scanning-requirements.md`. Plan: `docs/plans/2026-12-21-002-feat-ci-security-scanning-plan.md`.

**This repository is public.** Issues, check output and workflow logs are world-readable. Consequences:

- No finding is ever posted as an issue.
- Secret scans print only the detector, file, line and commit, never the secret value. `scripts/security/scan-secrets.sh` keeps raw output in a temp file and prints only what `sanitize-secrets.mjs` passes through.
- Dependency advisories may appear in logs and check output, since anyone can derive them from the public lockfile.
- Full details live in the private **Dependabot alerts** and **Secret scanning alerts** under the repository's Security tab.
- No workflow holds Cloudflare credentials. Deploys stay manual (`npm run deploy:ui`, `npm run deploy:backend`).

## What runs when

| When | Workflow / job | Blocks on |
|---|---|---|
| Every PR and every push to `main` | `ci.yml` / `build` | `npm ci`, then lint (type-aware Oxlint; warnings fail; first checks that `tsc` and Oxlint use the same TypeScript major), typecheck, build and unit tests for both workspaces (`worker`, `ui`), and the security-script tests (`npm run test:security`, including the exception-list sync check). The Worker build is `wrangler deploy --dry-run`, which needs no credentials |
| Every PR and every push to `main` | `ci.yml` / `secrets` | Any secret or seed phrase in the pushed commits (sanitized output) |
| Every PR | `ci.yml` / `dependency-review` | A High or Critical advisory on a dependency the PR adds or changes (runtime and development scopes), unless the advisory is a reviewed exception |
| Nightly on `main` (and manual dispatch) | `security-nightly.yml` / `deps` | Fixable High or Critical advisories in the root lockfile, which covers both workspaces (Trivy, devDependencies included). A first, non-blocking step lists all of them, including unfixable ones and reviewed exceptions |
| Nightly on `main` | `security-nightly.yml` / `secrets-history` | Any secret or seed phrase anywhere in the Git history |
| Nightly on `main` | `security-nightly.yml` / `node-eol` | Never blocks. Annotates when the `.nvmrc` Node major is within 180 days of end-of-life (an error annotation once it is past EOL) |
| `git push` locally | `.githooks/pre-push` | A secret or seed phrase in the commits being pushed. Without TruffleHog installed, only the seed-phrase scan runs |
| Server-side on push | GitHub push protection | Known secret formats, before they reach the repository |

Vulnerabilities already present on `main` never fail an unrelated PR. They surface in the nightly run and in Dependabot alerts.

A failing nightly run is signalled only by GitHub's workflow-failure email. Make sure notifications for failed Actions runs and for security alerts are enabled for your account (GitHub → Settings → Notifications).

**Scheduled workflows stop after 60 days without repository activity.** GitHub disables them silently, so no failure email arrives. Dependabot alerts remain the primary signal during quiet periods. Re-enable "Security nightly" from the Actions tab when it shows as disabled.

## Secrets

Four layers: the local pre-push hook, the CI `secrets` job, the nightly history scan and GitHub push protection. The hook can be bypassed (`--no-verify`), which is why CI scans every pushed commit.

Two scanners run in each layer except push protection:

- **TruffleHog** finds API keys, tokens and other provider-specific credentials.
- **`scripts/security/scan-mnemonics.mjs`** finds BIP39 seed phrases, which neither TruffleHog nor GitHub push protection detects. It flags 12 or more consecutive words from the English BIP39 wordlist (`bip39-english.txt`, sha256 `2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda`, the official list) on one added line, in lower, upper or title case, separated by spaces, quotes or commas. It also reads lines a merge commit adds while resolving conflicts, and files Git treats as binary (UTF-16 text, for example). Published test mnemonics (the Hardhat/Anvil default, the BIP39 `abandon … about` vectors) are ignored by content.

  Not detected: a phrase split across lines (one word per line, multi-line YAML lists), numbered lists (`1. word 2. word`), other separators (hyphens, `+`, `%20`, escaped `\n`), and commit messages. Keep the mnemonic out of the repository in every form; the scan is a safety net, not a licence.

**The faucet mnemonic must never be committed.** It lives only in the Cloudflare secret `MNEMONIC` and, for local development, in the gitignored `worker/.dev.vars`.

### When a secret is detected

**Any secret detected by CI, the nightly scan or push protection counts as compromised.** By the time CI sees it, it is already public. Removing the commit or rewriting history does not undo the exposure.

For the faucet mnemonic:

1. Create a new `rebel-2` wallet and fund it.
2. Move the remaining funds out of the exposed wallet.
3. Deploy with the new mnemonic: `npm run deploy:backend -- --rotate-mnemonic`. The script asks for it, shows its address for confirmation and uploads it with the Worker version. Do not roll the Worker back to a version from before the rotation afterwards: older versions still carry the old mnemonic.
4. Update `worker/.dev.vars` locally.

For any other credential, revoke and reissue it at its issuer.

### False positives

Reviewed false positives go into `scripts/security/secret-allowlist.txt` as `detector|file|commit` with a reason. Seed-phrase findings use the detector name `Mnemonic`. `scripts/security/trufflehog-exclude.txt` lists paths that neither scanner reads (the lockfiles).

## Reviewed exceptions (unfixable advisories)

`scripts/security/unfixable-advisories.txt` is the record and is empty today. Each entry has the GHSA ID, the CVE alias, the package, a reason with a reachability note, and a review-by date. Two copies must change in the same PR:

- `allow-ghsas` in `.github/dependency-review-config.yml` (GHSA ID)
- `scripts/security/trivyignore` (the ID Trivy reports, usually the CVE, with `exp:<review-by date>`)

`scripts/security/exceptions-sync.test.mjs` fails the `build` job when the three disagree. On every Dependabot cycle, check each entry against `npm audit` and remove it once the dependency chain can take the fix. When a trivyignore entry expires, the nightly run fails again. That is intentional: re-review the entry, then extend it or remove it.

## Dependabot

`.github/dependabot.yml` opens weekly update PRs against `main` for npm (one entry covers both workspaces through the root lockfile) and for GitHub Actions. Minor and patch updates are grouped into one PR per ecosystem, majors into a second. Security updates open immediately as individual PRs. Every Dependabot PR is assigned to the maintainer. Nothing auto-merges.

## Local setup

`npm install` sets `core.hooksPath` to `.githooks` through the `prepare` script. The seed-phrase scan needs only `node` and `git`. Install TruffleHog to activate the full scan:

```bash
brew install trufflehog
# or the pinned release used by CI (Linux amd64):
scripts/security/install-tool.sh trufflehog ~/.local/bin
```

Run the script tests with `npm run test:security`. Scan your own history with `scripts/security/scan-secrets.sh --all`.

## Reviewing PRs that touch the gate

CI runs from the PR's own checkout, so a PR can change its own gate. With a single maintainer and no required approvals, `.github/CODEOWNERS` only flags these paths and does not enforce review. Before merging a PR that touches `.github/`, `.githooks/` or `scripts/security/`, check that:

- no workflow gains `pull_request_target`, write permissions, secrets (Cloudflare credentials in particular) or a tag-pinned (non-SHA) action,
- every new allowlist, exclude or exception entry has a reason and a review date,
- every tool pin change in `tool-versions.env` matches the release's official checksums file,
- `bip39-english.txt` still has the sha256 above.

## One-time repository settings (admin)

These are manual steps for the maintainer. Apply the first group **before merging the CI PR**, because none of it depends on a workflow run.

Settings → Code security, and Settings → Actions → General:

- Dependency graph (the `dependency-review` job fails with `Forbidden` without it)
- Dependabot alerts and Dependabot security updates
- Secret scanning and push protection
- Approval required for workflow runs from **all external contributors**

Apply **after the CI PR has merged and the workflows have run on `main`**, because GitHub can only require checks it has seen:

1. **Settings → Rules → Rulesets → New branch ruleset** targeting `main` (or a classic branch protection rule):
   - Require a pull request before merging, with **0 required approvals** so the single maintainer can merge their own PRs.
   - Require status checks to pass: `build`, `secrets`, `dependency-review`.
   - Block force pushes, and restrict deletions.
   - Leave the bypass list **empty**, so the rule also applies to administrators. For a classic rule, enable "Do not allow bypassing the above settings".
2. Run "Security nightly" once from the Actions tab (`workflow_dispatch`) to confirm a green baseline.

## Maintaining the tools

Trivy and TruffleHog are installed from pinned releases, and their sha256 is checked against `scripts/security/tool-versions.env`. The Trivy GitHub Actions are not used: their tags were hijacked in March 2026 (GHSA-69fq-xp46-6x23). Dependabot does not bump these pins. To update one:

1. Pick the release on GitHub (`aquasecurity/trivy`, `trufflesecurity/trufflehog`). Avoid Trivy v0.69.4 and the 0.69.5/0.69.6 images.
2. Copy the Linux amd64 tarball's sha256 from the release's `*_checksums.txt` into `tool-versions.env`, together with the version.
3. Open a PR.

All third-party GitHub Actions are pinned by full commit SHA, with the version in a comment. Dependabot's `github-actions` updates keep them current.

## Files

| Path | Purpose |
|---|---|
| `.github/workflows/ci.yml` | PR and push checks |
| `.github/workflows/security-nightly.yml` | nightly scans |
| `.github/dependency-review-config.yml` | dependency-review severity, scopes and reviewed exceptions |
| `.github/dependabot.yml` | update PRs |
| `.github/CODEOWNERS` | review flag for CI and security tooling |
| `.githooks/pre-push` | local secret and seed-phrase scan |
| `scripts/security/` | pinned tool installer, sanitized secret scan, seed-phrase scan and wordlist, Node EOL check, exception record and their `node:test` tests |
