#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
output=${1:-"$scripts/../modules/council-host/android/build/generated/councilCodex/jniLibs"}
read -r version sha url < "$scripts/codex.lock"
name=${url##*/}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# COUNCIL_CODEX_ARCHIVE_DIR can supply the pinned archive by its original basename.
if [[ -n ${COUNCIL_CODEX_ARCHIVE_DIR:-} && -f "$COUNCIL_CODEX_ARCHIVE_DIR/$name" ]]; then
  cp -- "$COUNCIL_CODEX_ARCHIVE_DIR/$name" "$work/$name"
else
  curl --fail --silent --show-error --location --retry 2 --connect-timeout 10 \
    "$url" -o "$work/$name"
fi
(cd "$work" && printf '%s  %s\n' "$sha" "$name" | sha256sum --check)

binary="$work/codex"
tar -xOzf "$work/$name" codex-aarch64-unknown-linux-musl > "$binary"
header=$(readelf -hW "$binary")
[[ "$header" == *AArch64* ]]
program_headers=$(readelf -lW "$binary")
if [[ "$program_headers" == *' INTERP '* ]]; then
  printf 'Codex %s requires an ELF interpreter\n' "$version" >&2
  exit 1
fi
mapfile -t alignments < <(awk '$1 == "LOAD" { print $NF }' <<< "$program_headers")
(( ${#alignments[@]} > 0 ))
for alignment in "${alignments[@]}"; do
  printf 'Codex %s PT_LOAD Align %s (%d bytes)\n' "$version" "$alignment" "$alignment"
  if (( alignment < 16384 )); then
    printf 'Codex requires PT_LOAD alignment of at least 16384 bytes\n' >&2
    exit 1
  fi
done

mkdir -p "$output/arm64-v8a"
install -m 755 "$binary" "$output/arm64-v8a/libcouncil_codex.so"
sha256sum "$output/arm64-v8a/libcouncil_codex.so"
