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
STAGE_DIR=""
APP_OLD=""
cleanup() {
  [ -n "$STRINGS_DUMP" ] && rm -f "$STRINGS_DUMP" || true
  if [ -n "$APP_OLD" ] && [ -e "$APP_OLD" ] && [ ! -e "$APP" ]; then
    mv "$APP_OLD" "$APP" 2>/dev/null || true
  fi
  [ -n "$STAGE_DIR" ] && rm -rf "$STAGE_DIR" || true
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
mkdir -p "$DAEMON_STAGE/dist" "$DAEMON_STAGE/node_modules"

cp -R "$CORE/dist/." "$DAEMON_STAGE/dist/"
find "$DAEMON_STAGE/dist" -name '*.test.*' -delete
cp "$CORE/package.json" "$DAEMON_STAGE/package.json"

node - "$CORE/package.json" "$ROOT" "$CORE" "$DAEMON_STAGE/node_modules" <<'NODE'
const fs = require("fs");
const path = require("path");

const [corePkgPath, rootDir, coreDir, destRoot] = process.argv.slice(2);
const corePkg = JSON.parse(fs.readFileSync(corePkgPath, "utf8"));
const queue = Object.keys(corePkg.dependencies || {});
const copied = new Set();

function findPkg(name) {
  for (const base of [path.join(coreDir, "node_modules"), path.join(rootDir, "node_modules")]) {
    const candidate = path.join(base, name);
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return candidate;
    }
  }
  return null;
}

while (queue.length > 0) {
  const name = queue.shift();
  if (copied.has(name)) continue;
  const src = findPkg(name);
  if (!src) {
    console.error(`✗ GATE FAILED: could not find runtime dependency '${name}' in node_modules.`);
    process.exit(1);
  }
  const dest = path.join(destRoot, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, dereference: true });
  copied.add(name);

  const depPkg = JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8"));
  for (const transitive of Object.keys(depPkg.dependencies || {})) {
    if (!copied.has(transitive)) {
      queue.push(transitive);
    }
  }
}
NODE

if [ ! -f "$DAEMON_STAGE/dist/daemon.js" ] || [ ! -f "$DAEMON_STAGE/package.json" ]; then
  echo "✗ GATE FAILED: staged daemon is incomplete under $DAEMON_STAGE." >&2
  exit 1
fi
echo "✓ self-contained daemon staged at $DAEMON_STAGE"

step "Gate 4/6: cargo build --release --features custom-protocol"
( cd "$TAURI" && cargo build --release --features custom-protocol )
if [ ! -x "$BIN" ]; then
  echo "✗ GATE FAILED: release binary not found at $BIN." >&2
  exit 1
fi
echo "✓ release binary compiled: $BIN"

step "Gate 5/6: verify custom-protocol feature & embedded UI asset"
if ! grep -Eq '^custom-protocol[[:space:]]*=[[:space:]]*\[[^]]*"tauri/custom-protocol"' "$TAURI/Cargo.toml"; then
  echo "✗ GATE FAILED: src-tauri/Cargo.toml must declare custom-protocol = [\"tauri/custom-protocol\"]." >&2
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
APP_VERSION="$(node -e 'const fs = require("fs"); const v = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version; if (!v) process.exit(1); console.log(v);' "$TAURI/tauri.conf.json")"
if [ -z "$APP_VERSION" ]; then
  echo "✗ GATE FAILED: could not read version from $TAURI/tauri.conf.json." >&2
  exit 1
fi

STAGE_DIR="$(mktemp -d /Applications/.LocalCode-stage.XXXXXX)"
STAGE="$STAGE_DIR/LocalCode.app"
mkdir -p "$STAGE/Contents/MacOS" "$STAGE/Contents/Resources/daemon"

cp "$BIN" "$STAGE/Contents/MacOS/localcode"
chmod 755 "$STAGE/Contents/MacOS/localcode"

if [ ! -f "$TAURI/icons/icon.icns" ]; then
  echo "✗ GATE FAILED: missing $TAURI/icons/icon.icns." >&2
  exit 1
fi
cp "$TAURI/icons/icon.icns" "$STAGE/Contents/Resources/icon.icns"

cp -R "$DAEMON_STAGE/." "$STAGE/Contents/Resources/daemon/"

cat > "$STAGE/Contents/Info.plist" <<EOF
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
  <string>${APP_VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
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
echo "✓ staged bundle signed and verified (v${APP_VERSION})"

# Gracefully quit any running LocalCode instance before replacing the bundle
if pgrep -f "/Applications/LocalCode.app/Contents/MacOS/localcode" >/dev/null 2>&1; then
  osascript -e 'tell application "LocalCode" to quit' 2>/dev/null || true
  for _ in 1 2 3 4 5; do
    pgrep -f "/Applications/LocalCode.app/Contents/MacOS/localcode" >/dev/null 2>&1 || break
    sleep 0.4
  done
  pkill -f "/Applications/LocalCode.app/Contents/MacOS/localcode" 2>/dev/null || true
fi
# Stop any stale localcode daemon so the new app spawns the freshly staged daemon
pkill -if "resources/daemon/dist/daemon.js" 2>/dev/null || true
pkill -f "packages/core/dist/daemon.js" 2>/dev/null || true
for _ in 1 2 3 4 5; do
  if ! pgrep -f "/Applications/LocalCode.app/Contents/MacOS/localcode" >/dev/null 2>&1 \
     && ! pgrep -if "resources/daemon/dist/daemon.js" >/dev/null 2>&1; then
    break
  fi
  sleep 0.4
done

# Atomic swap with backup/rollback
if [ -e "$APP" ]; then
  APP_OLD="/Applications/.LocalCode-old-$$.app"
  rm -rf "$APP_OLD"
  mv "$APP" "$APP_OLD"
fi
if mv "$STAGE" "$APP"; then
  if [ -n "$APP_OLD" ]; then
    rm -rf "$APP_OLD"
    APP_OLD=""
  fi
else
  echo "✗ GATE FAILED: could not move staged bundle into $APP; rolling back." >&2
  if [ -n "$APP_OLD" ] && [ -e "$APP_OLD" ]; then
    mv "$APP_OLD" "$APP" || true
    APP_OLD=""
  fi
  exit 1
fi
rm -rf "$STAGE_DIR"
STAGE_DIR=""

echo ""
echo "✅ BUILD & INSTALL VERIFIED: $APP"
echo "   Launch with: open -a LocalCode"
