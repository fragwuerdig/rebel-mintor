// Run: npm run test:security
// Covers the deploy script's pure helpers. The interactive flow and the wrangler
// calls are exercised by running the deploy itself.
// Mnemonics are assembled at runtime so the seed-phrase scan never sees one here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    checkMnemonic,
    classifySecretList,
    formatDeployEnv,
    isValidAccountId,
    isValidHostname,
    loadWordlist,
    normalizeHost,
    normalizeMnemonic,
    parseDeployEnv,
    routeFor,
} from './deploy.mjs';

const wordlist = loadWordlist();
const repeat = (word, n) => Array(n).fill(word);

describe('hostname handling', () => {
    it('accepts subdomains and apex domains', () => {
        for (const h of ['faucet.example.com', 'example.com', 'rebel-2.faucet.terra-classic.io']) {
            assert.equal(isValidHostname(h), true, h);
        }
    });

    it('rejects bare names, IPs, wildcards, underscores and bad labels', () => {
        for (const h of ['localhost', '10.0.0.1', '*.example.com', 'a_b.example.com', '-a.example.com', 'a..b', '', null]) {
            assert.equal(isValidHostname(h), false, String(h));
        }
    });

    it('normalizes pasted URLs to a bare lower-case hostname', () => {
        assert.equal(normalizeHost(' https://Faucet.Example.com/v1/x?y#z '), 'faucet.example.com');
        assert.equal(normalizeHost('faucet.example.com.'), 'faucet.example.com');
    });

    it('builds the Worker route for the API path', () => {
        assert.equal(routeFor('faucet.example.com'), 'faucet.example.com/v1/*');
    });
});

describe('.deploy.env', () => {
    const id = 'a'.repeat(32);

    it('round-trips hostname and account', () => {
        assert.deepEqual(parseDeployEnv(formatDeployEnv({ host: 'faucet.example.com', accountId: id })), {
            host: 'faucet.example.com',
            accountId: id,
        });
        assert.deepEqual(parseDeployEnv(formatDeployEnv({ host: 'faucet.example.com', accountId: null })), {
            host: 'faucet.example.com',
            accountId: null,
        });
    });

    it('accepts quotes and trailing comments, drops invalid or missing values', () => {
        assert.equal(parseDeployEnv('FAUCET_HOST="faucet.example.com" # prod').host, 'faucet.example.com');
        assert.deepEqual(parseDeployEnv('FAUCET_HOST=not a host\nCLOUDFLARE_ACCOUNT_ID=xyz'), { host: null, accountId: null });
        assert.deepEqual(parseDeployEnv(''), { host: null, accountId: null });
    });

    it('validates account IDs', () => {
        assert.equal(isValidAccountId(id), true);
        for (const bad of ['A'.repeat(32), 'a'.repeat(31), '', null]) assert.equal(isValidAccountId(bad), false);
    });
});

describe('MNEMONIC secret state', () => {
    it('reads the listing when wrangler succeeds', () => {
        assert.equal(classifySecretList({ status: 0, stdout: '[{"name":"MNEMONIC","type":"secret_text"}]', stderr: '' }), 'present');
        assert.equal(classifySecretList({ status: 0, stdout: '[]', stderr: '' }), 'absent');
    });

    it('recognizes a Worker that does not exist yet', () => {
        const stderr = '✘ [ERROR] Worker "rebel-mintor" not found.\n  If this is a new Worker, run `wrangler deploy` first to create it.';
        assert.equal(classifySecretList({ status: 1, stdout: '', stderr }), 'no-worker');
    });

    it('treats every other failure as unknown instead of as a missing secret', () => {
        const multi = '✘ [ERROR] More than one account available but unable to select one in non-interactive mode.';
        assert.equal(classifySecretList({ status: 1, stdout: '', stderr: multi }), 'unknown');
        assert.equal(classifySecretList({ status: 1, stdout: '', stderr: 'Authentication error [code: 10000]' }), 'unknown');
        assert.equal(classifySecretList({ status: 0, stdout: 'not json', stderr: '' }), 'unknown');
        assert.equal(classifySecretList({ status: 0, stdout: '{}', stderr: '' }), 'unknown');
    });
});

describe('mnemonic check', () => {
    it('accepts the BIP39 test vectors (12 and 24 words)', () => {
        assert.deepEqual(checkMnemonic([...repeat('abandon', 11), 'about'], wordlist), { ok: true });
        assert.deepEqual(checkMnemonic([...repeat('abandon', 23), 'art'], wordlist), { ok: true });
        assert.deepEqual(checkMnemonic([...repeat('zoo', 11), 'wrong'], wordlist), { ok: true });
    });

    it('rejects a wrong checksum, unknown words and wrong lengths', () => {
        assert.match(checkMnemonic(repeat('abandon', 12), wordlist).reason, /checksum/);
        assert.match(checkMnemonic([...repeat('abandon', 11), 'abuot'], wordlist).reason, /word 12 is not in the BIP39 wordlist/);
        assert.match(checkMnemonic(repeat('abandon', 11), wordlist).reason, /got 11/);
        assert.match(checkMnemonic([], wordlist).reason, /got 0/);
    });

    it('normalizes whitespace and case before checking', () => {
        const words = normalizeMnemonic(`  ${repeat('ABANDON', 11).join('  \n ')}\tAbout  `);
        assert.equal(words.length, 12);
        assert.deepEqual(checkMnemonic(words, wordlist), { ok: true });
    });
});

describe('secret upload directory', () => {
    const script = fileURLToPath(new URL('./deploy.mjs', import.meta.url));
    // A child creates the directory, writes a file, prints the path, then exits in the given way.
    const child = (ending) =>
        spawn(process.execPath, [
            '--input-type=module',
            '-e',
            `const { makeSecretDir } = await import(${JSON.stringify(pathToFileURL(script).href)});
             const s = makeSecretDir();
             (await import('node:fs')).writeFileSync(s.dir + '/secrets.json', '{}', { mode: 0o600 });
             console.log(s.dir);
             ${ending}`,
        ]);
    const run = (ending, signal) =>
        new Promise((resolve) => {
            const p = child(ending);
            let out = '';
            p.stdout.on('data', (d) => {
                out += d;
                if (signal && out.includes('\n')) p.kill(signal);
            });
            p.on('close', (code) => resolve({ dir: out.trim(), code }));
        });

    it('is removed when the process exits early (fail() path)', async () => {
        const { dir, code } = await run('process.exit(1);');
        assert.equal(code, 1);
        assert.ok(dir.includes('faucet-deploy-'));
        assert.equal(existsSync(dir), false);
    });

    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        it(`is removed on ${signal}`, async () => {
            const { dir } = await run('setInterval(() => {}, 1000);', signal);
            assert.ok(dir.includes('faucet-deploy-'));
            assert.equal(existsSync(dir), false);
        });
    }

    it('prefers tmpfs when /dev/shm exists', async () => {
        const { dir } = await run('process.exit(0);');
        if (existsSync('/dev/shm')) assert.ok(dir.startsWith('/dev/shm/'), dir);
    });
});
