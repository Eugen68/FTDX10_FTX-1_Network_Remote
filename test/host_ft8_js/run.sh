#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
# The browser FT8 decoder (main/web/workers/ft8_worker.js) on frames packed by the board's encoder:
# full slot, and the quick pass of an automatic QSO on audio cut after the last data symbol.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -I"$root/main" -I"$root/components/ft8_lib" \
   "$root/test/host_ft8_js/gen.c" "$root/main/ft8_wave.c" \
   "$root/components/ft8_lib"/ft8/{constants,crc,encode,message,text}.c -lm -o "$out/gen"
"$out/gen" "YO9VA DL1ABC JO62" "CQ R3DQB KO94" "SP5QQ EA1XYZ IN73" "YO9VA DL1ABC R-07" > "$out/tones.txt"
node "$root/test/host_ft8_js/test_decode.cjs" "$out/tones.txt"
