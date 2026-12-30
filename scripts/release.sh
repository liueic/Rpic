#!/usr/bin/env bash
set -euo pipefail

# Local macOS release builder + GitHub Release publisher for Rpic.
# Avoids GitHub-hosted `macos-latest` arm64 runner queues while keeping Windows
# built automatically on GitHub Actions.
#
# Usage:
#   ./scripts/release.sh <tag> [windows_run_id]
# Example:
#   ./scripts/release.sh v0.1.0 52253126487

REPO="liueic/Rpic"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAG="${1:-}"
WIN_RUN_ID="${2:-}"

if [ -z "$TAG" ]; then
  VER="$(python3 -c "import json; print(json.load(open('$ROOT_DIR/nsh.json'))['version'])")"
  TAG="v${VER}"
fi
VER="${TAG#v}"

RUST_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-1.100.1}"
DMGBUILD_BIN="${DMGBUILD_BIN:-$HOME/.config/rpic-release/dmg-venv/bin/dmgbuild}"
KEY_FILE="${NSH_UPDATER_KEY_FILE:-$HOME/.config/rpic-release/updater.secret}"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
SRC_DIR="${RPIC_SRC_DIR:-$ROOT_DIR}"

WORK_DIR="${ROOT_DIR}/dist/release-${TAG}"
rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR/app" "$WORK_DIR/win" "$WORK_DIR/updates" "$WORK_DIR/publish"

echo "==> Release ${TAG} (version=${VER}, source=${SRC_DIR})"

if [ ! -x "$DMGBUILD_BIN" ]; then
  echo "==> Installing dmgbuild into ~/.config/rpic-release/dmg-venv..."
  python3 -m venv "$HOME/.config/rpic-release/dmg-venv"
  "$HOME/.config/rpic-release/dmg-venv/bin/pip" install --quiet --upgrade pip dmgbuild
fi

echo "==> Building release rpic-cli (macOS arm64)..."
cargo +"$RUST_TOOLCHAIN" build --manifest-path "$SRC_DIR/crates/Cargo.toml" --release --bin rpic-cli

echo "==> Packaging NSH macOS app (arm64, ad-hoc signed)..."
(
  cd "$SRC_DIR"
  RUSTUP_TOOLCHAIN="$RUST_TOOLCHAIN" nsh package \
    --target macos \
    --arch arm64 \
    --app-version "$VER" \
    --sign - \
    --out "$WORK_DIR/app"
)

APP_PATH="$(find "$WORK_DIR/app" -maxdepth 2 -name "*.app" -type d | head -n 1)"
if [ -z "$APP_PATH" ]; then
  echo "ERROR: No .app bundle produced under $WORK_DIR/app" >&2
  exit 1
fi

echo "==> Bundling rpic-cli inside Rpic.app/Contents/MacOS/..."
cp "$SRC_DIR/crates/target/release/rpic-cli" "$APP_PATH/Contents/MacOS/rpic-cli"
chmod +x "$APP_PATH/Contents/MacOS/rpic-cli"
codesign --force --sign - "$APP_PATH/Contents/MacOS/rpic-cli"
codesign --force --sign - "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"

# Rebuild NSH update archive so auto-updates also carry the bundled rpic-cli
UPDATE_TAR="$(find "$WORK_DIR/app" -maxdepth 2 -type f -name "*-*-*-*.tar.gz" | head -n 1 || true)"
if [ -n "$UPDATE_TAR" ]; then
  echo "==> Rebuilding update archive with bundled rpic-cli: $UPDATE_TAR"
  COPYFILE_DISABLE=1 tar -czf "$UPDATE_TAR" -C "$(dirname "$APP_PATH")" "$(basename "$APP_PATH")"
fi

echo "==> Building Retina multi-res TIFF background (660x400 @1x + 1320x800 @2x)..."
BG_SRC="$ROOT_DIR/assets/dmg-background.png"
BG_1X="$WORK_DIR/dmg-bg-1x.png"
BG_2X="$WORK_DIR/dmg-bg-2x.png"
BG_TIFF="$WORK_DIR/dmg-background.tiff"
sips -z 400 660 "$BG_SRC" --out "$BG_1X" >/dev/null
cp "$BG_SRC" "$BG_2X"
tiffutil -cathidpicheck "$BG_1X" "$BG_2X" -out "$BG_TIFF" >/dev/null

DMG_NAME="Rpic-${VER}-macos-arm64.dmg"
echo "==> Building styled DMG: $DMG_NAME"
RPIC_APP_PATH="$APP_PATH" RPIC_DMG_BG="$BG_TIFF" \
  "$DMGBUILD_BIN" -s "$ROOT_DIR/scripts/dmg_settings.py" "Rpic" "$WORK_DIR/publish/$DMG_NAME"

# Copy macOS update archive verbatim (must match <name>-<ver>-<os>-<arch>.<ext>)
find "$WORK_DIR/app" -maxdepth 2 -type f \( -name "*-*-*-*.tar.gz" -o -name "*-*-*-*.zip" \) -exec cp {} "$WORK_DIR/updates/" \;

# Copy standalone macOS CLI binary
cp "$SRC_DIR/crates/target/release/rpic-cli" "$WORK_DIR/publish/rpic-cli-${VER}-macos-arm64"
chmod +x "$WORK_DIR/publish/rpic-cli-${VER}-macos-arm64"

# Download Windows artifact from GitHub Actions if run id is given (or find latest for tag)
if [ -z "$WIN_RUN_ID" ]; then
  WIN_RUN_ID="$(gh run list --repo "$REPO" --branch "$TAG" --status success --limit 1 --json databaseId --jq '.[0].databaseId // empty' 2>/dev/null || true)"
  if [ -z "$WIN_RUN_ID" ]; then
    WIN_RUN_ID="$(gh run list --repo "$REPO" --branch "$TAG" --limit 5 --json databaseId,conclusion --jq '.[0].databaseId // empty' 2>/dev/null || true)"
  fi
fi

if [ -n "$WIN_RUN_ID" ]; then
  echo "==> Downloading Windows artifact from GitHub Actions run ${WIN_RUN_ID}..."
  if gh run download "$WIN_RUN_ID" --repo "$REPO" -n rpic-windows-x86_64 -D "$WORK_DIR/win"; then
    find "$WORK_DIR/win" -path "*/assets/*" -type f -exec cp {} "$WORK_DIR/publish/" \;
    find "$WORK_DIR/win" -path "*/updates/*" -type f \( -name "*-*-*-*.tar.gz" -o -name "*-*-*-*.zip" \) -exec cp {} "$WORK_DIR/updates/" \;
  else
    echo "WARN: Failed to download rpic-windows-x86_64 from run ${WIN_RUN_ID}" >&2
  fi
else
  echo "WARN: No Windows Actions run id found for ${TAG}; publishing macOS only." >&2
fi

cp "$WORK_DIR/updates/"* "$WORK_DIR/publish/" 2>/dev/null || true

# Generate signed NSH updater manifest (`latest.json` + `latest.json.sig`)
if [ -f "$KEY_FILE" ]; then
  ARCHIVES=()
  while IFS= read -r f; do
    ARCHIVES+=("$f")
  done < <(find "$WORK_DIR/updates" -maxdepth 1 -type f \( -name "*-*-*-*.tar.gz" -o -name "*-*-*-*.zip" \) | sort)

  if [ "${#ARCHIVES[@]}" -gt 0 ]; then
    echo "==> Signing update manifest with ${KEY_FILE}..."
    nsh update-manifest \
      --entry "$SRC_DIR" \
      --key "$KEY_FILE" \
      --base-url "$BASE_URL" \
      --out "$WORK_DIR/publish" \
      "${ARCHIVES[@]}"
  fi
else
  echo "WARN: Updater key not found at ${KEY_FILE}; skipping latest.json signing." >&2
fi

# Generate SHA256SUMS.txt
(cd "$WORK_DIR/publish" && shasum -a 256 * > SHA256SUMS.txt)

echo "==> Final release assets:"
ls -lh "$WORK_DIR/publish"

if [ "${RPIC_DRY_RUN:-0}" = "1" ]; then
  echo "==> RPIC_DRY_RUN=1 set; skipping GitHub Release upload."
  exit 0
fi

echo "==> Publishing GitHub Release ${TAG}..."
if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
  gh release upload "$TAG" "$WORK_DIR/publish/"* --repo "$REPO" --clobber
else
  gh release create "$TAG" "$WORK_DIR/publish/"* \
    --repo "$REPO" \
    --title "Rpic ${TAG}" \
    --generate-notes
fi

echo "==> Done! https://github.com/${REPO}/releases/tag/${TAG}"
