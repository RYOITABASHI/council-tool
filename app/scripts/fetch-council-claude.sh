#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
output=${1:-"$scripts/../modules/council-host/android/build/generated/councilHost/claudeJniLibs"}
mkdir -p -- "$output"
output=$(cd -- "$output" && pwd)
work=$(mktemp -d "$output/.claude.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT

while read -r name version sha url; do
  printf 'Fetching %s %s\n' "$name" "$version"
  if [[ -n ${COUNCIL_CLAUDE_CACHE_DIR:-} && -f "$COUNCIL_CLAUDE_CACHE_DIR/${url##*/}" ]]; then
    cp -- "$COUNCIL_CLAUDE_CACHE_DIR/${url##*/}" "$work/$name"
  else
    curl --fail --silent --show-error --location --retry 2 --connect-timeout 10 "$url" -o "$work/$name"
  fi
  printf '%s  %s\n' "$sha" "$work/$name" | sha256sum --check
done < <(awk '$1 == "claude"' "$scripts/claude.lock")

check_elf() {
  local file=$1
  LC_ALL=C readelf -h "$file" | grep -q 'Machine:.*AArch64'
  LC_ALL=C readelf -lW "$file" | awk '$1 == "LOAD" { print $NF }' > "$work/align"
  test -s "$work/align"
  while read -r align; do
    printf '%s PT_LOAD Align = %s (%s)\n' "${file##*/}" "$align" "$((align))"
    (( align >= 16384 ))
  done < "$work/align"
}
check_elf "$work/claude"

read -r _ musl_version apk_datahash loader_sha apk_size apk_url \
  < <(awk '$1 == "musl"' "$scripts/claude.lock")
printf 'Fetching musl %s\n' "$musl_version"
apk="$work/musl.apk"
if [[ -n ${COUNCIL_CLAUDE_CACHE_DIR:-} && -f "$COUNCIL_CLAUDE_CACHE_DIR/${apk_url##*/}" ]]; then
  cp -- "$COUNCIL_CLAUDE_CACHE_DIR/${apk_url##*/}" "$apk"
elif [[ -n ${COUNCIL_CLAUDE_CACHE_DIR:-} && -f "$COUNCIL_CLAUDE_CACHE_DIR/musl-$musl_version-aarch64.apk" ]]; then
  cp -- "$COUNCIL_CLAUDE_CACHE_DIR/musl-$musl_version-aarch64.apk" "$apk"
else
  curl --fail --silent --show-error --location --retry 2 --connect-timeout 10 "$apk_url" -o "$apk"
fi

loader="$work/ld-musl-aarch64.so.1"
python3 - "$apk" "$apk_size" "$apk_datahash" "$loader" <<'PY'
import hashlib
import io
from pathlib import Path
import sys
import tarfile
import zlib

apk, apk_size, locked_datahash, loader = sys.argv[1:]
remaining = Path(apk).read_bytes()
if len(remaining) != int(apk_size):
    sys.exit("musl APK size differs from claude.lock")

# APK v2 stores the signature, control and data as separate gzip streams.
streams = []
for section in ("signature", "control", "data"):
    gzip = zlib.decompressobj(wbits=31)
    payload = gzip.decompress(remaining)
    if not gzip.eof:
        sys.exit(f"Missing or incomplete musl APK {section} stream")
    compressed = remaining[:len(remaining) - len(gzip.unused_data)]
    streams.append((compressed, payload))
    remaining = gzip.unused_data
if remaining:
    sys.exit("Unexpected bytes after the third musl APK gzip stream")

def read_regular_file(payload, name):
    with tarfile.open(fileobj=io.BytesIO(payload), mode="r:") as archive:
        members = [entry for entry in archive if entry.name in (name, f"./{name}")]
        if len(members) != 1 or not members[0].isfile():
            sys.exit(f"Expected one regular file for {name} in musl APK")
        with archive.extractfile(members[0]) as source:
            return source.read()

_, control = streams[1]
compressed_data, data = streams[2]
pkginfo = read_regular_file(control, ".PKGINFO").decode("utf-8")
datahashes = [
    value.strip()
    for key, _, value in (line.partition("=") for line in pkginfo.splitlines())
    if key.strip() == "datahash"
]
if datahashes != [locked_datahash] or hashlib.sha256(compressed_data).hexdigest() != locked_datahash:
    sys.exit("musl APK data SHA-256 differs from .PKGINFO or claude.lock")

Path(loader).write_bytes(read_regular_file(data, "lib/ld-musl-aarch64.so.1"))
PY
printf '%s  %s\n' "$loader_sha" "$loader" | sha256sum --check
check_elf "$loader"
while read -r align; do
  if (( align != 65536 )); then
    printf 'Unexpected musl PT_LOAD Align: %s (expected 65536)\n' "$align" >&2
    exit 1
  fi
done < "$work/align"

mkdir "$work/arm64-v8a"
install -m 755 "$work/claude" "$work/arm64-v8a/libcouncil_claude.so"
# In musl the dynamic linker and libc are the same ELF.
install -m 755 "$loader" "$work/arm64-v8a/libcouncil_ld_musl.so"
install -m 755 "$loader" "$work/arm64-v8a/libcouncil_libc_musl.so"
sha256sum "$work/arm64-v8a/"*.so
mkdir -p -- "$output/arm64-v8a"
for lib in "$work/arm64-v8a/"*.so; do
  mv -f -- "$lib" "$output/arm64-v8a/"
done
