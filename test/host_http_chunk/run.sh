#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# The audio stream's in-place HTTP chunk framing (main/http_chunk.c), parsed back as a client would.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -I"$here/../../main" "$here/test_http_chunk.c" "$here/../../main/http_chunk.c" -o "$out/t"
"$out/t"
