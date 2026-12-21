#!/bin/sh
# Downloads a pinned release tarball, verifies its sha256 against
# tool-versions.env, and installs the binary into a directory on PATH.
#
#   install-tool.sh trivy|trufflehog [install-dir]
#
# Linux amd64 only: that is what the GitHub-hosted runners are.
set -eu

tool="${1:?usage: install-tool.sh trivy|trufflehog [install-dir]}"
dest="${2:-$HOME/.local/bin}"
here="$(cd "$(dirname "$0")" && pwd)"

# shellcheck disable=SC1091
. "$here/tool-versions.env"

case "$tool" in
    trivy)
        version="$TRIVY_VERSION"
        expected="$TRIVY_SHA256"
        asset="trivy_${version}_Linux-64bit.tar.gz"
        url="https://github.com/aquasecurity/trivy/releases/download/v${version}/${asset}"
        ;;
    trufflehog)
        version="$TRUFFLEHOG_VERSION"
        expected="$TRUFFLEHOG_SHA256"
        asset="trufflehog_${version}_linux_amd64.tar.gz"
        url="https://github.com/trufflesecurity/trufflehog/releases/download/v${version}/${asset}"
        ;;
    *)
        echo "unknown tool: $tool" >&2
        exit 2
        ;;
esac

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

curl --fail --silent --show-error --location --retry 3 --output "$work/$asset" "$url"

actual="$(sha256sum "$work/$asset" | cut -d ' ' -f 1)"
if [ "$actual" != "$expected" ]; then
    echo "::error::$asset checksum mismatch: expected $expected, got $actual" >&2
    exit 1
fi

mkdir -p "$dest"
tar -xzf "$work/$asset" -C "$work" "$tool"
install -m 0755 "$work/$tool" "$dest/$tool"

if [ -n "${GITHUB_PATH:-}" ]; then
    echo "$dest" >>"$GITHUB_PATH"
fi
echo "installed $tool $version to $dest"
