#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# The CW keyer's element frames and the board's timeline (main/cw_sched.c): parse checks, the burst delay,
# late elements, bursts after bursts, STOP, the line state and its edges.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -I"$here/../../main" "$here/test_cw_keyer.c" "$here/../../main/cw_sched.c" -o "$out/t"
"$out/t"
cc -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -I"$here/../../main" "$here/test_cw_cfg.c" "$here/../../main/cw_cfg.c" -o "$out/c"
"$out/c"
