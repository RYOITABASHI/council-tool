#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
output=${1:-"$scripts/../modules/council-host/android/build/generated/councilHost/jniLibs"}
base=https://packages.termux.org/apt/termux-main
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/tree" "$work/libs"

# COUNCIL_TERMUX_DEB_DIR can supply cached .debs by their original basename.
# Both cached downloads and network downloads go through the same hash check.
while read -r sha path; do
  name=${path##*/}
  if [[ -n ${COUNCIL_TERMUX_DEB_DIR:-} && -f "$COUNCIL_TERMUX_DEB_DIR/$name" ]]; then
    cp -- "$COUNCIL_TERMUX_DEB_DIR/$name" "$work/$name"
  else
    curl --fail --silent --show-error --location --retry 2 --connect-timeout 10 \
      "$base/$path" -o "$work/$name"
  fi
  (cd "$work" && printf '%s  %s\n' "$sha" "$name" | sha256sum --check)
  dpkg-deb --extract "$work/$name" "$work/tree"
done < "$scripts/termux-node.lock"

prefix="$work/tree/data/data/com.termux/files/usr"
install -m 755 "$prefix/bin/node" "$work/libs/libcouncil_node.so"
# Android's APK extractor expects lib*.so. The service supplies the original
# linker names via symlinks in a directory private to the Node child.
for soname in libz.so.1 libcares.so libsqlite3.so libcrypto.so.3 libssl.so.3 \
  libicui18n.so.79 libicuuc.so.79 libicudata.so.79 libc++_shared.so; do
  install -m 755 "$prefix/lib/$soname" "$work/libs/libcouncil_${soname#lib}.so"
done

mkdir -p "$output/arm64-v8a"
install -m 755 "$work/libs/"*.so "$output/arm64-v8a/"
for library in "$work/libs/"*.so; do
  printf '%s %s bytes\n' "${library##*/}" "$(wc -c < "$library")"
done
