// Run: npm run test:security
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareMajors, installedVersion, parseMajor } from './check-typescript-major.mjs';

describe('parseMajor', () => {
    it('reads the major of plain, tsgolint-style and prerelease versions', () => {
        assert.equal(parseMajor('7.1.2'), 7);
        assert.equal(parseMajor('7.1.2000'), 7);
        assert.equal(parseMajor('8.0.0-beta'), 8);
    });

    it('returns null for missing or malformed versions', () => {
        for (const v of [undefined, null, '', '7', '7.1', 'v7.1.2', 'latest']) assert.equal(parseMajor(v), null);
    });
});

describe('compareMajors', () => {
    it('passes when the majors match', () => {
        assert.equal(compareMajors('7.1.2', '7.1.2000'), null);
        assert.equal(compareMajors('7.2.0', '7.1.2000'), null);
    });

    it('fails on different majors and names both versions', () => {
        const message = compareMajors('8.0.0', '7.1.2000');
        assert.match(message, /typescript 8\.0\.0/);
        assert.match(message, /oxlint-tsgolint 7\.1\.2000/);
    });

    it('fails instead of passing when a package is missing or malformed', () => {
        assert.match(compareMajors('7.1.2', null), /oxlint-tsgolint \(missing\)/);
        assert.match(compareMajors(undefined, '7.1.2000'), /typescript \(missing\)/);
        assert.match(compareMajors('seven', '7.1.2000'), /cannot read the major of typescript seven/);
    });
});

describe('installedVersion', () => {
    it('reads a package version and returns null when it is not installed', () => {
        const dir = mkdtempSync(join(tmpdir(), 'ts-major-'));
        try {
            mkdirSync(join(dir, 'node_modules', 'typescript'), { recursive: true });
            writeFileSync(join(dir, 'node_modules', 'typescript', 'package.json'), '{"name":"typescript","version":"7.1.2"}');
            assert.equal(installedVersion('typescript', dir), '7.1.2');
            assert.equal(installedVersion('oxlint-tsgolint', dir), null);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('check-typescript-major.mjs command line', () => {
    const script = fileURLToPath(new URL('./check-typescript-major.mjs', import.meta.url));
    const fakePackage = (root, workspace, name, version) => {
        const dir = join(root, workspace, 'node_modules', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
    };

    it('passes with the versions installed in this repository', () => {
        const r = spawnSync(process.execPath, [script], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
    });

    it('fails with exit 1 and names the workspace when majors differ, also under a path with spaces', () => {
        const root = mkdtempSync(join(tmpdir(), 'ts major \u00e9 '));
        try {
            for (const ws of ['ui', 'worker']) fakePackage(root, ws, 'oxlint-tsgolint', '7.1.2000');
            fakePackage(root, 'ui', 'typescript', '7.1.2');
            fakePackage(root, 'worker', 'typescript', '6.0.3');
            const r = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
            assert.equal(r.status, 1, r.stdout + r.stderr);
            assert.match(r.stderr, /::error::worker: typescript 6\.0\.3/);
            assert.doesNotMatch(r.stderr, /::error::ui:/);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('passes on matching fixtures under a path with spaces', () => {
        const root = mkdtempSync(join(tmpdir(), 'ts major ok '));
        try {
            for (const ws of ['ui', 'worker']) {
                fakePackage(root, ws, 'oxlint-tsgolint', '7.1.2000');
                fakePackage(root, ws, 'typescript', '7.1.2');
            }
            const r = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
            assert.equal(r.status, 0, r.stderr);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
