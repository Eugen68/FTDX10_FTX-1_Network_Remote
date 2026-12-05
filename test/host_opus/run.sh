#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# The Opus receive stream's framing (main/opus_pack.h) against the page's parser, and the page's decimator.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -I"$here/../../main" "$here/gen.c" -o "$out/gen"
"$out/gen" "$out"
node "$here/test_opus.cjs" "$out"
