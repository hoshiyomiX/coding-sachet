#!/usr/bin/env bash
# Package upstream bytes unchanged. Digests are pinned in the repository,
# including releases without SHA256SUMS. No executable-stack modification.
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
EXPECT="$(node -e 'const p=require(process.argv[1]); const s=p[process.argv[2]]?.[process.argv[3]]; if(!s)process.exit(1); console.log(s)' "$REPO/scripts/opencode-releases.json" "$OC_VERSION" "$OC_TARGET")"
if [ -n "${SACHET_OC_TARBALL:-}" ]; then
  cp "$SACHET_OC_TARBALL" "$WORK/$TAR_NAME"
else
  curl --fail --location --retry 3 --connect-timeout 20 --max-time 600 \
    "https://github.com/anomalyco/opencode/releases/download/v$OC_VERSION/$TAR_NAME" -o "$WORK/$TAR_NAME"
fi
printf '%s  %s\n' "$EXPECT" "$WORK/$TAR_NAME" | sha256sum -c -
tar -xzf "$WORK/$TAR_NAME" -C "$WORK"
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
ASSET="opencode-$OC_TARGET-$OC_VERSION.gz"
node -e '
const fs=require("fs"),crypto=require("crypto");
const [bin,out,asset,target,version,archiveSha256]=process.argv.slice(1);
const b=fs.readFileSync(bin);
fs.writeFileSync(out,JSON.stringify({version,target,asset,archiveSha256,
  binarySha256:crypto.createHash("sha256").update(b).digest("hex"),binarySize:b.length},null,2)+"\n");
' "$BIN" "$OUT_DIR/manifest-$OC_TARGET-$OC_VERSION.json" "$ASSET" "$OC_TARGET" "$OC_VERSION" "$EXPECT"
mv "$WORK/$TAR_NAME" "$OUT_DIR/$ASSET"
echo "[vendor] verified $OC_TARGET $OC_VERSION -> $OUT_DIR/$ASSET"
