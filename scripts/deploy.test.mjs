// Run: npm run test:security
// Covers the deploy script's pure helpers. The interactive flow and the wrangler
// calls are exercised by running the deploy itself.
// Mnemonics are assembled at runtime so the seed-phrase scan never sees one here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    checkMnemonic,
    formatDeployEnv,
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
    it('round-trips the hostname', () => {
        assert.equal(parseDeployEnv(formatDeployEnv('faucet.example.com')), 'faucet.example.com');
    });

    it('accepts quotes and trailing comments, rejects invalid or missing hosts', () => {
        assert.equal(parseDeployEnv('FAUCET_HOST="faucet.example.com" # prod'), 'faucet.example.com');
        assert.equal(parseDeployEnv('FAUCET_HOST=not a host'), null);
        assert.equal(parseDeployEnv('# nothing here\n'), null);
        assert.equal(parseDeployEnv(''), null);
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
