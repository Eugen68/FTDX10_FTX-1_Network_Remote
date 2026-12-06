#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -I"$here/../../main" \
    "$here/test_wavelog.c" "$here/../../main/wavelog_proto.c" \
    "$here/../../main/wavelog_cfg.c" "$here/../../main/net_acl.c" -lm -o "$out/test_wavelog"
"$out/test_wavelog"
