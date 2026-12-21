---
title: "refactor: Replace ESLint with type-aware Oxlint, then move to TypeScript 7"
type: refactor
date: 2026-12-21
origin: docs/brainstorms/2026-12-21-oxlint-migration-requirements.md
---

# refactor: Replace ESLint with type-aware Oxlint, then move to TypeScript 7

## Summary

Three PRs. PR #5 changes the Dependabot config so that TypeScript and Oxlint update as their own group. The Oxlint PR swaps ESLint for type-aware Oxlint in `ui` and `worker` and fixes every finding. The TypeScript 7 PR then moves both workspaces to TypeScript 7 and adds a check that keeps `tsc` and Oxlint's bundled TypeScript on the same major.

---

## Problem Frame

`typescript-eslint` cannot run on TypeScript 7, which drops the compiler API it parses with. Dependabot's TypeScript 7 bump therefore breaks lint. Oxlint's type-aware checks (`oxlint-tsgolint`) are built on TypeScript 7 and cover the rules this repo enforces. See origin: `docs/brainstorms/2026-12-21-oxlint-migration-requirements.md`.

---

## Requirements

R-IDs refer to the origin document.

- **Lint migration:** R1 (root `lint` script, no CI change), R2 (ESLint stack removed), R3 (rule coverage, gaps listed in the PR), R4 (type-aware in both workspaces), R5 (clean, no baseline), R6 (tests for Worker behavior changes), R7 (errors only, warnings fail).
- **TypeScript 7:** R8 (one TypeScript major), R9 (CI check on matching majors after the follow-up).
- **Dependabot:** R10 (drop the ignore, keep cosmjs), R11 (TypeScript and Oxlint group listed first).
- **Docs:** R12 (README, security doc and config comments).

---

## Key Technical Decisions

- **One `.oxlintrc.json` per workspace.** Each workspace's `lint` script runs `oxlint` in its own directory. This mirrors today's per-workspace ESLint configs. It also keeps `scripts/security/` out of lint, as it is today: a root config would pull in its unawaited `node:test` calls. This resolves the origin's root-versus-per-workspace question.
- **Settings live in the config file, not the CLI.** `options.typeAware` and `options.denyWarnings` are set to `true`, and `options.reportUnusedDisableDirectives` to `"error"` (it takes a severity, not a boolean; `true` fails config parsing) in both configs. Running `oxlint` alone is enough, and editor integrations see the same settings (R4, R7).
- **Rules come from `@oxlint/migrate` output, then get adjusted.** The migration tool converts the current ESLint configs into a starting point. Its output turns the `correctness` category off and leaves some rules at `warn`. Set `categories.correctness` to `"error"` in both configs and every remaining `warn` to `error`. Oxlint has no separate type-aware preset: with `typeAware` on, the `correctness` category supplies the type-aware rules (`no-floating-promises`, `await-thenable`, `unbound-method`, `restrict-template-expressions`).
- **`oxlint` and `oxlint-tsgolint` are devDependencies of each workspace**, pinned to the same versions in both. This mirrors how ESLint is declared today, and npm hoists one copy.
- **The constructor's `blockConcurrencyWhile` gets `void`, not `await`.** Cloudflare documents this call as one that is not awaited in a Durable Object constructor: the runtime holds events until it settles. `void` records that intent without changing behavior.
- **The R9 check runs inside the root `lint` script** (TypeScript 7 PR). The CI workflow stays unchanged, and every lint run, local or in CI, enforces matching majors. The major comes from the version of `typescript` and of `oxlint-tsgolint`: the latter encodes its bundled TypeScript (7.1.2000 means TypeScript 7.1.2).
- **The Dependabot group is named `typescript-oxlint`**, covers `typescript`, `oxlint` and `oxlint-tsgolint` for all update types, and is listed first. Dependabot assigns each dependency to the first group it matches. This resolves the origin's group-shape question.
- **Historical docs stay as written.** ESLint mentions in `docs/brainstorms/` and `docs/plans/` are decision records. R12 applies to the README, `docs/security/ci-security.md` and config comments.

---

## High-Level Technical Design

```mermaid
flowchart TB
  P5[PR #5: Dependabot groups] --> M[main]
  A[Oxlint PR: U2 configs and deps, U3 fixes, U4 docs] --> M
  M --> B[TypeScript 7 PR: U5 TS 7, U6 major check]
  B --> M2[main: tsc and Oxlint on TypeScript 7]
```

PR #5 and the Oxlint PR do not depend on each other. Merge PR #5 before Dependabot's weekly Monday run. If the `typescript-oxlint` group opens a TypeScript 7 PR before the Oxlint PR has merged, that PR fails lint until the Oxlint PR merges. U5 then finishes the TypeScript 7 work on that PR, or on a new PR if Dependabot's PR has been closed. Dependabot may also fail to resolve the bump while `typescript-eslint` caps TypeScript below 6.1; either way, U5 does the bump. U2 and U3 must land in the same PR, because U2 alone does not pass lint.

---

## Implementation Units

### U1. Dependabot groups (update PR #5)

**Goal:** TypeScript majors flow again, in their own PR together with Oxlint.

**Requirements:** R10, R11

**Dependencies:** none

**Files:** `.github/dependabot.yml` (on branch `ci/dependabot-groups`)

**Approach:** Remove the `ignore` block. Add a `typescript-oxlint` group (`patterns: [typescript, oxlint, oxlint-tsgolint]`, `applies-to: version-updates`, no `update-types`) as the first group, ahead of `cosmjs`, `npm-minor-patch` and `npm-major`. Update the `npm-major` comment so it no longer names ESLint. Update the PR #5 title and body to match.

**Patterns to follow:** the existing `cosmjs` group in the same file.

**Test expectation:** none, since this is configuration. GitHub validates the file when the PR merges.

**Verification:** The YAML parses, the `typescript-oxlint` group is listed first, and no `ignore` entry is left. After merging, the repository's Dependabot page shows no config errors.

---

### U2. Oxlint replaces ESLint

**Goal:** Both workspaces lint with type-aware Oxlint through the existing root `lint` script.

**Requirements:** R1, R2, R3, R4, R5, R7

**Dependencies:** none

**Files:** `ui/.oxlintrc.json` (new), `worker/.oxlintrc.json` (new), `ui/eslint.config.js` (delete), `worker/eslint.config.mjs` (delete), `ui/package.json`, `worker/package.json`, `package-lock.json`

**Approach:**
- Start from `@oxlint/migrate` output for each ESLint config, run as a one-off and not added as a dependency.
- **`ui` config:** the `react`, `typescript` and `oxc` plugins, the browser environment, and the react-hooks rules, including the React Compiler rules Oxlint has. Also `only-export-components` with the Vite settings that `reactRefresh.configs.vite` applies today. Ignore `dist`.
- **`worker` config:** the `typescript` and `oxc` plugins, no React and no browser environment. Ignore `dist` and `.wrangler`.
- Set `typeAware` and `denyWarnings` to `true` and `reportUnusedDisableDirectives` to `"error"` in both configs. Set `categories.correctness` to `"error"`.
- Each workspace's `lint` script becomes `oxlint`.
- Remove `eslint`, `@eslint/js`, `typescript-eslint`, `eslint-plugin-react-hooks`, `eslint-plugin-react-refresh` and `globals` from the workspaces that declare them.
- Add `oxlint` and `oxlint-tsgolint` at the same pinned versions in both workspaces.
- List rules `@oxlint/migrate` skips in the PR body. In the trial these were `react-hooks/config`, `react-hooks/gating`, `no-dupe-args` and `no-octal` (unsupported), and `no-undef` and `no-useless-assignment` (nursery). Note for each whether TypeScript's own checks cover it.

**Patterns to follow:** `ui/eslint.config.js` and `worker/eslint.config.mjs` for rule intent and ignores.

**Test scenarios:**
- Covers AE2. Calling a hook conditionally in a `ui` component fails root `npm run lint`.
- Covers AE1. An unawaited call to an async chain method in `worker/src/` fails lint with a floating-promise error.
- A component file in `ui/src/` that also exports a non-component fails `only-export-components`.
- An unused `eslint-disable` or `oxlint-disable` comment fails lint.
- Files in `ui/dist/` and `worker/.wrangler/` are not linted.
- `npm ls` shows no `eslint`, `typescript-eslint` or ESLint plugin packages.

Each scenario is checked by planting the violation temporarily and reverting it; no committed test files are needed.

**Verification:** Root `npm run lint` runs Oxlint in both workspaces with type information. It catches the planted violations above, and the CI `build` job runs it unchanged.

---

### U3. Fix every lint finding

**Goal:** Lint is clean on the migration branch without baselines.

**Requirements:** R5, R6

**Dependencies:** U2

**Files:** `worker/src/coordinator.ts` and any other file with findings in `worker/src/`, `worker/test/` and `ui/src/`. Tests: `worker/test/coordinator.test.ts`, `worker/test/chain.test.ts` and `worker/test/router.test.ts` when a fix changes behavior there. `ui/src/txStatus.test.ts` when a `ui` fix changes behavior.

**Approach:**
- Mark the constructor's `blockConcurrencyWhile` call `void`, as decided above. This is no behavior change and needs no test.
- For each other finding, fix it in place: type a parsed JSON response instead of using `any`, await or explicitly handle a promise.
- A scoped disable is allowed only with a reason comment.
- Classify each fix as behavior-preserving or behavior-changing. A behavior-changing fix in `worker` gets a regression test in the matching test file first.
- If the behavior-changing Worker fixes outgrow a reviewable PR, move them into a preceding PR and keep this branch on behavior-preserving fixes.

**Execution note:** Write the failing regression test before each behavior-changing Worker fix.

**Patterns to follow:** existing tests in `worker/test/coordinator.test.ts` (fake chain in `worker/test/fake-chain.ts`).

**Test scenarios:**
- For every behavior-changing Worker fix: the test fails on the pre-fix code and passes after. Example: an async failure that used to go unhandled now surfaces as the mint error path.
- The existing suites (50 worker, 6 ui) still pass unchanged.

**Verification:** Root `npm run lint`, `npm run typecheck`, `npm run build` and `npm test` all pass with zero lint findings.

---

### U4. Docs reflect Oxlint

**Goal:** Current docs describe the lint step correctly.

**Requirements:** R12

**Dependencies:** U2

**Files:** `README.md`, `docs/security/ci-security.md`

**Approach:** Name Oxlint (type-aware) where the docs describe the `build` job's lint step. Add a short README note on the Oxlint editor extension. Remove remaining ESLint mentions outside `docs/brainstorms/` and `docs/plans/`.

**Test expectation:** none, since these are docs.

**Verification:** A search for "eslint" outside `docs/brainstorms/`, `docs/plans/`, `package-lock.json` and `node_modules` finds nothing.

---

### U5. TypeScript 7 (follow-up PR)

**Goal:** Both workspaces type-check and build on TypeScript 7.

**Requirements:** R8

**Dependencies:** U2, U3 merged

**Files:** `ui/package.json`, `worker/package.json`, `package-lock.json`, and `ui/tsconfig.app.json`, `ui/tsconfig.node.json`, `worker/tsconfig.json` if TypeScript 7 requires changes

**Approach:** Set `typescript` in both workspaces to the same range, matching the TypeScript major and minor bundled in `oxlint-tsgolint`. Adjust any `tsconfig` option that TypeScript 7 removed or renamed. Confirm that only one TypeScript major is installed. If Dependabot's `typescript-oxlint` PR already does this bump, finish the work on that PR instead of opening a new one.

**Test scenarios:**
- `ui`'s `tsc -b` (both project references) and `worker`'s `tsc --noEmit` pass on TypeScript 7.
- A deliberate type error in `ui/src/` still fails root `npm run typecheck`.
- The existing ui and worker suites pass.

**Verification:** `npm ls typescript` shows a single 7.x version. Root `npm run typecheck`, `npm run build` and `npm test` pass.

---

### U6. TypeScript major check (follow-up PR)

**Goal:** Lint fails when `tsc` and Oxlint's bundled TypeScript diverge on major.

**Requirements:** R9

**Dependencies:** U5

**Files:** `scripts/check-typescript-major.mjs` (new), `scripts/check-typescript-major.test.mjs` (new), `package.json`, `.github/workflows/ci.yml` (step label only)

**Approach:**
- The script reads the installed versions of `typescript` and `oxlint-tsgolint` and takes the major of each. For tsgolint, that's the leading number of its version.
- It exits non-zero with both versions named when the majors differ.
- The root `lint` script runs it before the workspace lints.
- The root `test:security` script gets `scripts/*.test.mjs` as a second glob, so the CI `build` job runs the new test without a workflow change. The CI step label ("Test security scripts and exception lists") is renamed to cover toolchain checks too.

**Patterns to follow:** `scripts/security/node-eol.mjs` (pure exported functions plus a CLI block) and its `node:test` file.

**Test scenarios:**
- Matching majors (`7.1.2` and `7.1.2000`) pass.
- Differing majors (`8.0.0` and `7.1.2000`) fail and name both versions.
- A missing package (`oxlint-tsgolint` not installed) fails with a clear message instead of passing.
- A malformed version string fails.

**Verification:** Root `npm run lint` passes on the TypeScript 7 branch. It fails when `typescript` is temporarily pinned to another major.

---

## Scope Boundaries

- Formatting (Oxfmt or Prettier), the cosmjs 0.39 migration, editor integration beyond a README note, and rules beyond today's coverage plus the recommended type-aware set (see origin).
- Linting `scripts/security/`.

### Deferred to Follow-Up Work

- Archiving rebel-mintor-ui (carried from the CI plan).

---

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| Type-aware rules flag more Worker code than expected | U3's escape hatch moves behavior-changing fixes into a preceding PR |
| A `react-hooks` 7 rule behaves differently in Oxlint | U2 plants violations for each covered rule family; gaps are listed in the PR |
| `oxlint-tsgolint` lags a TypeScript release | The `typescript-oxlint` group bumps them together, and the U6 check fails the PR until tsgolint catches up |
| Dependabot opens the TypeScript 7 PR before the Oxlint PR merges | It fails lint until the Oxlint PR merges; U5 finishes the work on that PR, or on a new one if it was closed |
| TypeScript 7 changes `tsconfig` semantics | The trial run already loaded both workspaces' tsconfigs under tsgolint; U5 verifies `tsc` |

---

## Sources & Research

- Origin: `docs/brainstorms/2026-12-21-oxlint-migration-requirements.md`
- `oxlint` 1.98.0: `--rules` lists `rules-of-hooks`, `exhaustive-deps`, `only-export-components` and the React Compiler rules except `config` and `gating`. The config schema has `options.typeAware`, `denyWarnings`, `reportUnusedDisableDirectives` and `typeCheck`.
- `oxlint-tsgolint` 7.1.2000: no dependency on `typescript`, and its version encodes the bundled TypeScript.
- Trial run: tsconfig references in `ui` resolve, and Workers types resolve in `worker`. A floating promise was found at `worker/src/coordinator.ts` (the constructor's `blockConcurrencyWhile`). There were unawaited `node:test` calls in `scripts/security/`.
- PR #5 branch `ci/dependabot-groups`: `.github/dependabot.yml` with the TypeScript-major ignore and the `cosmjs` group.
