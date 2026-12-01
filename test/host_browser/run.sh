#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
node "$here/test_antenna_tuner.cjs"
node "$here/test_tx_backlog.cjs"
node "$here/test_mic_chain.cjs"
node "$here/test_ft8_log.cjs"
node "$here/test_ft8_autoseq.cjs"
node "$here/test_ft8_country.cjs"
