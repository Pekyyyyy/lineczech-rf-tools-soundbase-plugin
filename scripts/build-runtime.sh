#!/bin/bash
# Assemble runtime/<platform>-<arch>/ for this machine: the RF Tools engine
# (bin/rftool, built from a checkout of the lineczech PDA repository, which
# is not part of this one) and rtl_tcp beside it
# (Helpers/rtl_tcp: osmocom rtl-sdr with libusb linked in, GPL, run as a
# separate program), plus runtime.json naming exactly what went in.
# See docs/native-runtimes.md and driver/rftool-worker.js.
#
#   PDA_REPO=~/Developer/lineczech-pda bash scripts/build-runtime.sh
#   (macOS arm64; needs cmake and the Xcode command line tools)
#
# Not committed (.gitignore: runtime/); scripts/pack-release.mjs puts it in
# the release zip. Nothing built here is run while assembling it.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
REPO="${PDA_REPO:?set PDA_REPO to a checkout of the lineczech PDA repository (src/apps/rftool, port/mac/build-rtl-tcp.sh)}"
REPO=$(cd "$REPO" && pwd)
[ -f "$REPO/src/apps/rftool/CMakeLists.txt" ] || { echo "build-runtime: $REPO has no src/apps/rftool" >&2; exit 1; }
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) TARGET=darwin-arm64 ;;
  Darwin-x86_64) TARGET=darwin-x64 ;;
  Linux-x86_64) TARGET=linux-x64 ;;
  Linux-aarch64) TARGET=linux-arm64 ;;
  *) echo "build-runtime: no recipe for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
OUT="$HERE/runtime/$TARGET"
B="$REPO/build/rftool-plugin-$TARGET"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-13.3}"

echo "build-runtime: rftool -> $OUT/bin"
cmake -S "$REPO/src/apps/rftool" -B "$B" -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOSX_DEPLOYMENT_TARGET" -Wno-dev >/dev/null
cmake --build "$B" -j8 --target rftool 2>&1 | grep -E "error|warning" || true
rm -rf "$OUT"
mkdir -p "$OUT/bin" "$OUT/Helpers"
cp "$B/rftool" "$OUT/bin/rftool"
strip "$OUT/bin/rftool" 2>/dev/null || true

case "$TARGET" in
  darwin-*)
    echo "build-runtime: rtl_tcp -> $OUT/Helpers"
    bash "$REPO/port/mac/build-rtl-tcp.sh" "$OUT/Helpers/rtl_tcp" >/dev/null
    codesign --force -s - "$OUT/Helpers/rtl_tcp" "$OUT/bin/rftool" 2>/dev/null || true
    ;;
  linux-*)
    # Linux: rtl_tcp from the distribution (apt install rtl-sdr); rftool finds it on PATH
    rmdir "$OUT/Helpers"
    ;;
esac

sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
{
  echo "{"
  echo "  \"target\": \"$TARGET\","
  echo "  \"commit\": \"$(git -C "$REPO" rev-parse HEAD)$(git -C "$REPO" diff --quiet -- src/apps/rftool port/mac/build-rtl-tcp.sh || echo '-dirty')\","
  echo "  \"minos\": \"$MACOSX_DEPLOYMENT_TARGET\","
  echo "  \"rftool\": { \"path\": \"bin/rftool\", \"sha256\": \"$(sha "$OUT/bin/rftool")\" }$([ -f "$OUT/Helpers/rtl_tcp" ] && echo ,)"
  [ -f "$OUT/Helpers/rtl_tcp" ] && echo "  \"rtl_tcp\": { \"path\": \"Helpers/rtl_tcp\", \"sha256\": \"$(sha "$OUT/Helpers/rtl_tcp")\", \"source\": \"osmocom rtl-sdr 2.0.2, libusb 1.0.29 (GPL-2.0 / LGPL-2.1)\" }"
  echo "}"
} > "$OUT/runtime.json"
cat "$OUT/runtime.json"
du -sh "$OUT"
