#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -I"$here/../host_log_udp/stub" -I"$here/../../main" \
    "$here/test_net_cfg.c" "$here/../../main/net_cfg.c" "$here/../../main/net_acl.c" -o "$out/test_net_cfg"
"$out/test_net_cfg"
