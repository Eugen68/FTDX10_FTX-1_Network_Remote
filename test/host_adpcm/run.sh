#!/bin/sh
# SPDX-License-Identifier: MIT
# The board's ADPCM encoder (main/adpcm.c) against the page's decoder (main/index.html). Needs gcc and Node.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -I"$here/../../main" "$here/gen.c" "$here/../../main/adpcm.c" -lm -o "$out/gen"
"$out/gen" "$out"
node "$here/test_adpcm.cjs" "$out"
