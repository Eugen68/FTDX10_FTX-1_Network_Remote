# SPDX-License-Identifier: GPL-3.0-only
"""Gzip one file for the firmware (deterministic: no name, no time), used by main/CMakeLists.txt."""
import gzip
import sys

src, dst = sys.argv[1], sys.argv[2]
with open(src, 'rb') as f:
    data = f.read()
with open(dst, 'wb') as f:
    f.write(gzip.compress(data, compresslevel=9, mtime=0))
