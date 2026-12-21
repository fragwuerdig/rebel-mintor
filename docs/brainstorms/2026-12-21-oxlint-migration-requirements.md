---
date: 2026-12-21
topic: oxlint-migration
---

# Oxlint Migration and TypeScript 7

## Summary

Oxlint replaces ESLint in both workspaces (`ui`, `worker`), with type-aware rules turned on and every finding fixed before Oxlint becomes the CI lint gate. A separate follow-up PR then moves TypeScript to 7. Dependabot no longer holds back TypeScript majors.

---

## Problem Frame

TypeScript 7 is the native (Go) compiler and no longer exposes the JavaScript compiler API that `typescript-eslint` parses with. `typescript-eslint` supports TypeScript only below 6.1. So Dependabot's TypeScript 7 bump breaks lint, and PR #5 currently answers that by ignoring TypeScript majors. The repo would then fall behind on its own compiler for as long as `typescript-eslint` takes to catch up.

Keeping ESLint would mean installing TypeScript 6 next to TypeScript 7, used only as the ESLint parser. Oxlint avoids that: its type-aware checks (`oxlint-tsgolint`) are built on TypeScript 7 itself. Oxlint also covers the rules the current configs use, including the React Compiler rules that came with `eslint-plugin-react-hooks` 7, except the two compiler-configuration rules `config` and `gating`. The repo has never run type-aware lint, so code paths like the Worker's transaction coordinator have had no check for unhandled promises.

---

## Key Decisions

**Replace ESLint fully.** One linter. ESLint, `typescript-eslint`, the React plugins and their configs leave both workspaces, and no TypeScript 6 parser remains in the tree.

**Type-aware from the start.** Type-aware rules run in both workspaces. The Worker signs and sends faucet transactions, and that is where async mistakes cost the most.

**Clean at introduction.** Every finding is fixed in the migration, and none is baselined. Fixes that change Worker behavior get tests.

**Two PRs.** The Oxlint migration lands first on the current TypeScript 5.x. Oxlint's type checks run on the TypeScript 7 bundled in `oxlint-tsgolint`, not on the repo's TypeScript, so nothing blocks the follow-up PR that moves TypeScript to 7. Between the two PRs, lint runs on TypeScript 7 while `tsc` runs on 5.x. This is accepted.

**Dependabot keeps TypeScript current.** PR #5 drops the TypeScript-major ignore. It adds a group for TypeScript, Oxlint and its type-aware companion, listed before the shared minor/patch and major groups, so TypeScript updates arrive in their own PR. The group only makes them update together. A CI check keeps lint and `tsc` on the same TypeScript major once the follow-up PR has merged.

---

## Requirements

**Lint migration**

- R1. Oxlint lints both workspaces through the existing root `lint` script, so the CI `build` job and the required `build` check need no change.
- R2. ESLint, `typescript-eslint`, `eslint-plugin-react-hooks`, `eslint-plugin-react-refresh`, `@eslint/js`, `globals` and both `eslint.config.*` files are removed.
- R3. The rule set covers at least what the current configs enforce: the JS and TypeScript recommended rules, the react-hooks rules (including the React Compiler rules), and react-refresh's `only-export-components` in `ui`. Rules Oxlint lacks are listed in the PR.
- R4. Type-aware rules run in both workspaces, with at least the recommended type-aware set (for example, floating and misused promises).
- R5. Lint is clean on `main` when the migration merges. No baseline file and no blanket disables. A scoped disable needs a reason comment.
- R6. A fix that changes Worker runtime behavior comes with a test covering the changed path.
- R7. Lint fails CI on any error, and warnings are not used to park findings.

**TypeScript 7 (follow-up PR)**

- R8. Both workspaces type-check and build with TypeScript 7, with no second TypeScript major installed.
- R9. Once this PR merges, a CI step fails when the installed `typescript` major differs from the TypeScript major bundled in `oxlint-tsgolint`.

**Dependabot**

- R10. PR #5 drops the TypeScript-major ignore and keeps the cosmjs group.
- R11. PR #5 adds one Dependabot group for TypeScript, Oxlint and its type-aware companion. It is listed before the minor/patch and major groups, so a TypeScript major never lands in the shared majors PR.

**Documentation**

- R12. `README.md` and `docs/security/ci-security.md` describe the lint step accurately, and nothing in the repo refers to ESLint any more.

---

## Acceptance Examples

- AE1. **Covers R4, R5.** Given a Worker function that calls an async chain method without awaiting or handling it, when CI runs, then lint fails and names the floating promise.
- AE2. **Covers R3.** Given a `ui` component that calls a hook conditionally, when CI runs, then lint fails.
- AE3. **Covers R10, R11.** Given Dependabot finds a new TypeScript 7 minor after the follow-up PR has merged, then it opens one PR that bumps TypeScript and the Oxlint packages together, and CI passes or fails on that PR as a unit.

---

## Scope Boundaries

- Formatting (Oxfmt or Prettier). The repo has no formatter today.
- The cosmjs 0.39 migration.
- Editor integration beyond a README note on the Oxlint editor extension.
- Rules beyond today's coverage plus the recommended type-aware set.

---

## Dependencies / Assumptions

- `oxlint` 1.98 and `oxlint-tsgolint` 7.1.2 (December 2026) provide `--type-aware`, `rules-of-hooks`, `exhaustive-deps`, `only-export-components` and the React Compiler rules (`purity`, `refs`, `set-state-in-effect`, `immutability`, `static-components`, `use-memo`, `void-use-memo`, `unsupported-syntax` and others), verified with `oxlint --rules`. `config` and `gating` are not covered. They check React Compiler configuration, which `ui` does not enable, and are listed in the PR under R3.
- A trial type-aware run worked in both workspaces. In `ui` it picked up the `tsconfig` project references for `src/` and `vite.config.ts`. In `worker` it resolved the Workers types and reported a real floating promise in `worker/src/coordinator.ts`.
- If Dependabot opens the TypeScript group PR before the Oxlint PR merges, only that isolated PR fails lint until the migration lands. This is accepted.
- `@oxlint/migrate` can convert the existing configs as a starting point.

---

## Outstanding Questions

### Deferred to Planning

- Whether the TypeScript 7 follow-up needs `tsconfig` changes for options TypeScript 7 removes or renames.
- Whether the R11 group covers majors and minors together or sets update types.
- How CI reads the TypeScript major bundled in `oxlint-tsgolint` for the R9 check.
- One root Oxlint config or one per workspace. A root config would also lint `scripts/security/`, where a trial run reported unawaited `node:test` calls.
