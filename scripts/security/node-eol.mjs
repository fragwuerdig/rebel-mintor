#!/usr/bin/env node
// Warns when the Node.js major pinned in .nvmrc is end-of-life or close to
// it. EOL dates come from endoflife.date. Ported from brute-move-ui (no
// Dockerfile parsing: this project has no image).
//
//   node node-eol.mjs            # GitHub annotations, always exits 0
//   node node-eol.mjs --json     # {status, majors, findings, warnings}
//
// The check never fails a build: an unreachable API is reported as status
// "unavailable" so a reader can tell "not checked" from "fine".
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const WARN_DAYS = 180;
const DAY_MS = 86_400_000;
const API = 'https://endoflife.date/api/v1/products/nodejs/releases';

/** "22", "v22", "22.11.0", "lts/jod"-free inputs → 22; anything else → null. */
export function parseMajor(text) {
    const match = /^\s*v?(\d+)(?:\.\d+){0,2}\s*$/.exec(text ?? '');
    return match ? Number(match[1]) : null;
}

/** Turns release data into a finding, or null when the major is not near EOL. */
export function assess(major, release, today) {
    const eolFrom = release?.eolFrom;
    if (!eolFrom) return null;
    const daysLeft = Math.ceil((Date.parse(`${eolFrom}T00:00:00Z`) - today.getTime()) / DAY_MS);
    if (daysLeft > WARN_DAYS) return null;
    return {
        major,
        eolFrom,
        daysLeft,
        isEol: daysLeft <= 0,
        latest: release?.latest?.name ?? null,
        message:
            daysLeft <= 0
                ? `Node.js ${major} reached end-of-life on ${eolFrom}; upgrade to a supported LTS major.`
                : `Node.js ${major} reaches end-of-life on ${eolFrom} (in ${daysLeft} days); plan the upgrade to the next LTS major.`,
    };
}

export async function check({
    root,
    today = new Date(),
    fetchRelease,
    read = (file) => readFileSync(file, 'utf8'),
}) {
    const warnings = [];
    const nvmrc = parseMajor(safeRead(read, resolve(root, '.nvmrc')));
    const majors = nvmrc === null ? [] : [nvmrc];
    if (nvmrc === null) warnings.push('No Node.js major found in .nvmrc.');

    const findings = [];
    let status = 'ok';
    for (const major of majors) {
        let release;
        try {
            release = await fetchRelease(major);
        } catch (error) {
            status = 'unavailable';
            warnings.push(
                `Could not read Node.js ${major} release data from endoflife.date: ${error.message}`
            );
            continue;
        }
        const finding = assess(major, release, today);
        if (finding) findings.push(finding);
    }
    return { status, majors, findings, warnings };
}

function safeRead(read, file) {
    try {
        return read(file);
    } catch {
        return null;
    }
}

export async function fetchRelease(major, fetchImpl = fetch) {
    const response = await fetchImpl(`${API}/${major}`, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    if (body?.result === null || typeof body?.result !== 'object') {
        throw new Error('unexpected response shape (no result)');
    }
    return body.result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const root = resolve(process.argv.find((arg) => arg.startsWith('--root='))?.slice(7) ?? '.');
    const result = await check({ root, fetchRelease: (major) => fetchRelease(major) });
    if (process.argv.includes('--json')) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
        for (const warning of result.warnings)
            console.log(`::warning title=Node.js version::${warning}`);
        for (const finding of result.findings)
            console.log(
                `::${finding.isEol ? 'error' : 'warning'} title=Node.js end-of-life::${finding.message}`
            );
        if (result.findings.length === 0 && result.status === 'ok') {
            console.log(
                `Node.js ${result.majors.join(', ')}: not within ${WARN_DAYS} days of end-of-life.`
            );
        }
    }
}
