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

# Optional bundled standalone Python + pedalboard for zero-setup macOS VST3/AU rendering
PY_DEST="$APP_BUNDLE/Contents/Resources/py"
mkdir -p "$PY_DEST"
cp "$ROOT_DIR/src/vst/vst_render.py" "$PY_DEST/vst_render.py"
if [ -d "$ROOT_DIR/pyrt-mac-${ARCH}" ]; then
  echo "==> Copying local macOS Python runtime (pyrt-mac-${ARCH})..."
  cp -R "$ROOT_DIR/pyrt-mac-${ARCH}/." "$PY_DEST/"
elif [ "${BUNDLE_PYRT:-1}" = "1" ]; then
  PY_TAG="20250317"
  PY_ARCH="$( [ "$ARCH" = "arm64" ] && echo "aarch64" || echo "x86_64" )"
  PY_TAR="/tmp/cpython-3.12.9+${PY_TAG}-${PY_ARCH}-apple-darwin-install_only_stripped.tar.gz"
  PY_URL="https://github.com/astral-sh/python-build-standalone/releases/download/${PY_TAG}/cpython-3.12.9%2B${PY_TAG}-${PY_ARCH}-apple-darwin-install_only_stripped.tar.gz"
  echo "==> Bundling relocatable Python 3.12 + pedalboard for macOS (${ARCH})..."
  if [ ! -f "$PY_TAR" ]; then
    curl -fL "$PY_URL" -o "$PY_TAR" || echo "WARN: Failed to download standalone Python; macOS build will fall back to system python3"
  fi
  if [ -f "$PY_TAR" ]; then
    tar -xzf "$PY_TAR" -C "$PY_DEST" --strip-components=1
    if [ "$(uname -m)" = "$ARCH" ] || [ "$ARCH" = "x64" ]; then
      "$PY_DEST/bin/python3" -m pip install --no-cache-dir --quiet pedalboard || echo "WARN: pedalboard install skipped for cross-arch ${ARCH}"
    fi
    rm -rf "$PY_DEST/lib/python3.12/test" "$PY_DEST/share" "$PY_DEST/include"
  fi
fi

# Rename executable & patch Info.plist
mv "$APP_BUNDLE/Contents/MacOS/Electron" "$APP_BUNDLE/Contents/MacOS/SoundBin"
/usr/libexec/PlistBuddy -c "Set :CFBundleName SoundBin" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName SoundBin" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleExecutable SoundBin" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.soundbin.app" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString ${APP_VER}" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${APP_VER}" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Delete :ElectronAsarIntegrity" "$APP_BUNDLE/Contents/Info.plist" 2>/dev/null || true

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

# Strip extended attributes & stray Finder metadata before signing
xattr -cr "$APP_BUNDLE" 2>/dev/null || true
find "$APP_BUNDLE" -name ".DS_Store" -delete 2>/dev/null || true

# Bottom-up Ad-Hoc code signing (avoids deprecated --deep and signs every nested Mach-O binary)
echo "==> Signing nested Mach-O binaries (bottom-up)..."
SIGNED_PY=0
if [ -d "$APP_BUNDLE/Contents/Resources/py" ]; then
  while IFS= read -r -d '' bin; do
    case "$(file -b "$bin")" in
      *Mach-O*)
        codesign --force --sign - "$bin"
        SIGNED_PY=$((SIGNED_PY + 1))
        ;;
    esac
  done < <(find "$APP_BUNDLE/Contents/Resources/py" -type f -print0)
fi
echo "    Signed ${SIGNED_PY} Mach-O binaries in Contents/Resources/py"

SIGNED_FW_BINS=0
while IFS= read -r -d '' bin; do
  case "$(file -b "$bin")" in
    *Mach-O*)
      codesign --force --sign - "$bin"
      SIGNED_FW_BINS=$((SIGNED_FW_BINS + 1))
      ;;
  esac
done < <(find "$APP_BUNDLE/Contents/Frameworks" -type f \( -name "*.dylib" -o -name "*.so" -o -path "*/Helpers/*" -o -name "ShipIt" \) -print0)
echo "    Signed ${SIGNED_FW_BINS} nested libraries/helpers in Contents/Frameworks"

for fw in "$APP_BUNDLE/Contents/Frameworks/"*.framework; do
  if [ -d "$fw" ]; then
    codesign --force --sign - "$fw"
  fi
done

for helper in "$APP_BUNDLE/Contents/Frameworks/"*.app; do
  if [ -d "$helper" ]; then
    codesign --force --sign - "$helper"
  fi
done

# Sign outer app bundle last so CodeResources seals all freshly signed nested binaries
codesign --force --sign - "$APP_BUNDLE"

# Strict verification gate (bundle + every Mach-O binary inside Contents)
echo "==> Verifying macOS code signature (strict + deep + all nested Mach-O)..."
codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE"
VERIFIED_MACHO=0
while IFS= read -r -d '' bin; do
  case "$(file -b "$bin")" in
    *Mach-O*)
      codesign --verify --strict "$bin"
      VERIFIED_MACHO=$((VERIFIED_MACHO + 1))
      ;;
  esac
done < <(find "$APP_BUNDLE/Contents" -type f -print0)
echo "    Strict codesign check passed for ${VERIFIED_MACHO} Mach-O binaries"

# Create portable .zip (ditto preserves symlinks and resource forks!)
ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$OUT_DIR/$ZIP_NAME"

# Create drag-to-Applications .dmg (recommended macOS distribution format)
mkdir -p "$OUT_DIR/dmg-stage"
ditto "$APP_BUNDLE" "$OUT_DIR/dmg-stage/SoundBin.app"
ln -s /Applications "$OUT_DIR/dmg-stage/Applications"
cat > "$OUT_DIR/dmg-stage/首次打开必读-FirstRun.txt" <<'EOF'
SoundBin macOS 安装与首次打开说明 / First Launch Guide
======================================================

【中文】
1. 请先将本窗口里的 SoundBin.app 拖入旁边的 Applications（应用程序）文件夹。
2. 打开「应用程序」双击 SoundBin。
3. 本软件为免费开源项目（零成本自签名，未购买苹果付费公证），首次打开若提示
   「无法验证开发者 / Apple 无法检查其是否包含恶意软件 / 已损坏」，
   请打开「终端（Terminal）」，复制下面整行命令回车执行一次即可：

   xattr -cr /Applications/SoundBin.app

4. 若 macOS 15+ 仍被拦截，请运行下面整行（清隔离 + 本机重签）：

   xattr -cr /Applications/SoundBin.app && codesign --force --deep --sign - /Applications/SoundBin.app

【English】
1. Drag SoundBin.app into the Applications folder in this window first.
2. Launch SoundBin from /Applications.
3. Because SoundBin is free open-source software (ad-hoc signed without paid
   Apple notarization), macOS Gatekeeper may block the first launch. Open
   Terminal and run this command once:

   xattr -cr /Applications/SoundBin.app

4. If still blocked on macOS 15+, run:

   xattr -cr /Applications/SoundBin.app && codesign --force --deep --sign - /Applications/SoundBin.app
EOF
xattr -cr "$OUT_DIR/dmg-stage" 2>/dev/null || true
codesign --verify --deep --strict "$OUT_DIR/dmg-stage/SoundBin.app"
hdiutil create -volname "SoundBin ${APP_VER}" -srcfolder "$OUT_DIR/dmg-stage" -ov -format UDZO "$OUT_DIR/$DMG_NAME" >/dev/null
rm -rf "$OUT_DIR/dmg-stage"

shasum -a 256 "$OUT_DIR/$ZIP_NAME" "$OUT_DIR/$DMG_NAME"
echo "==> Done: $OUT_DIR/$ZIP_NAME & $OUT_DIR/$DMG_NAME"
