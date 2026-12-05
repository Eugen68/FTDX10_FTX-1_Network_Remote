#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# The audio stream's FIFO between the USB reader and the sender (main/web_server.c): read, fill and the trim that
# keeps only the latest audio after a stalled send, compiled from the production code against small stubs.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
root="$here/../.."
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
sed -n '/^typedef struct {$/{N;/uint8_t \*data;/{:a;N;/} audio_fifo_t;/!ba;p}}' "$root/main/web_server.c" > "$out/fifo.inc"
sed -n '/^static size_t fifo_fill(/,/^\/\*\* Drains the radio/ {
    /^\/\*\* Drains the radio/d
    p
}' "$root/main/web_server.c" >> "$out/fifo.inc"
cc -std=c11 -Wall -Wextra -Werror -I"$out" "$here/test_stream_fifo.c" -o "$out/t"
"$out/t"
