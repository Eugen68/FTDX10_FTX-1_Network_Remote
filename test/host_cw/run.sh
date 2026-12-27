#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
node "$here/test_qsy.cjs"
node "$here/test_pitch.cjs"
node "$here/test_overlap.cjs"
node "$here/test_line_break.cjs"
node "$here/test_stitch.cjs"
