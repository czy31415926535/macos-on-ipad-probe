#!/bin/bash
# Build a device .ipa for later signing with the user's Apple account.
# The GitHub job provides an isolated directory for transient build files.
set -euo pipefail
cd "$(dirname "$0")/.."
# Vite loads these raw imports from the companion source directory.
# Catch an incomplete checkout before downloading or compiling dependencies.
for asset in ../uikit/README.md ../uikit/examples/Navigation.py; do
  test -s "$asset" || { echo "Missing upstream source asset: $asset" >&2; exit 1; }
done
: "${RUNNER_TEMP:?Expected an isolated macOS runner}"
base=$(mktemp -d "$RUNNER_TEMP/terrarium-work.XXXXXX")
trap 'rm -rf "$base"' EXIT
export TMPDIR="$base/tmp/"
export UV_CACHE_DIR="$base/uv-cache"
export UV_PYTHON_INSTALL_DIR="$base/uv-python"
mkdir -p "$TMPDIR"
out="$RUNNER_TEMP/terrarium-delivery"
mkdir -p "$out"

uname -m
xcodebuild -version
xcrun --sdk iphoneos --show-sdk-version
node --version
for tool in rustup wasm-pack cmake uv; do
  command -v "$tool" >/dev/null || { echo "Missing build tool: $tool" >&2; exit 1; }
done

# GitHub Actions gets a fresh checkout; executable modes also need to work
# when the source archive was initially unpacked on Windows.
bash scripts/fetch-pyodide.sh
uv run --script scripts/build-docs.py
bash scripts/build-ty.sh
PLATFORMS=iphoneos bash scripts/build-git.sh
(cd web && npm ci --no-audit --no-fund && npm run build)

if ! xcodebuild -project ios/Terrarium.xcodeproj -scheme Terrarium -configuration Release \
    -destination 'generic/platform=iOS' -derivedDataPath "$base/derived" \
    CODE_SIGNING_ALLOWED=NO DEVELOPMENT_TEAM= PRODUCT_BUNDLE_IDENTIFIER=com.ipadworkbench.terrarium \
    INFOPLIST_KEY_CFBundleDisplayName='Terrarium Homework' MARKETING_VERSION=3.0.0 CURRENT_PROJECT_VERSION=20261214.3 \
    build > "$out/xcodebuild.log" 2>&1; then
  grep -E 'error:|warning:' "$out/xcodebuild.log" | tail -25 || true
  tail -8 "$out/xcodebuild.log"
  exit 1
fi

mkdir -p "$base/package/Payload"
app="$base/package/Payload/Terrarium.app"
cp -R "$base/derived/Build/Products/Release-iphoneos/Terrarium.app" "$app"
cp ../LICENSE "$app/Terrarium-LICENSE.txt"
plutil -lint "$app/Info.plist"
test "$(plutil -extract CFBundleIdentifier raw -o - "$app/Info.plist")" = com.ipadworkbench.terrarium
test "$(plutil -extract UIDeviceFamily.1 raw -o - "$app/Info.plist")" = 2
test "$(lipo -archs "$app/Terrarium")" = arm64
for f in PrivacyInfo.xcprivacy web/licenses.json web/runtimes.json web/engine.html web/editor.html; do
  test -s "$app/$f" || { echo "Missing app resource: $f" >&2; exit 1; }
done
strings "$app/Terrarium" > "$base/strings.txt"
if grep -qE '_killWebContentProcess|UIKeyboardImpl|addInputString:|_elementDidFocus|_updateTextInputTraits|_setEnabled:forFeature:' "$base/strings.txt"; then
  echo 'Release binary contains a self-test or private WebKit hook' >&2
  exit 1
fi

codesign --force --sign - "$app"
codesign --verify --strict "$app"
ipa=Terrarium-Homework-for-development-signing.ipa
(cd "$base/package" && zip -qry "$out/$ipa" Payload)
(cd "$out" && test -s "$ipa" && unzip -tq "$ipa" && shasum -a 256 "$ipa" > SHA256SUMS.txt)
