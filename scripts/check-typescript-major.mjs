#!/usr/bin/env node
// Fails when the installed TypeScript and the TypeScript bundled in
// oxlint-tsgolint (Oxlint's type-aware checks) differ in major version, so
// `tsc` and lint never judge the code by different compilers. Runs at the
// start of the root `lint` script.
//
// oxlint-tsgolint encodes its bundled TypeScript in its own version:
// 7.1.2000 bundles TypeScript 7.1.2.
//
//   node scripts/check-typescript-major.mjs   # exit 0 when the majors match, 1 otherwise
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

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
    const require = createRequire(pathToFileURL(`${fromDir}/`));
    try {
        return require(`${name}/package.json`).version;
    } catch {
        return null;
    }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const root = new URL('..', import.meta.url).pathname;
    // Each workspace resolves its own copy; check both, since either could drift.
    const problems = [];
    for (const workspace of ['ui', 'worker']) {
        const dir = `${root}${workspace}`;
        const problem = compareMajors(installedVersion('typescript', dir), installedVersion('oxlint-tsgolint', dir));
        if (problem) problems.push(`${workspace}: ${problem}`);
    }
    if (problems.length > 0) {
        for (const problem of problems) console.error(`::error::${problem}`);
        process.exit(1);
    }
}
