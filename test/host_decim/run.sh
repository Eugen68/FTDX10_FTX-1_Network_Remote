#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# The board's stream decimator (main/web_server.c: 48 kHz to 24, 16 or 8 kHz), compiled from the production code:
# pass band, what folds back below the new Nyquist, and any split of the USB reads.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
root="$here/../.."
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
{
    grep -E '^#define (USB_READ_BYTES|DECIM_TAPS|DECIM_TAPS_MAX|DECIM_TAPS_FOR\(factor\)|DECIM_MAX_CHANNELS) ' "$root/main/web_server.c" |
        sed 's|//.*||'
    awk '/^\/\/ Decimator state/,/^static void fifo_write/' "$root/main/web_server.c" | sed '$d'
} > "$out/decim.inc"
cc -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -Wno-unused-variable -I"$out" "$here/test_decim.c" -lm -o "$out/t"
"$out/t"
