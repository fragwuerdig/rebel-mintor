// Fails the build when the advisory exception copies drift from the record.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    checkRepo,
    findDrift,
    parseAdvisories,
    parseAllowGhsas,
    parseTrivyExpiries,
    parseTrivyIgnore,
} from './exceptions-sync.mjs';

const RECORD = '# comment\n\nGHSA-aaaa-bbbb-cccc|CVE-2026-1|pkg@1.0.0|why|2027-01-01\n';

describe('exceptions-sync', () => {
    it('the repository copies agree with unfixable-advisories.txt', () => {
        assert.deepEqual(checkRepo(new URL('../../', import.meta.url)), []);
    });

    it('accepts a CVE alias or the GHSA ID in trivyignore', () => {
        const advisories = parseAdvisories(RECORD);
        for (const id of ['CVE-2026-1', 'GHSA-aaaa-bbbb-cccc']) {
            const trivyignore = `${id} exp:2027-01-01\n`;
            assert.deepEqual(
                findDrift({
                    advisories,
                    allowGhsas: ['GHSA-aaaa-bbbb-cccc'],
                    trivyIds: parseTrivyIgnore(trivyignore),
                    trivyExpiries: parseTrivyExpiries(trivyignore),
                }),
                []
            );
        }
    });

    it('reports a trivyignore expiry that is missing or differs from review-by', () => {
        const advisories = parseAdvisories(RECORD);
        for (const trivyignore of ['CVE-2026-1\n', 'CVE-2026-1 exp:2099-01-01\n']) {
            assert.deepEqual(
                findDrift({
                    advisories,
                    allowGhsas: ['GHSA-aaaa-bbbb-cccc'],
                    trivyIds: parseTrivyIgnore(trivyignore),
                    trivyExpiries: parseTrivyExpiries(trivyignore),
                }),
                ['CVE-2026-1 in trivyignore must have exp:2027-01-01 (the record\'s review-by date)']
            );
        }
    });

    it('reports an entry missing from either copy', () => {
        const drift = findDrift({ advisories: parseAdvisories(RECORD), allowGhsas: [], trivyIds: [] });
        assert.deepEqual(drift, [
            'GHSA-aaaa-bbbb-cccc is recorded but missing from allow-ghsas',
            'GHSA-aaaa-bbbb-cccc is recorded but missing from trivyignore',
        ]);
    });

    it('reports copies that list an advisory the record does not', () => {
        const drift = findDrift({
            advisories: [],
            allowGhsas: ['GHSA-xxxx-yyyy-zzzz'],
            trivyIds: ['CVE-2026-9'],
        });
        assert.equal(drift.length, 2);
    });

    it('passes when all three lists are empty', () => {
        assert.deepEqual(
            findDrift({
                advisories: parseAdvisories('# none\n'),
                allowGhsas: parseAllowGhsas('fail-on-severity: high\nallow-ghsas: []\n'),
                trivyIds: parseTrivyIgnore('# none\n'),
            }),
            []
        );
    });

    it('rejects a malformed record line or one without a review date', () => {
        assert.throws(() => parseAdvisories('GHSA-aaaa-bbbb-cccc|pkg'), /bad advisory entry/);
        assert.throws(
            () => parseAdvisories('GHSA-aaaa-bbbb-cccc|-|pkg|why|soon'),
            /without a review-by date/
        );
    });

    it('reads only the allow-ghsas block list from the config', () => {
        const yaml =
            'fail-on-severity: high\nallow-ghsas:\n  - GHSA-aaaa-bbbb-cccc # note\n  - GHSA-dddd-eeee-ffff\ndeny-licenses: []\n';
        assert.deepEqual(parseAllowGhsas(yaml), ['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff']);
    });

    it('strips quotes from allow-ghsas items', () => {
        const yaml = 'allow-ghsas:\n  - "GHSA-aaaa-bbbb-cccc"\n  - \'GHSA-dddd-eeee-ffff\'\n';
        assert.deepEqual(parseAllowGhsas(yaml), ['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff']);
    });

    it('rejects a flow-style allow-ghsas list instead of reading it as empty', () => {
        assert.throws(
            () => parseAllowGhsas('allow-ghsas: [GHSA-aaaa-bbbb-cccc]\n'),
            /block list/
        );
    });
});
