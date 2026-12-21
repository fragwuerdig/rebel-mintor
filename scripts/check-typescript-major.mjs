#!/usr/bin/env node
// Fails when the installed TypeScript and the TypeScript bundled in
// oxlint-tsgolint (Oxlint's type-aware checks) differ in major version, so
// `tsc` and lint never judge the code by different compilers. Runs at the
// start of the root `lint` script.
//
// oxlint-tsgolint encodes its bundled TypeScript in its own version:
// 7.1.2000 bundles TypeScript 7.1.2.
//
//   node scripts/check-typescript-major.mjs [repo-root]   # exit 0 when the majors match, 1 otherwise
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** "7.1.2" or "7.1.2000" → 7; anything else → null. */
export function parseMajor(version) {
    const match = /^(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(String(version ?? '').trim());
    return match ? Number(match[1]) : null;
}

/** Returns null when both versions share a major, otherwise a message naming both. */
export function compareMajors(typescriptVersion, tsgolintVersion) {
    const ts = parseMajor(typescriptVersion);
    const tsgolint = parseMajor(tsgolintVersion);
    if (ts === null) return `cannot read the major of typescript ${typescriptVersion ?? '(missing)'}`;
    if (tsgolint === null) return `cannot read the major of oxlint-tsgolint ${tsgolintVersion ?? '(missing)'}`;
    if (ts !== tsgolint) {
        return (
            `typescript ${typescriptVersion} (major ${ts}) and oxlint-tsgolint ${tsgolintVersion} ` +
            `(bundles TypeScript ${tsgolint}) differ in major. Update them together ` +
            `(the typescript-oxlint Dependabot group does this).`
        );
    }
    return null;
}

/** Reads a package's installed version as resolved from `fromDir`; null when it is not installed. */
export function installedVersion(name, fromDir) {
    const require = createRequire(join(fromDir, 'noop.js'));
    try {
        return require(`${name}/package.json`).version;
    } catch {
        return null;
    }
}

/** Checks every workspace (each resolves its own copies, either could drift); returns the problems found. */
export function checkWorkspaces(root, workspaces = ['ui', 'worker']) {
    const problems = [];
    for (const workspace of workspaces) {
        const dir = join(root, workspace);
        const problem = compareMajors(installedVersion('typescript', dir), installedVersion('oxlint-tsgolint', dir));
        if (problem) problems.push(`${workspace}: ${problem}`);
    }
    return problems;
}

function isMain() {
    try {
        return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? '');
    } catch {
        return false;
    }
}

if (isMain()) {
    const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url));
    const problems = checkWorkspaces(root);
    for (const problem of problems) console.error(`::error::${problem}`);
    process.exit(problems.length > 0 ? 1 : 0);
}
