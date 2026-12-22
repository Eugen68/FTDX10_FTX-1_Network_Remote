#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cc -std=gnu11 -Wall -Wextra -Werror -DTLS_GATE_HOST_TEST -I"$root/main" \
   "$root/test/host_tls_gate/test_tls_gate.c" "$root/main/tls_gate.c" -o "$out/test_tls_gate"
"$out/test_tls_gate"
