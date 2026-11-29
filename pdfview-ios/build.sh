#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

out=${T:-$(mktemp -d)}
mkdir -p "$out"
out=$(cd "$out" && pwd)
staging=$(mktemp -d "$out/package.XXXXXX")
app="$staging/Payload/PDFViewReader.app"
mkdir -p "$app"
sdk=$(xcrun --sdk iphoneos --show-sdk-path)

xcrun --sdk iphoneos swiftc -sdk "$sdk" -target arm64-apple-ios17.0 \
    -swift-version 5 -parse-as-library -O Sources/*.swift -o "$app/PDFViewReader"
cp Info.plist "$app/Info.plist"
cp LICENSE "$app/PDFView-LICENSE.txt"
plutil -lint "$app/Info.plist"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
(cd "$staging" && zip -qry PDFViewReader-for-development-signing.ipa Payload)
mv "$staging/PDFViewReader-for-development-signing.ipa" "$out/"
printf '%s\n' "$out/PDFViewReader-for-development-signing.ipa"
