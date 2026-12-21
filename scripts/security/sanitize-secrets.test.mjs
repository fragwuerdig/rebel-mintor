// Ported from swap-frontend (vitest) to node:test. Run: npm run test:security
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    applyAllowlist,
    parseAllowlist,
    sanitizeJsonLines,
    summaryLines,
} from './sanitize-secrets.mjs';

const SECRET = 'AKIAFAKEFAKEFAKEFAKE-and-its-very-secret-part';

const line = (overrides = {}) =>
    JSON.stringify({
        SourceMetadata: {
            Data: {
                Git: {
                    commit: '7fb18eaa68d19ed666c45a47ff9b5854ff69b373',
                    file: 'config/keys.ts',
                    email: 'Someone <someone@example.com>',
                    line: 12,
                },
            },
        },
        DetectorName: 'AWS',
        DecoderName: 'PLAIN',
        Verified: false,
        Raw: SECRET,
        RawV2: `${SECRET}:extra`,
        Redacted: SECRET.slice(0, 20),
        ExtraData: { account: SECRET },
        StructuredData: { key: SECRET },
        ...overrides,
    });

describe('sanitize-secrets', () => {
    it('keeps detector, location and verification but no secret value anywhere', () => {
        const findings = sanitizeJsonLines(`${line()}\n`);

        assert.deepEqual(findings, [
            {
                detector: 'AWS',
                decoder: 'PLAIN',
                verified: false,
                file: 'config/keys.ts',
                line: 12,
                commit: '7fb18eaa68d19ed666c45a47ff9b5854ff69b373',
            },
        ]);
        const serialized = JSON.stringify(findings) + summaryLines(findings).join('\n');
        assert.ok(!serialized.includes('AKIAFAKE'));
        assert.ok(!serialized.includes('someone@example.com'));
    });

    it('keeps verified and unverified results with their flag', () => {
        const findings = sanitizeJsonLines(
            [line({ Verified: true }), line({ Verified: false, DetectorName: 'PrivateKey' })].join(
                '\n'
            )
        );

        assert.deepEqual(
            findings.map((f) => [f.detector, f.verified]),
            [
                ['AWS', true],
                ['PrivateKey', false],
            ]
        );
    });

    it('skips TruffleHog log lines and blank lines', () => {
        const text = `🐷🔑🐷  TruffleHog. Unearth your secrets. 🐷🔑🐷\n\n{"level":"info","msg":"finished scanning"}\n${line()}\n`;

        assert.equal(sanitizeJsonLines(text).length, 1);
    });

    it('reports the same secret found twice once', () => {
        assert.equal(sanitizeJsonLines(`${line()}\n${line()}`).length, 1);
    });

    it('fails on a truncated finding line instead of silently dropping it', () => {
        assert.throws(() => sanitizeJsonLines('{"DetectorName":"AWS","Raw":"AKIA'), /unparseable/);
    });

    it('renders a one-line summary without the secret', () => {
        assert.deepEqual(summaryLines(sanitizeJsonLines(line({ Verified: true }))), [
            'VERIFIED AWS in config/keys.ts:12 (commit 7fb18eaa68d1)',
        ]);
    });

    it('drops allowlisted false positives by detector, file and commit prefix', () => {
        const findings = sanitizeJsonLines([line(), line({ DetectorName: 'Postgres' })].join('\n'));
        const allowlist = parseAllowlist(
            '# reviewed\nPostgres|config/keys.ts|7fb18eaa  # dev default\n'
        );

        assert.deepEqual(
            applyAllowlist(findings, allowlist).map((f) => f.detector),
            ['AWS']
        );
    });

    it('lets a wildcard commit cover every commit of a file', () => {
        const findings = sanitizeJsonLines(line());

        assert.deepEqual(applyAllowlist(findings, parseAllowlist('AWS|config/keys.ts|*')), []);
        assert.equal(applyAllowlist(findings, parseAllowlist('AWS|other.ts|*')).length, 1);
    });

    it('rejects an allowlist entry without all three parts', () => {
        assert.throws(() => parseAllowlist('AWS|config/keys.ts'), /bad allowlist entry/);
    });
});

describe('sanitize-secrets CLI exit codes', () => {
    const script = fileURLToPath(new URL('./sanitize-secrets.mjs', import.meta.url));
    const run = (files, ...args) => {
        const dir = mkdtempSync(join(tmpdir(), 'sanitize-'));
        try {
            for (const [name, content] of Object.entries(files)) {
                writeFileSync(join(dir, name), content);
            }
            return spawnSync(process.execPath, [script, ...args.map((a) => a.replace('$DIR', dir))], {
                encoding: 'utf8',
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    };

    it('--summary exits 0 with no findings', () => {
        const result = run({ 'f.json': '[]' }, '--summary', '$DIR/f.json');
        assert.equal(result.status, 0);
    });

    it('--summary exits 1 with a finding and never prints the secret', () => {
        const sanitized = run({ 'raw.jsonl': `${line()}\n` }, '$DIR/raw.jsonl');
        assert.equal(sanitized.status, 0);
        assert.ok(!sanitized.stdout.includes(SECRET));

        const result = run({ 'f.json': sanitized.stdout }, '--summary', '$DIR/f.json');
        assert.equal(result.status, 1);
        assert.match(result.stdout, /Found 1 possible secret/);
        assert.ok(!`${result.stdout}${result.stderr}`.includes(SECRET));
    });

    it('exits non-zero on truncated TruffleHog output', () => {
        const result = run({ 'raw.jsonl': line().slice(0, 40) }, '$DIR/raw.jsonl');
        assert.notEqual(result.status, 0);
        assert.ok(!`${result.stdout}${result.stderr}`.includes(SECRET));
    });

    it('exits 2 on bad usage', () => {
        assert.equal(run({}, '$DIR/missing.jsonl', '--bogus').status, 2);
    });
});
