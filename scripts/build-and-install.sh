#!/usr/bin/env bash
# build-and-install.sh — Build, verify, bundle, sign, and install /Applications/LocalCode.app.
#
# Enforces 6 strict verification gates so a broken or dev-mode (white-screen)
# binary can never replace /Applications/LocalCode.app.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DESKTOP="$ROOT/apps/desktop"
TAURI="$DESKTOP/src-tauri"
CORE="$ROOT/packages/core"
DAEMON_STAGE="$TAURI/resources/daemon"
BIN="$TAURI/target/release/localcode"
APP="/Applications/LocalCode.app"

step() {
  echo ""
  echo "── $1 ──"
}

STRINGS_DUMP=""
STAGE=""
APP_NEW=""
cleanup() {
  [ -n "$STRINGS_DUMP" ] && rm -f "$STRINGS_DUMP" || true
  [ -n "$STAGE" ] && rm -rf "$STAGE" || true
  [ -n "$APP_NEW" ] && rm -rf "$APP_NEW" || true
}
trap cleanup EXIT

step "Gate 1/6: build @localcode/core, @localcode/cli, @localcode/desktop"
( cd "$ROOT" && npm run build )
echo "✓ workspace packages built"

step "Gate 2/6: run test suite (all tests must pass)"
( cd "$ROOT" && npm test )
echo "✓ test suite passed"

step "Gate 3/6: stage self-contained daemon into src-tauri/resources/daemon"
rm -rf "$DAEMON_STAGE"
mkdir -p "$DAEMON_STAGE/dist" "$DAEMON_STAGE/node_modules/ws"

cp -R "$CORE/dist/." "$DAEMON_STAGE/dist/"
cp "$CORE/package.json" "$DAEMON_STAGE/package.json"

WS_SRC=""
if [ -d "$ROOT/node_modules/ws" ]; then
  WS_SRC="$ROOT/node_modules/ws"
elif [ -d "$CORE/node_modules/ws" ]; then
  WS_SRC="$CORE/node_modules/ws"
else
  echo "✗ GATE FAILED: could not find node_modules/ws to bundle with daemon." >&2
  exit 1
fi
cp -R "$WS_SRC/." "$DAEMON_STAGE/node_modules/ws/"

if [ ! -f "$DAEMON_STAGE/dist/daemon.js" ] || [ ! -f "$DAEMON_STAGE/node_modules/ws/package.json" ]; then
  echo "✗ GATE FAILED: staged daemon is incomplete under $DAEMON_STAGE." >&2
  exit 1
fi
echo "✓ self-contained daemon staged at $DAEMON_STAGE"

step "Gate 4/6: cargo build --release (custom-protocol default)"
( cd "$TAURI" && cargo build --release )
if [ ! -x "$BIN" ]; then
  echo "✗ GATE FAILED: release binary not found at $BIN." >&2
  exit 1
fi
echo "✓ release binary compiled: $BIN"

step "Gate 5/6: verify custom-protocol default feature & embedded UI asset"
if ! grep -Eq '^default[[:space:]]*=[[:space:]]*\[[^]]*"custom-protocol"' "$TAURI/Cargo.toml"; then
  echo "✗ GATE FAILED: src-tauri/Cargo.toml default features must include \"custom-protocol\"." >&2
  exit 1
fi

BUILT_ASSET=$(grep -o 'assets/index-[A-Za-z0-9_-]*\.js' "$DESKTOP/dist/index.html" | head -1 || true)
if [ -z "$BUILT_ASSET" ]; then
  echo "✗ GATE FAILED: no hashed JS entry found in $DESKTOP/dist/index.html." >&2
  exit 1
fi

STRINGS_DUMP="$(mktemp)"
strings "$BIN" > "$STRINGS_DUMP" 2>/dev/null || true
if ! grep -Fq -- "$BUILT_ASSET" "$STRINGS_DUMP"; then
  echo "✗ GATE FAILED: binary does not embed $BUILT_ASSET — frontendDist was not bundled." >&2
  echo "  The binary would attempt to load devUrl and white-screen." >&2
  exit 1
fi
echo "✓ binary embeds $BUILT_ASSET via custom-protocol"

step "Gate 6/6: assemble, ad-hoc sign, and atomically install /Applications/LocalCode.app"
STAGE="/tmp/LocalCode-stage-$$.app"
rm -rf "$STAGE"
mkdir -p "$STAGE/Contents/MacOS" "$STAGE/Contents/Resources/daemon"

cp "$BIN" "$STAGE/Contents/MacOS/localcode"
chmod 755 "$STAGE/Contents/MacOS/localcode"

if [ ! -f "$TAURI/icons/icon.icns" ]; then
  echo "✗ GATE FAILED: missing $TAURI/icons/icon.icns." >&2
  exit 1
fi
cp "$TAURI/icons/icon.icns" "$STAGE/Contents/Resources/icon.icns"

cp -R "$DAEMON_STAGE/." "$STAGE/Contents/Resources/daemon/"

cat > "$STAGE/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>localcode</string>
  <key>CFBundleName</key>
  <string>LocalCode</string>
  <key>CFBundleDisplayName</key>
  <string>LocalCode</string>
  <key>CFBundleIdentifier</key>
  <string>com.kennethaman.localcode</string>
  <key>CFBundleVersion</key>
  <string>0.1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>LSMinimumSystemVersion</key>
  <string>10.15</string>
</dict>
</plist>
EOF

printf 'APPL????' > "$STAGE/Contents/PkgInfo"

codesign --force --deep --sign - "$STAGE"
codesign -vv "$STAGE"
echo "✓ staged bundle signed and verified"

# Gracefully quit any running LocalCode instance before replacing the bundle
if pgrep -f "/Applications/LocalCode.app/Contents/MacOS/localcode" >/dev/null 2>&1; then
  osascript -e 'tell application "LocalCode" to quit' 2>/dev/null || true
  sleep 1
  pkill -f "/Applications/LocalCode.app/Contents/MacOS/localcode" 2>/dev/null || true
  sleep 1
fi
# Stop any stale localcode daemon so the new app spawns the freshly staged daemon
pkill -f "resources/daemon/dist/daemon.js" 2>/dev/null || true
pkill -f "packages/core/dist/daemon.js" 2>/dev/null || true

APP_NEW="/Applications/.LocalCode-new-$$.app"
rm -rf "$APP_NEW"
cp -R "$STAGE" "$APP_NEW"
codesign --force --deep --sign - "$APP_NEW"
codesign -vv "$APP_NEW"

rm -rf "$APP"
mv "$APP_NEW" "$APP"
APP_NEW=""
rm -rf "$STAGE"
STAGE=""

echo ""
echo "✅ BUILD & INSTALL VERIFIED: $APP"
echo "   Launch with: open -a LocalCode"
