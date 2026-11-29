#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

out=${T:-$(mktemp -d)}
mkdir -p "$out"
out=$(cd "$out" && pwd)
build=$(mktemp -d)
project="$build/PDFViewReader.xcodeproj"
result="$out/PDFViewReader.xcresult"

ruby create_project.rb "$project"
python3 - "$out/selected-device.json" <<'PY'
import json
import re
import subprocess
import sys
from pathlib import Path

data = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "devices", "available", "--json"]))
candidates = []
for runtime, devices in data["devices"].items():
    version = re.search(r"\.iOS-(\d+(?:-\d+)*)$", runtime)
    if not version:
        continue
    release = tuple(map(int, version[1].split("-")))
    for device in devices:
        if device.get("isAvailable") and device["name"].startswith("iPad"):
            name = device["name"]
            preferred = ("Air" in name and "M4" in name, "Air" in name)
            candidates.append(((release, preferred, name), runtime, device))
if not candidates:
    raise SystemExit("No available iPad Simulator runtime")
_, runtime, device = max(candidates, key=lambda candidate: candidate[0])
selection = {"name": device["name"], "runtime": runtime, "udid": device["udid"]}
Path(sys.argv[1]).write_text(json.dumps(selection, indent=2) + "\n", encoding="utf-8")
print(f"Selected {device['name']} with {runtime}")
PY
device=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["udid"])' "$out/selected-device.json")

if xcodebuild test -project "$project" -scheme PDFViewReader \
    -destination "platform=iOS Simulator,id=$device" -parallel-testing-enabled NO \
    -derivedDataPath "$build/DerivedData" -resultBundlePath "$result" CODE_SIGNING_ALLOWED=NO; then
    status=0
else
    status=$?
fi

if [[ -d "$result" ]]; then
    xcrun xcresulttool get test-results summary --path "$result" > "$out/test-summary.json"
    ditto -c -k --keepParent "$result" "$out/PDFViewReader.xcresult.zip"
fi
exit "$status"
