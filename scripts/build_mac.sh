#!/usr/bin/env bash
set -euo pipefail

# SoundBin macOS Standalone App Packager (Zero-Cost Ad-Hoc Signed)
# Usage: bash scripts/build_mac.sh [arm64|x64]

ARCH="${1:-arm64}"
ELECTRON_VERSION="44.9.1"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_VER="$(node -p "require('$ROOT_DIR/package.json').version")"
OUT_DIR="$ROOT_DIR/dist/mac-${ARCH}"
APP_BUNDLE="$OUT_DIR/SoundBin.app"
ZIP_NAME="SoundBin-${APP_VER}-macOS-${ARCH}.zip"
DMG_NAME="SoundBin-${APP_VER}-macOS-${ARCH}.dmg"

echo "==> Building SoundBin v${APP_VER} for macOS (${ARCH}) with Electron ${ELECTRON_VERSION}"
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

E_ZIP="/tmp/electron-v${ELECTRON_VERSION}-darwin-${ARCH}.zip"
if [ ! -f "$E_ZIP" ]; then
  curl -fL "https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-darwin-${ARCH}.zip" -o "$E_ZIP"
fi

unzip -q "$E_ZIP" -d "$OUT_DIR/raw"
mv "$OUT_DIR/raw/Electron.app" "$APP_BUNDLE"
rm -rf "$OUT_DIR/raw"

# Copy SoundBin app payload (clean, zero user data)
RES_APP="$APP_BUNDLE/Contents/Resources/app"
mkdir -p "$RES_APP"
cp "$ROOT_DIR/package.json" "$ROOT_DIR/LICENSE" "$ROOT_DIR/README.md" "$RES_APP/"
cp -R "$ROOT_DIR/src" "$RES_APP/src"
rm -rf "$APP_BUNDLE/Contents/Resources/default_app.asar"

# Rename executable & patch Info.plist
mv "$APP_BUNDLE/Contents/MacOS/Electron" "$APP_BUNDLE/Contents/MacOS/SoundBin"
/usr/libexec/PlistBuddy -c "Set :CFBundleName SoundBin" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName SoundBin" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleExecutable SoundBin" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.soundbin.app" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString ${APP_VER}" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${APP_VER}" "$APP_BUNDLE/Contents/Info.plist"

# Convert PNG icon to .icns if sips/iconutil available
ICON_SRC="$ROOT_DIR/src/assets/icons/tech-blue--standard.png"
if [ -f "$ICON_SRC" ] && command -v sips >/dev/null && command -v iconutil >/dev/null; then
  ICONSET="$OUT_DIR/SoundBin.iconset"
  mkdir -p "$ICONSET"
  for sz in 16 32 64 128 256 512; do
    sips -z "$sz" "$sz" "$ICON_SRC" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    sips -z "$sz2" "$sz2" "$ICON_SRC" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$APP_BUNDLE/Contents/Resources/electron.icns"
  rm -rf "$ICONSET"
fi

# Ad-hoc sign (zero cost, preserves Apple Silicon execution)
codesign --force --deep --sign - "$APP_BUNDLE"

# Create portable .zip (ditto preserves symlinks and resource forks!)
ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$OUT_DIR/$ZIP_NAME"

# Create drag-to-Applications .dmg
mkdir -p "$OUT_DIR/dmg-stage"
cp -R "$APP_BUNDLE" "$OUT_DIR/dmg-stage/SoundBin.app"
ln -s /Applications "$OUT_DIR/dmg-stage/Applications"
hdiutil create -volname "SoundBin ${APP_VER}" -srcfolder "$OUT_DIR/dmg-stage" -ov -format UDZO "$OUT_DIR/$DMG_NAME" >/dev/null
rm -rf "$OUT_DIR/dmg-stage"

shasum -a 256 "$OUT_DIR/$ZIP_NAME" "$OUT_DIR/$DMG_NAME"
echo "==> Done: $OUT_DIR/$ZIP_NAME & $OUT_DIR/$DMG_NAME"
