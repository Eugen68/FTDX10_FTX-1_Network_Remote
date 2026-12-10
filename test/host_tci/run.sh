#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -I"$here/../../main" \
    "$here/test_tci.c" "$here/../../main/tci_proto.c" -lm -o "$out/test_tci"
"$out/test_tci"
# The server's transmit logic (main/tci.c) against stubs of the HTTP server, the CAT client and tx.c
cc -std=gnu11 -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-function \
    -I"$here/stub" -I"$here/../host_cat/stub" -I"$here/../../main" \
    "$here/test_tci_server.c" "$here/../../main/tci_proto.c" "$here/../../main/net_acl.c" \
    "$here/../../main/rx_ring.c" -lm -o "$out/test_tci_server"
"$out/test_tci_server"
