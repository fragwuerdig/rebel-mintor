// Run: npm run test:security
// Phrases are assembled at runtime from the wordlist, so this file never
// contains a literal seed phrase for the repository's own scan to flag.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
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

    it('does not join words across other separators or capitalised words', () => {
        assert.equal(lineHasMnemonic(words.slice(300, 312).join('-'), wordlist), false);
        assert.equal(lineHasMnemonic(words.slice(300, 312).join('. '), wordlist), false);
        const capitalised = words.slice(300, 312).map((w, i) => (i === 6 ? w.toUpperCase() : w));
        assert.equal(lineHasMnemonic(capitalised.join(' '), wordlist), false);
    });

    it('ignores the published test mnemonics', () => {
        assert.equal(lineHasMnemonic(`${repeat('test', 11)} junk`, wordlist), false);
        assert.equal(lineHasMnemonic(`${repeat('abandon', 11)} about`, wordlist), false);
        assert.equal(lineHasMnemonic(`${repeat('abandon', 23)} art`, wordlist), false);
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

describe('scan-secrets.sh with a planted seed phrase', () => {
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
        git('commit', '-q', '-m', `add ${file}`);
        return git('rev-parse', 'HEAD');
    };
    // Runs a copy of the toolkit inside the temporary repository. TruffleHog
    // runs too when installed; the temporary repository holds nothing it flags.
    const scan = (...args) =>
        spawnSync('sh', [join(dir, 'scripts/security/scan-secrets.sh'), ...args], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, SCAN_WITHOUT_TRUFFLEHOG: '1' },
        });

    before(() => {
        dir = mkdtempSync(join(tmpdir(), 'scan-mnemonics-'));
        git('init', '-q');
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
    after(() => rmSync(dir, { recursive: true, force: true }));

    it('exits 0 on a clean range and 1 on a range with a phrase, without printing it', () => {
        const base = git('rev-parse', 'HEAD');
        const clean = commit('src/clean.ts', 'export const x = 1;\n');
        let r = scan('--range', base, clean);
        assert.equal(r.status, 0, r.stdout + r.stderr);

        const dirty = commit('worker/.dev.vars', `MNEMONIC="${phrase(24)}"\n`);
        r = scan('--range', clean, dirty);
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.match(r.stdout, /Mnemonic in worker\/\.dev\.vars:1/);
        assert.equal(r.stdout.includes(phrase(2)), false);
        assert.equal(r.stderr.includes(phrase(2)), false);

        r = scan('--all');
        assert.equal(r.status, 1, r.stdout + r.stderr);
    });

    it('honours the allowlist for a reviewed finding', () => {
        const head = git('rev-parse', 'HEAD');
        writeFileSync(join(dir, 'scripts/security/secret-allowlist.txt'), `Mnemonic|worker/.dev.vars|${head.slice(0, 12)}\n`);
        const r = scan('--all');
        assert.equal(r.status, 0, r.stdout + r.stderr);
    });
});
