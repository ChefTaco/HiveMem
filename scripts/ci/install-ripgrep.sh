#!/usr/bin/env bash
# CI runners only: install ripgrep (the secret scan needs it) from its pinned upstream release
# instead of APT. An APT install refreshes every Ubuntu index through the runner's mirror list,
# which has stalled with no output until the step timed out; this is one checked download with
# bounded retries. The checksum is the one the release publishes next to the archive.
#
#   bash scripts/ci/install-ripgrep.sh [DIRECTORY]
#
# Installs rg into DIRECTORY (default: $RUNNER_TEMP/ripgrep) and adds it to $GITHUB_PATH when set.
set -Eeuo pipefail
version=14.1.0
checksum=f84757b07f425fe5cf11d87df6644691c644a5cd2348a2c670894272999d3ba7
name="ripgrep-$version-x86_64-unknown-linux-musl"
die() { printf 'install-ripgrep: %s\n' "$*" >&2; exit 1; }
[[ $(uname -s)/$(uname -m) == Linux/x86_64 ]] || die "Only the x86_64 Linux release is pinned, not $(uname -s)/$(uname -m)"
destination=${1:-${RUNNER_TEMP:?Set RUNNER_TEMP or pass a directory}/ripgrep}
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
  --retry 3 --retry-all-errors --connect-timeout 15 --max-time 60 \
  --output "$temporary/archive.tar.gz" \
  "https://github.com/BurntSushi/ripgrep/releases/download/$version/$name.tar.gz"
actual=$(sha256sum "$temporary/archive.tar.gz")
[[ ${actual%% *} == "$checksum" ]] || die "Archive checksum mismatch; refusing installation"
tar -xzf "$temporary/archive.tar.gz" -C "$temporary" --no-same-owner "$name/rg"
installed=$("$temporary/$name/rg" --version)
[[ ${installed%%$'\n'*} == "ripgrep $version"* ]] || die "Unexpected version: ${installed%%$'\n'*}"
install -d "$destination"
install -m 0755 "$temporary/$name/rg" "$destination/rg"
if [[ -n ${GITHUB_PATH:-} ]]; then printf '%s\n' "$destination" >> "$GITHUB_PATH"; fi
printf 'Installed %s in %s\n' "${installed%%$'\n'*}" "$destination"
