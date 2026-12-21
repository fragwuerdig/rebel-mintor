#!/usr/bin/env node
// Finds BIP39 seed phrases (12+ consecutive English wordlist words on one
// line, in lower, upper or title case) in lines added by Git commits,
// including lines a merge commit adds while resolving conflicts and text
// in files Git would treat as binary (UTF-16, for example). TruffleHog has no detector for them,
// and the faucet's wallet mnemonic is the most valuable secret this repository
// could leak.
//
//   node scan-mnemonics.mjs --range <since-commit> <head-commit> [--exclude file]
//   node scan-mnemonics.mjs --all [--exclude file]
//
// Prints findings as TruffleHog-shaped JSON lines (DetectorName "Mnemonic"),
// so scan-secrets.sh feeds them through the same sanitizer and allowlist.
// A finding carries only commit, file and line, never the words themselves.
// Exit codes: 0 scan finished (findings or not), 2 input or git error.
//
// Limits: a phrase split across lines, or words joined by other separators
// than whitespace, quotes and commas, is not detected.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MIN_WORDS = 12;

// Published test mnemonics that never guard real funds.
const KNOWN_PUBLIC = new Set([
    // Hardhat, Foundry/Anvil and Ganache default
    'test test test test test test test test test test test junk',
    // BIP39 reference test vectors
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art',
]);

const here = dirname(fileURLToPath(import.meta.url));

export function loadWordlist(file = join(here, 'bip39-english.txt')) {
    const words = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (words.length !== 2048) throw new Error(`wordlist has ${words.length} words, expected 2048`);
    return new Set(words);
}

/** Lower-cases a token written in lower, upper or title case; null for mixed case (camelCase identifiers). */
function normalizeWord(token) {
    const lower = token.toLowerCase();
    if (token === lower || token === token.toUpperCase()) return lower;
    if (token[0] === token[0].toUpperCase() && token.slice(1) === lower.slice(1)) return lower;
    return null;
}

/** True when the line holds a run of at least MIN_WORDS wordlist words that is not a known public phrase. */
export function lineHasMnemonic(text, wordlist) {
    const separator = /^[\s"'`,]+$/;
    const isPhrase = (run) => run.length >= MIN_WORDS && !KNOWN_PUBLIC.has(run.join(' '));
    // UTF-16 text shows up with NUL bytes between the characters.
    const clean = text.replaceAll('\0', '');
    let run = [];
    let runEnd = -1;
    for (const match of clean.matchAll(/[A-Za-z]+/g)) {
        const word = normalizeWord(match[0]);
        const listed = word !== null && wordlist.has(word);
        const joined = runEnd >= 0 && separator.test(clean.slice(runEnd, match.index));
        if (!joined || !listed) {
            if (isPhrase(run)) return true;
            run = [];
            runEnd = -1;
        }
        if (listed) {
            run.push(word);
            runEnd = match.index + match[0].length;
        }
    }
    return isPhrase(run);
}

export function parseExcludes(text) {
    return text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => new RegExp(line));
}

/** Walks `git log -p -U0` output and yields {commit, file, line, text} for every added line. */
export function* addedLines(patch) {
    let commit = '';
    let file = null;
    let next = 0;
    let inHeader = false;
    for (const raw of patch.split('\n')) {
        if (raw.startsWith('\0')) {
            commit = raw.slice(1).trim();
            file = null;
            inHeader = false;
        } else if (raw.startsWith('diff --git ')) {
            inHeader = true;
            file = null;
        } else if (inHeader && raw.startsWith('+++ ')) {
            // Git appends a TAB to names that contain spaces.
            const target = raw.slice(4).replace(/\t$/, '');
            file = target === '/dev/null' ? null : target.replace(/^b\//, '');
        } else if (raw.startsWith('@@')) {
            inHeader = false;
            const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
            next = match ? Number(match[1]) : 0;
        } else if (!inHeader && file && raw.startsWith('+')) {
            yield { commit, file, line: next, text: raw.slice(1) };
            next += 1;
        }
    }
}

export function scanPatch(patch, { wordlist, excludes = [] }) {
    const findings = [];
    for (const added of addedLines(patch)) {
        if (excludes.some((re) => re.test(added.file))) continue;
        if (!lineHasMnemonic(added.text, wordlist)) continue;
        findings.push({
            DetectorName: 'Mnemonic',
            DecoderName: 'PLAIN',
            Verified: false,
            SourceMetadata: { Data: { Git: { commit: added.commit, file: added.file, line: added.line } } },
        });
    }
    return findings;
}

// Pinned options so a local Git config cannot change what the pre-push scan
// sees compared with CI: unquoted paths, fixed a/ b/ prefixes, the root
// commit's diff, no textconv, binary-looking files as text, and the lines a
// merge adds on top of its automatic result (--diff-merges=remerge, Git 2.36+).
export const GIT_LOG_ARGS = [
    '-c', 'core.quotePath=false',
    '-c', 'log.showRoot=true',
    'log', '-p', '-U0', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--src-prefix=a/', '--dst-prefix=b/', '--diff-merges=remerge', '--format=%x00%H',
];

function gitLog(revisions, cwd) {
    const result = spawnSync('git', [...GIT_LOG_ARGS, ...revisions, '--'], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error(`git log failed: ${(result.stderr || '').trim()}`);
    return result.stdout;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const args = process.argv.slice(2);
    try {
        let revisions;
        let rest;
        if (args[0] === '--range' && args[1] && args[2]) {
            revisions = [`${args[1]}..${args[2]}`];
            rest = args.slice(3);
        } else if (args[0] === '--all') {
            revisions = ['--all'];
            rest = args.slice(1);
        } else {
            throw new Error('usage: scan-mnemonics.mjs --range <since> <head> | --all [--exclude file]');
        }
        let excludes = [];
        if (rest[0] === '--exclude' && rest[1]) excludes = parseExcludes(readFileSync(rest[1], 'utf8'));
        else if (rest.length) throw new Error(`unexpected arguments: ${rest.join(' ')}`);
        const findings = scanPatch(gitLog(revisions, process.cwd()), { wordlist: loadWordlist(), excludes });
        for (const finding of findings) process.stdout.write(`${JSON.stringify(finding)}\n`);
    } catch (error) {
        console.error(`scan-mnemonics: ${error.message}`);
        process.exit(2);
    }
}
