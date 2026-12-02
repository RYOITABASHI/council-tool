#!/usr/bin/env bash
set -euo pipefail

app=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
source=${1:-"$app/../impl/dist"}
dest="$app/modules/council-host/android/src/main/assets/council-facade"
test -f "$source/http/server.js"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cp -R -- "$source/." "$work/"
# Hash the assets (including the app launcher) to refresh them when their contents change.
stamp=$(
  cd "$work"
  find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
  cd "$dest"
  sha256sum start.mjs start-executor.mjs claude-proxy.mjs claude-login.mjs claude-login-url.mjs codex-login.mjs login-process.mjs package.json
)
rm -rf -- "$dest/facade"
mv -- "$work" "$dest/facade"
printf '%s\n' "$stamp" | sha256sum | cut -d ' ' -f 1 > "$dest/version.txt"
