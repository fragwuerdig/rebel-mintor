// Ported from swap-frontend (vitest) to node:test. Run: npm run test:security
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assess, check, fetchRelease, parseMajor } from './node-eol.mjs';

const TODAY = new Date('2026-12-02T12:00:00Z');
const release = (eolFrom) => ({ eolFrom, latest: { name: '22.23.5' } });
const files = (nvmrc) => (file) => {
    if (file.endsWith('.nvmrc') && nvmrc !== undefined) return nvmrc;
    throw new Error('ENOENT');
};

describe('node-eol', () => {
    it('warns for Node 22 on 2026-12-02, five months before its 2027-04-30 end-of-life', async () => {
        const result = await check({
            root: '/repo',
            today: TODAY,
            read: files('22\n'),
            fetchRelease: async () => release('2027-04-30'),
        });

        assert.equal(result.status, 'ok');
        assert.equal(result.findings.length, 1);
        assert.partialDeepStrictEqual(result.findings[0], {
            major: 22,
            eolFrom: '2027-04-30',
            isEol: false,
            daysLeft: 149,
        });
        assert.deepEqual(result.warnings, []);
    });

    it('stays quiet when end-of-life is more than 180 days away', () => {
        assert.equal(assess(24, release('2028-04-30'), TODAY), null);
    });

    it('reports a past end-of-life date as end-of-life', () => {
        const finding = assess(20, release('2026-04-30'), TODAY);

        assert.equal(finding.isEol, true);
        assert.match(finding.message, /reached end-of-life/);
    });

    it('warns when .nvmrc is missing or holds no major', async () => {
        for (const read of [files(undefined), files('lts/jod')]) {
            const result = await check({
                root: '/repo',
                today: TODAY,
                read,
                fetchRelease: async () => assert.fail('must not fetch without a major'),
            });
            assert.deepEqual(result.majors, []);
            assert.deepEqual(result.warnings, ['No Node.js major found in .nvmrc.']);
        }
    });

    it('marks the run unavailable and still exits cleanly when the API fails', async () => {
        const result = await check({
            root: '/repo',
            today: TODAY,
            read: files('22'),
            fetchRelease: async () => {
                throw new Error('HTTP 503');
            },
        });

        assert.equal(result.status, 'unavailable');
        assert.deepEqual(result.findings, []);
        assert.equal(result.warnings.length, 1);
        assert.match(result.warnings[0], /HTTP 503/);
    });

    it('parses full versions and a v prefix to the major', () => {
        assert.equal(parseMajor('22.11.0'), 22);
        assert.equal(parseMajor('v22'), 22);
        assert.equal(parseMajor(' 22 \n'), 22);
        assert.equal(parseMajor('lts/jod'), null);
    });

    it('rejects a successful response without release data', async () => {
        const fakeFetch = async () => ({ ok: true, json: async () => ({ schema_version: '2' }) });

        await assert.rejects(fetchRelease(22, fakeFetch), /unexpected response shape/);
    });
});
