#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# The TCI protocol without I/O (main/tci_proto.c): commands, state, answers, RX audio blocks, TX audio conversion
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -I"$here/../../main" \
    "$here/test_tci.c" "$here/../../main/tci_proto.c" -lm -o "$out/test_tci"
"$out/test_tci"
# The receive-only server (main/tci.c) against stubs of the HTTP server, the CAT client and the RX audio hub
cc -std=gnu11 -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-function \
    -I"$here/stub" -I"$here/../host_cat/stub" -I"$here/../../main" \
    "$here/test_tci_server.c" "$here/../../main/tci_proto.c" -lm -o "$out/test_tci_server"
"$out/test_tci_server"
