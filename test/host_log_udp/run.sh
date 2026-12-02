#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -I"$here/stub" -I"$here/../../main" \
    "$here/test_log_udp.c" "$here/../../main/log_udp.c" -o "$out/test_log_udp"
"$out/test_log_udp"
