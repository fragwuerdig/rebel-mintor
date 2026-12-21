#!/usr/bin/env node
// Deploys the faucet: the Worker (API) and the Pages project (UI).
// Asks for what it does not know yet:
//   - the hostname, stored in worker/.deploy.env (gitignored, so the public
//     repository never names the production domain);
//   - the faucet mnemonic, when the Worker has no MNEMONIC secret yet. It is
//     read without echo, checked against the BIP39 wordlist and checksum, its
//     address is shown for confirmation, and it is uploaded together with the
//     Worker version. It is never printed or kept on disk after the deploy.
//
//   node scripts/deploy.mjs                    # API and UI
//   node scripts/deploy.mjs --backend-only     # API only
//   node scripts/deploy.mjs --reconfigure      # ask for the hostname again
//   node scripts/deploy.mjs --rotate-mnemonic  # replace the MNEMONIC secret
//   node scripts/deploy.mjs --verify-only      # only check that the site answers
//
// FAUCET_HOST in the environment overrides worker/.deploy.env.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const workerDir = join(root, 'worker');
export const DEPLOY_ENV = join(workerDir, '.deploy.env');
const WORDLIST = join(root, 'scripts', 'security', 'bip39-english.txt');
// Same derivation as worker/src/chain.ts.
const HD_PATH = "m/44'/330'/0'/0/0";
const ADDRESS_PREFIX = 'terra';

// ---------- pure helpers (tested in deploy.test.mjs) ----------

/** A lower-case DNS hostname with at least two labels, e.g. faucet.example.com. */
export function isValidHostname(host) {
    if (typeof host !== 'string' || host.length > 253) return false;
    const labels = host.split('.');
    if (labels.length < 2) return false;
    return labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) && !/^\d+$/.test(labels.at(-1));
}

/** Accepts a pasted URL or hostname and returns the bare lower-case hostname. */
export function normalizeHost(input) {
    let host = String(input ?? '').trim().toLowerCase();
    host = host.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
    return host;
}

export function routeFor(host) {
    return `${host}/v1/*`;
}

/** Reads FAUCET_HOST from the .deploy.env text; null when absent or invalid. */
export function parseDeployEnv(text) {
    for (const line of String(text ?? '').split('\n')) {
        const match = /^\s*FAUCET_HOST\s*=\s*"?([^"\s#]*)"?\s*(?:#.*)?$/.exec(line);
        if (match) return isValidHostname(match[1]) ? match[1] : null;
    }
    return null;
}

export function formatDeployEnv(host) {
    return (
        '# Written by scripts/deploy.mjs. Gitignored: the production hostname stays out of the repository.\n' +
        '# Delete this file or run the deploy with --reconfigure to change it.\n' +
        `FAUCET_HOST=${host}\n`
    );
}

export function normalizeMnemonic(input) {
    return String(input ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** BIP39 check: length, wordlist membership and checksum. Returns { ok: true } or { ok: false, reason }. */
export function checkMnemonic(words, wordlist) {
    if (![12, 15, 18, 21, 24].includes(words.length)) {
        return { ok: false, reason: `expected 12, 15, 18, 21 or 24 words, got ${words.length}` };
    }
    const index = new Map(wordlist.map((w, i) => [w, i]));
    const unknown = words.map((w, i) => (index.has(w) ? null : i + 1)).filter((i) => i !== null);
    if (unknown.length > 0) return { ok: false, reason: `word ${unknown.join(', ')} is not in the BIP39 wordlist` };
    const bits = words.map((w) => index.get(w).toString(2).padStart(11, '0')).join('');
    const checksumBits = bits.length / 33;
    const entropyBits = bits.slice(0, bits.length - checksumBits);
    const entropy = Buffer.from(entropyBits.match(/.{8}/g).map((b) => parseInt(b, 2)));
    const hash = createHash('sha256').update(entropy).digest();
    const expected = [...hash].map((b) => b.toString(2).padStart(8, '0')).join('').slice(0, checksumBits);
    if (expected !== bits.slice(-checksumBits)) return { ok: false, reason: 'checksum mismatch (a word is probably mistyped)' };
    return { ok: true };
}

export function loadWordlist(file = WORDLIST) {
    const words = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (words.length !== 2048) throw new Error(`wordlist has ${words.length} words, expected 2048`);
    return words;
}

// ---------- terminal and process helpers ----------

function ask(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => rl.question(question, (answer) => (rl.close(), resolve(answer))));
}

/** Reads a line without echoing it. */
function askHidden(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (s) => {
        if (!muted) rl.output.write(s);
    };
    return new Promise((resolve) => {
        rl.question(question, (answer) => {
            rl.close();
            process.stdout.write('\n');
            resolve(answer);
        });
        muted = true;
    });
}

async function confirm(question, defaultYes = false) {
    const answer = (await ask(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
    return answer === '' ? defaultYes : answer === 'y' || answer === 'yes';
}

function run(cmd, args, { cwd = root, capture = false } = {}) {
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const wrangler = (args, opts) => run('npx', ['wrangler', ...args], { cwd: workerDir, ...opts });

function fail(message) {
    console.error(`\ndeploy: ${message}`);
    process.exit(1);
}

function requireTty(what) {
    if (!process.stdin.isTTY) fail(`${what} is needed, but stdin is not a terminal. Run the deploy interactively.`);
}

// ---------- steps ----------

async function preflight() {
    const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true }).stdout.trim();
    const dirty = run('git', ['status', '--porcelain'], { capture: true }).stdout.trim() !== '';
    const problems = [];
    if (branch !== 'main') problems.push(`you are on branch '${branch}', not main`);
    if (dirty) problems.push('the working tree has uncommitted changes');
    if (problems.length === 0) return;
    console.log(`Warning: ${problems.join(' and ')}. Production should run what main has.`);
    requireTty('Confirmation');
    if (!(await confirm('Deploy anyway?'))) fail('aborted.');
}

function ensureLogin() {
    if (wrangler(['whoami'], { capture: true }).status === 0) return;
    console.log('Not logged in to Cloudflare. Starting `wrangler login`...');
    if (wrangler(['login']).status !== 0) fail('Cloudflare login failed.');
}

export async function resolveHost({ reconfigure }) {
    const fromEnv = process.env.FAUCET_HOST && normalizeHost(process.env.FAUCET_HOST);
    if (fromEnv) {
        if (!isValidHostname(fromEnv)) fail(`FAUCET_HOST '${process.env.FAUCET_HOST}' is not a valid hostname.`);
        return fromEnv;
    }
    if (!reconfigure && existsSync(DEPLOY_ENV)) {
        const saved = parseDeployEnv(readFileSync(DEPLOY_ENV, 'utf8'));
        if (saved) return saved;
        console.log(`${DEPLOY_ENV} has no valid FAUCET_HOST; asking again.`);
    }
    requireTty('The faucet hostname');
    console.log('\nThe faucet runs on one hostname: the UI at /, the API at /v1/*.');
    console.log('Its zone must be in your Cloudflare account (e.g. faucet.example.com in example.com).');
    for (;;) {
        const host = normalizeHost(await ask('Faucet hostname: '));
        if (!isValidHostname(host)) {
            console.log(`'${host}' is not a valid hostname. Example: faucet.example.com`);
            continue;
        }
        if (!(await confirm(`Use ${host} (API route ${routeFor(host)})?`, true))) continue;
        writeFileSync(DEPLOY_ENV, formatDeployEnv(host));
        console.log(`Saved to worker/.deploy.env.`);
        return host;
    }
}

function hasMnemonicSecret() {
    const r = wrangler(['secret', 'list', '--format', 'json'], { capture: true });
    if (r.status !== 0) return false; // typically: the Worker does not exist yet
    try {
        return JSON.parse(r.stdout).some((s) => s.name === 'MNEMONIC');
    } catch {
        return false;
    }
}

async function deriveAddress(words) {
    try {
        const req = createRequire(join(workerDir, 'package.json'));
        const signing = await import(pathToFileURL(req.resolve('@cosmjs/proto-signing')).href);
        const crypto = await import(pathToFileURL(req.resolve('@cosmjs/crypto')).href);
        const wallet = await signing.DirectSecp256k1HdWallet.fromMnemonic(words.join(' '), {
            prefix: ADDRESS_PREFIX,
            hdPaths: [crypto.stringToPath(HD_PATH)],
        });
        const [account] = await wallet.getAccounts();
        return account.address;
    } catch {
        return null;
    }
}

/** Asks for the mnemonic until it is valid and confirmed; returns the words. */
export async function askMnemonic() {
    requireTty('The faucet mnemonic');
    const wordlist = loadWordlist();
    console.log('\nThe Worker needs the faucet wallet mnemonic (MNEMONIC secret).');
    console.log('Input is hidden. It goes only to Cloudflare, never to the repository or the log.');
    for (;;) {
        const words = normalizeMnemonic(await askHidden('Mnemonic: '));
        const check = checkMnemonic(words, wordlist);
        if (!check.ok) {
            console.log(`Not a valid mnemonic: ${check.reason}. Try again.`);
            continue;
        }
        const address = await deriveAddress(words);
        if (address) console.log(`This mnemonic controls ${address} (${HD_PATH}).`);
        else console.log('Could not derive the address (run npm ci first); the BIP39 checksum is valid.');
        if (await confirm('Is this the funded faucet wallet?')) return words;
    }
}

function deployWorker(host, words) {
    const args = ['deploy', '--route', routeFor(host)];
    let secretDir = null;
    const cleanup = () => {
        if (secretDir) rmSync(secretDir, { recursive: true, force: true });
        secretDir = null;
    };
    const onSignal = () => {
        cleanup();
        process.exit(130);
    };
    if (words) {
        // Uploaded with the Worker version, so it never runs without the secret.
        secretDir = mkdtempSync(join(tmpdir(), 'faucet-deploy-'));
        const file = join(secretDir, 'secrets.json');
        writeFileSync(file, JSON.stringify({ MNEMONIC: words.join(' ') }), { mode: 0o600 });
        args.push('--secrets-file', file);
        process.once('SIGINT', onSignal);
    }
    try {
        console.log(`\nDeploying the API to ${routeFor(host)}...`);
        if (wrangler(args).status !== 0) fail('Worker deploy failed.');
    } finally {
        cleanup();
        process.removeListener('SIGINT', onSignal);
    }
}

function deployUi() {
    console.log('\nDeploying the UI (Pages project rebel-mintor-ui)...');
    if (run('npm', ['run', 'deploy', '-w', 'ui']).status !== 0) fail('UI deploy failed.');
}

async function probe(url) {
    try {
        const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
        return { status: r.status, type: r.headers.get('content-type') ?? '' };
    } catch (e) {
        return { error: e.cause?.code ?? e.name ?? 'error' };
    }
}

async function verify(host, { backendOnly }) {
    console.log(`\nChecking https://${host} ...`);
    const api = await probe(`https://${host}/v1/tx/${'0'.repeat(64)}`);
    const apiOk = !api.error && api.type.startsWith('application/json');
    console.log(`  API  /v1/tx/...  ${apiOk ? 'OK' : 'NOT OK'} (${api.error ?? `${api.status} ${api.type}`})`);
    let uiOk = true;
    if (!backendOnly) {
        const ui = await probe(`https://${host}/`);
        uiOk = !ui.error && ui.status === 200 && ui.type.startsWith('text/html');
        console.log(`  UI   /           ${uiOk ? 'OK' : 'NOT OK'} (${ui.error ?? `${ui.status} ${ui.type}`})`);
    }
    if (apiOk && uiOk) {
        console.log('\nThe faucet answers on both paths.');
        return;
    }
    console.log('\nThe deploy finished, but the site does not answer as expected yet. On a first deploy:');
    console.log(`  - Cloudflare dashboard -> Workers & Pages -> rebel-mintor-ui -> Custom domains: add ${host}.`);
    console.log('    That creates the DNS record; the Worker route /v1/* then takes over the API path.');
    console.log(`  - If /v1 returns the UI (text/html), the Worker route ${routeFor(host)} is not active.`);
    console.log('Then check again with: npm run deploy:verify');
}

async function main() {
    const flags = new Set(process.argv.slice(2));
    const known = ['--backend-only', '--reconfigure', '--rotate-mnemonic', '--verify-only'];
    const unknown = [...flags].filter((f) => !known.includes(f));
    if (unknown.length) fail(`unknown option ${unknown.join(' ')}. Options: ${known.join(' ')}`);
    const backendOnly = flags.has('--backend-only');

    if (flags.has('--verify-only')) {
        const host = await resolveHost({ reconfigure: false });
        await verify(host, { backendOnly });
        return;
    }

    await preflight();
    ensureLogin();
    const host = await resolveHost({ reconfigure: flags.has('--reconfigure') });

    let words = null;
    if (flags.has('--rotate-mnemonic') || !hasMnemonicSecret()) words = await askMnemonic();
    else console.log('MNEMONIC secret is already set on the Worker (use --rotate-mnemonic to replace it).');

    deployWorker(host, words);
    words = null;
    if (!backendOnly) deployUi();
    await verify(host, { backendOnly });
}

const isMain = (() => {
    try {
        return fileURLToPath(import.meta.url) === process.argv[1] || import.meta.url === pathToFileURL(process.argv[1]).href;
    } catch {
        return false;
    }
})();
if (isMain) await main();
