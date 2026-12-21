#!/usr/bin/env node
// Turns TruffleHog's JSON-lines output into records that are safe to print,
// upload or put in an issue: detector, location and verification status only.
// The raw secret (Raw, RawV2, Redacted, ExtraData, StructuredData, ...) never
// survives, because fields are copied from an allowlist rather than deleted
// from a denylist.
//
//   node sanitize-secrets.mjs raw.jsonl [--allow secret-allowlist.txt] > findings.json
//   node sanitize-secrets.mjs --summary findings.json   # print; exit 1 if any
//
// --allow drops reviewed false positives. Each non-comment line of the
// allowlist is `detector|file|commit`; `*` matches any commit (use it only for
// files that can never hold a real secret).
//
// Prints a JSON array. Lines that are not JSON objects (TruffleHog logs) are
// skipped; a line that looks like a finding but cannot be parsed is an error.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** @returns {{detector: string, decoder: string, verified: boolean, file: string, line: number|null, commit: string}} */
export function sanitizeFinding(raw) {
    const git = raw?.SourceMetadata?.Data?.Git ?? {};
    const filesystem = raw?.SourceMetadata?.Data?.Filesystem ?? {};
    return {
        detector: String(raw?.DetectorName ?? 'unknown'),
        decoder: String(raw?.DecoderName ?? ''),
        verified: raw?.Verified === true,
        file: String(git.file ?? filesystem.file ?? ''),
        line: Number.isInteger(git.line ?? filesystem.line) ? (git.line ?? filesystem.line) : null,
        commit: String(git.commit ?? ''),
    };
}

export function sanitizeJsonLines(text) {
    const findings = [];
    const seen = new Set();
    for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            // TruffleHog's stdout is JSON lines only, so a broken object means
            // truncated output: fail rather than under-report findings.
            throw new Error('unparseable TruffleHog output line');
        }
        if (!('DetectorName' in parsed)) continue;
        const finding = sanitizeFinding(parsed);
        const key = [finding.detector, finding.file, finding.line, finding.commit].join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(finding);
    }
    return findings;
}

export function parseAllowlist(text) {
    return text
        .split('\n')
        .map((line) => line.replace(/#.*/, '').trim())
        .filter(Boolean)
        .map((line) => {
            const [detector, file, commit] = line.split('|').map((part) => part?.trim());
            if (!detector || !file || !commit) throw new Error(`bad allowlist entry: ${line}`);
            return { detector, file, commit };
        });
}

export function applyAllowlist(findings, allowlist) {
    return findings.filter(
        (f) =>
            !allowlist.some(
                (entry) =>
                    entry.detector === f.detector &&
                    entry.file === f.file &&
                    (entry.commit === '*' || f.commit.startsWith(entry.commit))
            )
    );
}

export function summaryLines(findings) {
    return findings.map(
        (f) =>
            `${f.verified ? 'VERIFIED' : 'unverified'} ${f.detector} in ${f.file || '(unknown file)'}${f.line ? `:${f.line}` : ''}${f.commit ? ` (commit ${f.commit.slice(0, 12)})` : ''}`
    );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const args = process.argv.slice(2);
    try {
        if (args[0] === '--summary' && args[1]) {
            // Prints the sanitized findings of a file this script wrote; exits 1
            // when there are any, so callers can branch on the status.
            const findings = JSON.parse(readFileSync(args[1], 'utf8'));
            if (findings.length > 0) {
                console.log(`Found ${findings.length} possible secret(s):`);
                for (const line of summaryLines(findings)) console.log(`  ${line}`);
                process.exit(1);
            }
            process.exit(0);
        }
        const [file, flag, allowFile] = args;
        if (!file || (flag && (flag !== '--allow' || !allowFile))) {
            console.error(
                'usage: sanitize-secrets.mjs <trufflehog-output.jsonl> [--allow <allowlist>] | --summary <findings.json>'
            );
            process.exit(2);
        }
        const allowlist = allowFile ? parseAllowlist(readFileSync(allowFile, 'utf8')) : [];
        const findings = applyAllowlist(sanitizeJsonLines(readFileSync(file, 'utf8')), allowlist);
        process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
    } catch (error) {
        console.error(`::error::cannot sanitize TruffleHog output: ${error.message}`);
        process.exit(2);
    }
}
