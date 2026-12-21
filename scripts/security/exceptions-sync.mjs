#!/usr/bin/env node
// Keeps the reviewed advisory exceptions in one place. The record is
// scripts/security/unfixable-advisories.txt; dependency-review's allow-ghsas
// list and Trivy's ignore file are hand-maintained copies. This module parses
// all three and reports any drift. Run through exceptions-sync.test.mjs.
import { readFileSync } from 'node:fs';

/** `GHSA|CVE or -|package|reason|review-by` lines → [{ghsa, cve, reviewBy}] */
export function parseAdvisories(text) {
    const entries = [];
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = line.split('|').map((part) => part.trim());
        if (parts.length !== 5 || !/^GHSA(-[a-z0-9]{4}){3}$/.test(parts[0])) {
            throw new Error(`bad advisory entry: ${line}`);
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(parts[4])) {
            throw new Error(`advisory entry without a review-by date: ${line}`);
        }
        entries.push({
            ghsa: parts[0],
            cve: parts[1] === '-' ? null : parts[1],
            reviewBy: parts[4],
        });
    }
    return entries;
}

const unquote = (value) => value.replace(/^(['"])(.*)\1$/, '$2');

/**
 * The `allow-ghsas:` block list of the dependency-review config. Only the
 * block style (or an empty `[]`) is supported; any other inline value throws,
 * so a flow-style list can never parse as empty and pass the sync check.
 */
export function parseAllowGhsas(yaml) {
    const ids = [];
    let inList = false;
    for (const raw of yaml.split('\n')) {
        const line = raw.replace(/#.*$/, '').trimEnd();
        const key = /^allow-ghsas:\s*(.*)$/.exec(line);
        if (key) {
            if (key[1] === '') {
                inList = true;
                continue;
            }
            if (/^\[\s*\]$/.test(key[1])) return [];
            throw new Error(`allow-ghsas must be a block list or []: ${line}`);
        }
        if (!inList) continue;
        const item = /^\s+-\s+(\S+)\s*$/.exec(line);
        if (item) ids.push(unquote(item[1]));
        else if (line.trim() !== '') inList = false;
    }
    return ids;
}

/** Trivy ignore-file IDs (first token of each non-comment line). */
export function parseTrivyIgnore(text) {
    return text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => line.split(/\s+/)[0]);
}

/** Trivy ignore-file `exp:YYYY-MM-DD` values by ID (IDs without one are omitted). */
export function parseTrivyExpiries(text) {
    const expiries = new Map();
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const [id, ...rest] = line.split(/\s+/);
        const exp = rest.map((token) => /^exp:(\S+)$/.exec(token)).find(Boolean);
        if (exp) expiries.set(id, exp[1]);
    }
    return expiries;
}

/** Returns human-readable drift messages; empty when all three agree. */
export function findDrift({ advisories, allowGhsas, trivyIds, trivyExpiries = new Map() }) {
    const problems = [];
    const recorded = new Set(advisories.map((entry) => entry.ghsa));
    for (const entry of advisories) {
        if (!allowGhsas.includes(entry.ghsa)) {
            problems.push(`${entry.ghsa} is recorded but missing from allow-ghsas`);
        }
        const trivyId = [entry.ghsa, entry.cve].find((id) => id && trivyIds.includes(id));
        if (!trivyId) {
            problems.push(`${entry.ghsa} is recorded but missing from trivyignore`);
        } else if (trivyExpiries.get(trivyId) !== entry.reviewBy) {
            problems.push(
                `${trivyId} in trivyignore must have exp:${entry.reviewBy} (the record's review-by date)`
            );
        }
    }
    for (const id of allowGhsas) {
        if (!recorded.has(id)) problems.push(`allow-ghsas lists ${id}, which is not recorded`);
    }
    const known = new Set(advisories.flatMap((entry) => [entry.ghsa, entry.cve].filter(Boolean)));
    for (const id of trivyIds) {
        if (!known.has(id)) problems.push(`trivyignore lists ${id}, which is not recorded`);
    }
    return problems;
}

export function checkRepo(root) {
    const read = (path) => readFileSync(new URL(path, root), 'utf8');
    const trivyignore = read('scripts/security/trivyignore');
    return findDrift({
        advisories: parseAdvisories(read('scripts/security/unfixable-advisories.txt')),
        allowGhsas: parseAllowGhsas(read('.github/dependency-review-config.yml')),
        trivyIds: parseTrivyIgnore(trivyignore),
        trivyExpiries: parseTrivyExpiries(trivyignore),
    });
}
