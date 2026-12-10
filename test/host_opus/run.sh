#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# The board's Opus packetizer (main/opus_packet.c, with a stand-in codec) against the page's parser (main/web/).
# Needs gcc and Node.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -I"$here/../../main" "$here/gen.c" "$here/../../main/opus_packet.c" -o "$out/gen"
"$out/gen" "$out"
node "$here/test_opus.cjs" "$out"
