#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
data="$here/data"
mkdir -p "$data"
rm -f "$data/cty.dat" "$data/master.scp" "$data/android_callsigns.txt"
commit=be00a709e2cc16dbb4eb59c16e0c491cfd89239f
base="https://cdn.jsdelivr.net/gh/Eugen68/HamCallsign@$commit/src/HamCallsign/Data"
download_ok=1
fetch_checked() {
  url=$1 file=$2 expected=$3
  if ! curl -fsSL --retry 1 "$url" -o "$file"; then return 1; fi
  actual=$(sha256sum "$file" | awk '{print $1}')
  [ "$actual" = "$expected" ] || { rm -f "$file"; echo "host_calls: checksum mismatch for $(basename "$file")" >&2; return 1; }
}
if ! fetch_checked "$base/cty.dat" "$data/cty.dat" "a721943c597551a6c9b8bc358d10cd3767d507df68a55738b8a51923013ec487"; then
  download_ok=0
fi
if ! fetch_checked "$base/master.scp" "$data/master.scp" "0e7cf17797bd02c3c652dcfdcab30fd0c69ddbefcadee265840d174eb5382c47"; then
  download_ok=0
fi
golden_url="https://raw.githubusercontent.com/Eugen68/HamCallsign/$commit/tests/HamCallsign.Tests/Golden/android_callsigns.txt"
if ! curl -fsSL --retry 1 "$golden_url" -o "$data/android_callsigns.txt"; then
  rm -f "$data/android_callsigns.txt"
  download_ok=0
fi
if [ "$download_ok" -eq 0 ]; then
  echo "host_calls: offline or download failed; database and/or Android golden parity will be explicitly skipped"
fi
node "$here/test_calls.cjs"
node "$here/test_cw_repair.cjs"
