#!/bin/sh
# Scans Git commits for secrets with TruffleHog plus a BIP39 seed-phrase scan
# (scan-mnemonics.mjs) and reports only sanitized results (detector, file,
# line, commit; never the secret itself).
#
#   scan-secrets.sh --range <since-commit> <head-commit> [--out findings.json]
#   scan-secrets.sh --all [--out findings.json]
#
# Exit codes: 0 clean, 1 secrets found, 2 tool or input error.
# Used by CI (pull requests, pushes, nightly) and by .githooks/pre-push, so all
# three apply the same rules: every result counts (verified or not), minus the
# reviewed allowlist and the excluded vendored paths.
#
# SCAN_WITHOUT_TRUFFLEHOG=1 lets the scan run with only the mnemonic check when
# TruffleHog is not installed (the pre-push hook uses this; CI never does).
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
root="$(git rev-parse --show-toplevel)"
mode="${1:-}"
since=""
head=""
out=""

case "$mode" in
    --range)
        since="${2:?--range needs <since-commit> <head-commit>}"
        head="${3:?--range needs <since-commit> <head-commit>}"
        shift 3
        ;;
    --all)
        shift 1
        ;;
    *)
        echo "usage: scan-secrets.sh --range <since> <head> | --all [--out file]" >&2
        exit 2
        ;;
esac
if [ "${1:-}" = "--out" ]; then
    out="${2:?--out needs a file}"
    shift 2
fi
if [ "$#" -ne 0 ]; then
    echo "unexpected arguments: $*" >&2
    exit 2
fi

# Peel tags and validate both ends: an annotated tag object or a ref that does
# not resolve must fail loudly, never turn into "nothing to scan".
if [ -n "$since" ]; then
    since_sha="$(git rev-parse --verify --quiet "$since^{commit}")" || {
        echo "cannot resolve $since to a commit" >&2
        exit 2
    }
    head_sha="$(git rev-parse --verify --quiet "$head^{commit}")" || {
        echo "cannot resolve $head to a commit" >&2
        exit 2
    }
    since="$since_sha"
    head="$head_sha"
fi

have_trufflehog=1
if ! command -v trufflehog >/dev/null 2>&1; then
    if [ "${SCAN_WITHOUT_TRUFFLEHOG:-}" != "1" ]; then
        echo "trufflehog is not installed" >&2
        exit 2
    fi
    have_trufflehog=0
    echo "trufflehog is not installed; running only the seed-phrase scan." >&2
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
raw="$work/raw.jsonl"
: >"$raw"

set -- git "file://$root" --json --no-update --fail \
    --exclude-paths "$here/trufflehog-exclude.txt"
if [ -n "$since" ]; then
    set -- "$@" --since-commit "$since" --branch "$head"
fi

# Raw output stays in the temp file, which the trap deletes; only the
# sanitized projection is printed or written.
if [ "$have_trufflehog" -eq 1 ]; then
    status=0
    trufflehog "$@" >"$raw" 2>"$work/log" || status=$?
    if [ "$status" -ne 0 ] && [ "$status" -ne 183 ]; then
        echo "trufflehog failed (exit $status):" >&2
        grep -v '"Raw' "$work/log" | tail -n 20 >&2 || true
        exit 2
    fi
fi

# Seed phrases: TruffleHog has no detector for them. Same range, same
# excludes; findings go through the same sanitizer and allowlist.
if [ -n "$since" ]; then
    (cd "$root" && node "$here/scan-mnemonics.mjs" --range "$since" "$head" \
        --exclude "$here/trufflehog-exclude.txt") >>"$raw" || exit 2
else
    (cd "$root" && node "$here/scan-mnemonics.mjs" --all \
        --exclude "$here/trufflehog-exclude.txt") >>"$raw" || exit 2
fi

sanitized="$work/findings.json"
node "$here/sanitize-secrets.mjs" "$raw" --allow "$here/secret-allowlist.txt" >"$sanitized" || exit 2
if [ -n "$out" ]; then
    cp "$sanitized" "$out"
fi

summary=0
node "$here/sanitize-secrets.mjs" --summary "$sanitized" || summary=$?
if [ "$summary" -eq 0 ]; then
    echo "No secrets found."
    exit 0
elif [ "$summary" -ne 1 ]; then
    exit 2
fi
echo "Remove the secret from the commits (and rotate it if it was ever pushed)."
echo "If it is a false positive, add it to scripts/security/secret-allowlist.txt with a reason."
exit 1
