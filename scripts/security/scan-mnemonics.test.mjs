// Run: npm run test:security
// Phrases are assembled at runtime from the wordlist, so this file never
// contains a literal seed phrase for the repository's own scan to flag.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lineHasMnemonic, loadWordlist, parseExcludes, scanPatch } from './scan-mnemonics.mjs';

const wordlist = loadWordlist();
const words = [...wordlist];
const phrase = (n, offset = 300) => words.slice(offset, offset + n).join(' ');
const repeat = (word, n) => Array(n).fill(word).join(' ');

describe('lineHasMnemonic', () => {
    it('flags 12 and 24 wordlist words separated by spaces', () => {
        assert.equal(lineHasMnemonic(`MNEMONIC="${phrase(12)}"`, wordlist), true);
        assert.equal(lineHasMnemonic(phrase(24), wordlist), true);
    });

    it('flags words written as a quoted, comma-separated array', () => {
        const array = words.slice(500, 512).map((w) => `"${w}"`).join(', ');
        assert.equal(lineHasMnemonic(`const seed = [${array}];`, wordlist), true);
    });

    it('ignores 11 words, or 12 with one outside the wordlist', () => {
        assert.equal(lineHasMnemonic(phrase(11), wordlist), false);
        const broken = words.slice(300, 312);
        broken[6] = 'notabip';
        assert.equal(lineHasMnemonic(broken.join(' '), wordlist), false);
    });

    it('does not join words across other separators or mixed-case identifiers', () => {
        assert.equal(lineHasMnemonic(words.slice(300, 312).join('-'), wordlist), false);
        assert.equal(lineHasMnemonic(words.slice(300, 312).join('. '), wordlist), false);
        const camel = words.slice(300, 312).map((w, i) => (i === 6 ? `${w}X${w}` : w));
        assert.equal(lineHasMnemonic(camel.join(' '), wordlist), false);
    });

    it('flags phrases in upper case, title case or with a capitalised first word', () => {
        assert.equal(lineHasMnemonic(phrase(12).toUpperCase(), wordlist), true);
        const title = words.slice(300, 312).map((w) => w[0].toUpperCase() + w.slice(1));
        assert.equal(lineHasMnemonic(title.join(' '), wordlist), true);
        assert.equal(lineHasMnemonic(title[0] + ' ' + words.slice(301, 312).join(' '), wordlist), true);
    });

    it('flags a phrase stored as UTF-16 text', () => {
        const utf16 = [...phrase(12)].map((c) => `${c}\0`).join('');
        assert.equal(lineHasMnemonic(utf16, wordlist), true);
    });

    it('ignores the published test mnemonics', () => {
        assert.equal(lineHasMnemonic(`${repeat('test', 11)} junk`, wordlist), false);
        assert.equal(lineHasMnemonic(`${repeat('abandon', 11)} about`, wordlist), false);
        assert.equal(lineHasMnemonic(`${repeat('abandon', 23)} art`, wordlist), false);
        assert.equal(lineHasMnemonic(`${repeat('TEST', 11)} JUNK`, wordlist), false);
    });

    it('still flags a published mnemonic with extra words attached', () => {
        assert.equal(lineHasMnemonic(`${repeat('test', 11)} junk ${words[300]}`, wordlist), true);
    });

    it('ignores ordinary prose', () => {
        const prose = 'the worker sends transactions one at a time and releases the slot when a mint fails';
        assert.equal(lineHasMnemonic(prose, wordlist), false);
    });
});

describe('scanPatch', () => {
    const patch = [
        '\0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -0,0 +1,2 @@',
        '+const ok = 1;',
        `+const seed = "${phrase(12)}";`,
        '@@ -10 +11 @@',
        `-const old = "${phrase(12, 900)}";`,
        `+const seed2 = "${phrase(12, 1200)}";`,
        'diff --git a/my file.ts b/my file.ts',
        '--- /dev/null',
        '+++ b/my file.ts\t',
        '@@ -0,0 +1 @@',
        `+${phrase(12, 1500)}`,
        '\0bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        'diff --git a/src/b.ts b/src/b.ts',
        '--- a/src/b.ts',
        '+++ b/src/b.ts',
        '@@ -3,0 +4,2 @@',
        '+++ looks like a header but is content',
        `+${phrase(12, 1600)}`,
        'diff --git a/package-lock.json b/package-lock.json',
        '--- a/package-lock.json',
        '+++ b/package-lock.json',
        '@@ -1 +1 @@',
        `+${phrase(12)}`,
        'diff --git a/gone.ts b/gone.ts',
        '--- a/gone.ts',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        `-${phrase(12)}`,
    ].join('\n');
    const excludes = parseExcludes('# comment\n(^|/)package-lock\\.json$\n');

    it('reports commit, file and the new line number of each added phrase', () => {
        const findings = scanPatch(patch, { wordlist, excludes });
        assert.deepEqual(
            findings.map((f) => f.SourceMetadata.Data.Git),
            [
                { commit: 'a'.repeat(40), file: 'src/a.ts', line: 2 },
                { commit: 'a'.repeat(40), file: 'src/a.ts', line: 11 },
                { commit: 'a'.repeat(40), file: 'my file.ts', line: 1 },
                { commit: 'b'.repeat(40), file: 'src/b.ts', line: 5 },
            ]
        );
    });

    it('never puts the words in a finding', () => {
        const output = JSON.stringify(scanPatch(patch, { wordlist, excludes }));
        assert.equal(output.includes(words[305]), false);
        assert.equal(output.includes(words[1205]), false);
    });

    it('skips excluded paths, removed lines and deleted files', () => {
        const files = scanPatch(patch, { wordlist, excludes }).map((f) => f.SourceMetadata.Data.Git.file);
        assert.equal(files.includes('package-lock.json'), false);
        assert.equal(files.includes('gone.ts'), false);
    });
});

describe('scan-secrets.sh end to end', () => {
    const here = fileURLToPath(new URL('.', import.meta.url));
    let dir;
    const git = (...args) => {
        const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout.trim();
    };
    const commit = (file, content) => {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), content);
        git('add', '.');
        git('commit', '-q', '-m', 'change');
        return git('rev-parse', 'HEAD');
    };
    // Runs a copy of the toolkit inside a temporary repository. TruffleHog
    // runs too when installed; these repositories hold nothing it flags.
    const scan = (args, env = { SCAN_WITHOUT_TRUFFLEHOG: '1' }) =>
        spawnSync('sh', [join(dir, 'scripts/security/scan-secrets.sh'), ...args], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, ...env },
        });
    const assertNoWords = (r) => {
        assert.equal(r.stdout.includes(phrase(2)), false);
        assert.equal(r.stderr.includes(phrase(2)), false);
    };

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'scan-mnemonics-'));
        git('init', '-q', '-b', 'main');
        git('config', 'user.email', 'test@example.invalid');
        git('config', 'user.name', 'test');
        mkdirSync(join(dir, 'scripts/security'), { recursive: true });
        for (const f of [
            'scan-secrets.sh',
            'scan-mnemonics.mjs',
            'sanitize-secrets.mjs',
            'bip39-english.txt',
            'trufflehog-exclude.txt',
        ]) {
            writeFileSync(join(dir, 'scripts/security', f), readFileSync(join(here, f)));
        }
        writeFileSync(join(dir, 'scripts/security/secret-allowlist.txt'), '# empty\n');
        git('add', '.');
        git('commit', '-q', '-m', 'toolkit');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('exits 0 on a clean range and 1 on a range with a phrase, without printing it', () => {
        const base = git('rev-parse', 'HEAD');
        const clean = commit('src/clean.ts', 'export const x = 1;\n');
        let r = scan(['--range', base, clean]);
        assert.equal(r.status, 0, r.stdout + r.stderr);

        const dirty = commit('worker/.dev.vars', `MNEMONIC="${phrase(24)}"\n`);
        r = scan(['--range', clean, dirty]);
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.match(r.stdout, /Mnemonic in worker\/\.dev\.vars:1/);
        assertNoWords(r);

        r = scan(['--all']);
        assert.equal(r.status, 1, r.stdout + r.stderr);
    });

    it('honours the allowlist for a reviewed finding', () => {
        const head = commit('worker/.dev.vars', `MNEMONIC="${phrase(24)}"\n`);
        assert.equal(scan(['--all']).status, 1);
        writeFileSync(join(dir, 'scripts/security/secret-allowlist.txt'), `Mnemonic|worker/.dev.vars|${head.slice(0, 12)}\n`);
        const r = scan(['--all']);
        assert.equal(r.status, 0, r.stdout + r.stderr);
    });

    it('catches a phrase that only a merge commit adds', () => {
        const base = commit('notes.txt', 'one\n');
        git('checkout', '-q', '-b', 'side');
        commit('side.txt', 'side\n');
        git('checkout', '-q', 'main');
        commit('main.txt', 'main\n');
        git('merge', '-q', '--no-ff', '--no-commit', 'side');
        writeFileSync(join(dir, 'notes.txt'), `one\n${phrase(12)}\n`);
        git('add', '.');
        git('commit', '-q', '-m', 'merge side');
        const r = scan(['--range', base, 'HEAD']);
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.match(r.stdout, /Mnemonic in notes\.txt:2/);
        assertNoWords(r);
    });

    it('reports paths with spaces and non-ASCII characters unquoted', () => {
        commit('docs/my s\u00ebed file.txt', `${phrase(12)}\n`);
        const r = scan(['--all']);
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.match(r.stdout, /Mnemonic in docs\/my s\u00ebed file\.txt:1 /);
    });

    it('catches a phrase in a UTF-16 file', () => {
        commit('wallet.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${phrase(12)}\n`, 'utf16le')]));
        const r = scan(['--all']);
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assertNoWords(r);
    });

    it('exits 2 on bad input instead of reporting a clean scan', () => {
        let r = scan([]);
        assert.equal(r.status, 2);
        assert.match(r.stderr, /usage/);
        r = scan(['--range', 'deadbeef', 'HEAD']);
        assert.equal(r.status, 2);
        r = scan(['--all', '--bogus']);
        assert.notEqual(r.status, 0);
    });

    it('exits 2 without TruffleHog unless the seed-phrase-only mode is requested', (t) => {
        if (spawnSync('sh', ['-c', 'command -v trufflehog']).status === 0) {
            t.skip('TruffleHog is installed here; the CI build job runs this case');
            return;
        }
        const r = scan(['--all'], {});
        assert.equal(r.status, 2);
        assert.match(r.stderr, /trufflehog is not installed/);
    });
});

describe('scan-mnemonics.mjs command line', () => {
    const script = fileURLToPath(new URL('./scan-mnemonics.mjs', import.meta.url));
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: tmpdir() });

    it('exits 2 on missing or unknown arguments and outside a Git repository', () => {
        assert.equal(run().status, 2);
        assert.equal(run('--all', '--nope').status, 2);
        assert.equal(run('--range', 'a').status, 2);
        assert.equal(run('--all').status, 2);
    });
});
