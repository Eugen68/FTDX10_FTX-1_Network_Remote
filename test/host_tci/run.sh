#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -I"$here/../../main" \
    "$here/test_tci.c" "$here/../../main/tci_proto.c" -lm -o "$out/test_tci"
"$out/test_tci"
