// Run: npm run test:security
// Proves that lint still fails on known violations. A config edit can silently
// disable rules: during the Oxlint migration a plugin setting turned off every
// type-aware rule, and `"typeAware": false` would do the same, while lint kept
// passing. A passing lint run cannot tell that apart from clean code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const oxlint = join(root, 'node_modules', '.bin', 'oxlint');

const CANARIES = [
    {
        workspace: 'worker',
        file: 'src/__lint_canary.ts',
        rule: /no-floating-promises/,
        source: 'async function work(): Promise<void> {}\nexport function start(): void {\n  work();\n}\n',
    },
    {
        workspace: 'ui',
        file: 'src/__lint_canary.tsx',
        rule: /rules-of-hooks/,
        source:
            "import { useState } from 'react';\n" +
            'export function Canary({ on }: { on: boolean }) {\n' +
            '  if (on) {\n    useState(0);\n  }\n  return null;\n}\n',
    },
    {
        workspace: 'ui',
        file: 'src/__lint_canary_unused.ts',
        rule: /Unused .*disable directive/,
        source: '// oxlint-disable-next-line no-debugger\nexport const canary = 1;\n',
    },
];

describe('lint canaries', () => {
    for (const canary of CANARIES) {
        it(`${canary.workspace} lint fails on ${canary.rule}`, (t) => {
            if (!existsSync(oxlint)) {
                t.skip('oxlint is not installed (run npm ci)');
                return;
            }
            const cwd = join(root, canary.workspace);
            const file = join(cwd, canary.file);
            writeFileSync(file, canary.source);
            try {
                const r = spawnSync(oxlint, [], { cwd, encoding: 'utf8' });
                const output = r.stdout + r.stderr;
                assert.notEqual(r.status, 0, `lint passed despite the canary:\n${output}`);
                assert.match(output, canary.rule);
            } finally {
                rmSync(file, { force: true });
            }
        });
    }
});
