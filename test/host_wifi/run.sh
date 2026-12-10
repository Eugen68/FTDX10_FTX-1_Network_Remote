#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -I"$here/../../main" \
    "$here/test_wifi_select.c" "$here/../../main/wifi_select.c" -o "$out/test_wifi_select"
"$out/test_wifi_select"
