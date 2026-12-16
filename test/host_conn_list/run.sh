#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -DCONN_LIST_HOST -I"$here/../../main" \
    "$here/test_conn_list.c" "$here/../../main/conn_list.c" -lpthread -o "$out/test_conn_list"
"$out/test_conn_list"
