#!/usr/bin/env node
// Deploys the faucet: the Worker (API) and the Pages project (UI).
// Asks for what it does not know yet:
//   - the Cloudflare account (only when the login has several) and the faucet
//     hostname, both stored in worker/.deploy.env (gitignored, so the public
//     repository never names them);
//   - the faucet mnemonic, when the Worker does not exist yet or with
//     --rotate-mnemonic. It is read without echo, checked against the BIP39
//     wordlist and checksum, its address is shown for confirmation, and it is
//     uploaded together with the Worker version. It is never printed; the
//     upload file lives on tmpfs where available and is removed on every exit.
//
//   node scripts/deploy.mjs                    # API and UI
//   node scripts/deploy.mjs --backend-only     # API only
//   node scripts/deploy.mjs --reconfigure      # ask for account and hostname again
//   node scripts/deploy.mjs --rotate-mnemonic  # replace the MNEMONIC secret
//   node scripts/deploy.mjs --verify-only      # only check that the site answers
//
// FAUCET_HOST and CLOUDFLARE_ACCOUNT_ID in the environment override worker/.deploy.env.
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

/** A Cloudflare account ID: 32 lower-case hex characters. */
export function isValidAccountId(id) {
    return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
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

/** Reads FAUCET_HOST and CLOUDFLARE_ACCOUNT_ID from .deploy.env text; invalid or absent values are null. */
export function parseDeployEnv(text) {
    const values = {};
    for (const line of String(text ?? '').split('\n')) {
        const match = /^\s*([A-Z_]+)\s*=\s*"?([^"\s#]*)"?\s*(?:#.*)?$/.exec(line);
        if (match) values[match[1]] = match[2];
    }
    return {
        host: isValidHostname(values.FAUCET_HOST) ? values.FAUCET_HOST : null,
        accountId: isValidAccountId(values.CLOUDFLARE_ACCOUNT_ID) ? values.CLOUDFLARE_ACCOUNT_ID : null,
    };
}

export function formatDeployEnv({ host, accountId }) {
    return (
        '# Written by scripts/deploy.mjs. Gitignored: the production hostname and account stay out of the repository.\n' +
        '# Delete this file or run the deploy with --reconfigure to change them.\n' +
        (accountId ? `CLOUDFLARE_ACCOUNT_ID=${accountId}\n` : '') +
        `FAUCET_HOST=${host}\n`
    );
}

/**
 * Interprets `wrangler secret list --format json`: 'present' or 'absent' when the
 * listing worked, 'no-worker' when the Worker does not exist yet, 'unknown' otherwise.
 */
export function classifySecretList({ status, stdout, stderr }) {
    if (status === 0) {
        try {
            const list = JSON.parse(stdout);
            if (Array.isArray(list)) return list.some((s) => s?.name === 'MNEMONIC') ? 'present' : 'absent';
        } catch {
            return 'unknown';
        }
        return 'unknown';
    }
    const text = `${stdout}\n${stderr}`;
    if (/Worker "[^"]*" not found|\[code: 10007\]|workers?\.api\.error\.script_not_found/i.test(text)) {
        return 'no-worker';
    }
    return 'unknown';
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

// Set once the account is known, so every wrangler call targets the same account.
let accountEnv = {};

function run(cmd, args, { cwd = root, capture = false } = {}) {
    const r = spawnSync(cmd, args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ...accountEnv },
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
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

function readDeployEnv() {
    return existsSync(DEPLOY_ENV) ? parseDeployEnv(readFileSync(DEPLOY_ENV, 'utf8')) : { host: null, accountId: null };
}

function saveDeployEnv(values) {
    writeFileSync(DEPLOY_ENV, formatDeployEnv(values));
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

function whoami() {
    const r = wrangler(['whoami', '--json'], { capture: true });
    if (r.status !== 0) return null;
    try {
        return JSON.parse(r.stdout);
    } catch {
        return null;
    }
}

function ensureLogin() {
    let me = whoami();
    if (me?.loggedIn) return me;
    console.log('Not logged in to Cloudflare. Starting `wrangler login`...');
    if (wrangler(['login']).status !== 0) fail('Cloudflare login failed.');
    me = whoami();
    if (!me?.loggedIn) fail('still not logged in to Cloudflare.');
    return me;
}

/** Picks the Cloudflare account: environment, saved choice, the only one, or asks. */
async function resolveAccount(me, { reconfigure }) {
    const accounts = (me.accounts ?? []).filter((a) => isValidAccountId(a.id));
    const known = (id) => accounts.some((a) => a.id === id);
    const fromEnv = process.env.CLOUDFLARE_ACCOUNT_ID;
    if (fromEnv) {
        if (!known(fromEnv)) fail('CLOUDFLARE_ACCOUNT_ID is not one of the accounts this login can use.');
        return fromEnv;
    }
    if (accounts.length === 0) fail('this Cloudflare login has no accounts.');
    const saved = readDeployEnv().accountId;
    if (!reconfigure && saved && known(saved)) return saved;
    if (accounts.length === 1) return accounts[0].id;
    requireTty('The Cloudflare account');
    console.log('\nThis login can use several Cloudflare accounts. Which one holds the faucet?');
    accounts.forEach((a, i) => console.log(`  ${i + 1}) ${a.name}`));
    for (;;) {
        const n = Number((await ask(`Account [1-${accounts.length}]: `)).trim());
        if (Number.isInteger(n) && n >= 1 && n <= accounts.length) return accounts[n - 1].id;
    }
}

export async function resolveHost({ reconfigure }) {
    const fromEnv = process.env.FAUCET_HOST && normalizeHost(process.env.FAUCET_HOST);
    if (fromEnv) {
        if (!isValidHostname(fromEnv)) fail(`FAUCET_HOST '${process.env.FAUCET_HOST}' is not a valid hostname.`);
        console.log(`Using FAUCET_HOST from the environment: ${fromEnv}`);
        return fromEnv;
    }
    const saved = readDeployEnv().host;
    if (!reconfigure && saved) return saved;
    requireTty('The faucet hostname');
    console.log('\nThe faucet runs on one hostname: the UI at /, the API at /v1/*.');
    console.log('Its zone must be in the chosen Cloudflare account (e.g. faucet.example.com in example.com).');
    for (;;) {
        const host = normalizeHost(await ask('Faucet hostname: '));
        if (!isValidHostname(host)) {
            console.log(`'${host}' is not a valid hostname. Example: faucet.example.com`);
            continue;
        }
        if (await confirm(`Use ${host} (API route ${routeFor(host)})?`, true)) return host;
    }
}

/** 'present', 'no-worker' or 'absent'; aborts when the state cannot be determined. */
function mnemonicSecretState() {
    const state = classifySecretList(wrangler(['secret', 'list', '--format', 'json'], { capture: true }));
    if (state === 'unknown') {
        fail(
            'could not determine whether the Worker has its MNEMONIC secret (wrangler secret list failed). ' +
                'Check the login and account, or pass --rotate-mnemonic to set it deliberately.'
        );
    }
    return state;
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
export async function askMnemonic(reason) {
    requireTty('The faucet mnemonic');
    const wordlist = loadWordlist();
    console.log(`\n${reason}`);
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

/** Temp dir for the secret upload: tmpfs (RAM) when available, removed on every exit path. */
export function makeSecretDir() {
    const base = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
    const dir = mkdtempSync(join(base, 'faucet-deploy-'));
    const cleanup = () => rmSync(dir, { recursive: true, force: true });
    const onSignal = (signal) => {
        cleanup();
        process.exit(signal === 'SIGINT' ? 130 : 143);
    };
    process.on('exit', cleanup);
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, onSignal);
    return {
        dir,
        dispose() {
            cleanup();
            process.removeListener('exit', cleanup);
            for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(s, onSignal);
        },
    };
}

function deployWorker(host, words) {
    const args = ['deploy', '--route', routeFor(host)];
    let secret = null;
    let status;
    try {
        if (words) {
            // Uploaded with the Worker version, so it never runs without the secret.
            secret = makeSecretDir();
            const file = join(secret.dir, 'secrets.json');
            writeFileSync(file, JSON.stringify({ MNEMONIC: words.join(' ') }), { mode: 0o600 });
            args.push('--secrets-file', file);
        }
        console.log(`\nDeploying the API to ${routeFor(host)}...`);
        status = wrangler(args).status;
    } finally {
        secret?.dispose();
    }
    if (status !== 0) fail('Worker deploy failed.');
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
    const reconfigure = flags.has('--reconfigure');

    if (flags.has('--verify-only')) {
        const host = process.env.FAUCET_HOST ? normalizeHost(process.env.FAUCET_HOST) : readDeployEnv().host;
        if (!host || !isValidHostname(host)) fail('no hostname yet: run npm run deploy first, or set FAUCET_HOST.');
        await verify(host, { backendOnly });
        return;
    }

    await preflight();
    const me = ensureLogin();
    const accountId = await resolveAccount(me, { reconfigure });
    accountEnv = { CLOUDFLARE_ACCOUNT_ID: accountId };
    const host = await resolveHost({ reconfigure });
    if (!process.env.FAUCET_HOST && !process.env.CLOUDFLARE_ACCOUNT_ID) {
        const saved = readDeployEnv();
        if (saved.host !== host || saved.accountId !== accountId) {
            saveDeployEnv({ host, accountId });
            console.log('Saved account and hostname to worker/.deploy.env.');
        }
    }

    let words = null;
    if (flags.has('--rotate-mnemonic')) {
        words = await askMnemonic('Replacing the faucet wallet mnemonic (MNEMONIC secret).');
    } else {
        const state = mnemonicSecretState();
        if (state === 'present') {
            console.log('MNEMONIC secret is already set on the Worker (use --rotate-mnemonic to replace it).');
        } else {
            const why = state === 'no-worker' ? 'First deploy: the Worker does not exist yet.' : 'The Worker has no MNEMONIC secret.';
            words = await askMnemonic(`${why} It needs the faucet wallet mnemonic.`);
        }
    }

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
