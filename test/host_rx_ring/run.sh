#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# The receive audio ring shared by several listeners (main/rx_ring.c): independent readers, a lapped reader,
# and one writer with several reader threads at once. Needs a C11 compiler with threads (gcc or clang).
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=c11 -D_DEFAULT_SOURCE -O2 -Wall -Wextra -Werror -pthread -I"$here/../../main" "$here/test_rx_ring.c" "$here/../../main/rx_ring.c" -o "$out/t"
"$out/t"
