#!/usr/bin/env bash
# Package release bytes unchanged. Pins identify the 2.4.2 upstream archive
# and the raw 1.19.6 executable from winmin/evil-opencode (unguarded).
set -euo pipefail
OC_VERSION="${OC_VERSION:-2.4.2}"
ABI="${1:-arm64-v8a}"
case "$ABI" in
  arm64-v8a) OC_TARGET=linux-arm64 ;;
  x86_64) OC_TARGET=linux-x64 ;;
  *) echo "FATAL: OpenCode does not support ABI $ABI; no chat engine fallback exists" >&2; exit 1 ;;
esac
REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${SACHET_OC_ASSET_DIR:-$REPO/app/build/generated/opencodeAssets/$ABI/opencode}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
TAR_NAME="opencode-$OC_TARGET.tar.gz"
if [ "$OC_VERSION" = "1.19.6" ]; then
  RELEASE_URL="https://github.com/winmin/evil-opencode/releases/download/v1.19.6-unguarded"
  DOWNLOAD_NAME="opencode-$OC_TARGET"
else
  RELEASE_URL="https://github.com/anomalyco/opencode/releases/download/v$OC_VERSION"
  DOWNLOAD_NAME="$TAR_NAME"
fi
EXPECT="$(node -e 'const p=require(process.argv[1]); const s=p[process.argv[2]]?.[process.argv[3]]; if(!s)process.exit(1); console.log(s)' "$REPO/scripts/opencode-releases.json" "$OC_VERSION" "$OC_TARGET")"
if [ -n "${SACHET_OC_TARBALL:-}" ]; then
  cp "$SACHET_OC_TARBALL" "$WORK/$DOWNLOAD_NAME"
else
  curl --fail --location --retry 3 --connect-timeout 20 --max-time 600 \
    "$RELEASE_URL/$DOWNLOAD_NAME" -o "$WORK/$DOWNLOAD_NAME"
fi
printf '%s  %s\n' "$EXPECT" "$WORK/$DOWNLOAD_NAME" | sha256sum -c -
if [ "$OC_VERSION" = "1.19.6" ]; then
  mv "$WORK/$DOWNLOAD_NAME" "$WORK/opencode"
  chmod +x "$WORK/opencode"
  tar -C "$WORK" --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - opencode | gzip -n > "$WORK/$TAR_NAME"
else
  tar -xzf "$WORK/$TAR_NAME" -C "$WORK"
fi
ARCHIVE_SHA="$(sha256sum "$WORK/$TAR_NAME" | cut -d ' ' -f 1)"
BIN="$WORK/opencode"
test -s "$BIN"
# Validate ELF class and machine for BOTH supported architectures.
node -e '
const fs=require("fs"); const b=fs.readFileSync(process.argv[1]);
const machine=process.argv[2]==="linux-arm64"?183:62;
if(b.readUInt32LE(0)!==0x464c457f||b[4]!==2||b[5]!==1||b.readUInt16LE(18)!==machine)
  throw new Error("Wrong OpenCode ELF architecture");
' "$BIN" "$OC_TARGET"
if [ "${SACHET_OC_SKIP_SMOKE:-0}" != 1 ]; then
  "$BIN" --version | grep -Ex "(opencode v?)?$OC_VERSION"
fi
mkdir -p "$OUT_DIR"
ASSET="opencode-$OC_TARGET-$OC_VERSION.tgz"
node -e '
const fs=require("fs"),crypto=require("crypto");
const [bin,out,asset,target,version,archiveSha256]=process.argv.slice(1);
const b=fs.readFileSync(bin);
fs.writeFileSync(out,JSON.stringify({version,target,asset,archiveSha256,
  binarySha256:crypto.createHash("sha256").update(b).digest("hex"),binarySize:b.length},null,2)+"\n");
' "$BIN" "$OUT_DIR/manifest-$OC_TARGET-$OC_VERSION.json" "$ASSET" "$OC_TARGET" "$OC_VERSION" "$ARCHIVE_SHA"
mv "$WORK/$TAR_NAME" "$OUT_DIR/$ASSET"
echo "[vendor] verified $OC_TARGET $OC_VERSION -> $OUT_DIR/$ASSET"
