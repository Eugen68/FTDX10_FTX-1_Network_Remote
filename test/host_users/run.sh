#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# User accounts (main/pw_hash.c, user_db.c, user_api.c, auth_session.c, net_acl.c): PBKDF2-SHA256 against known
# vectors, the user table rules, the request parser, login sessions, the lock-out and the CIDR lists. mbedtls is
# replaced by a plain SHA-256 (md_shim.c). Needs a C11 compiler.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
m="$here/../../main"
cc -std=c11 -D_DEFAULT_SOURCE -O2 -Wall -Wextra -Werror -I"$here" -I"$m" "$here/test_users.c" "$here/md_shim.c" \
   "$m/pw_hash.c" "$m/user_db.c" "$m/user_api.c" "$m/auth_session.c" "$m/net_acl.c" -o "$out/t"
"$out/t"
