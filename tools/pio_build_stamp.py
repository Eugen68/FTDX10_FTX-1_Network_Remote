# SPDX-License-Identifier: GPL-3.0-only
# PlatformIO pre-script: build_info.c carries __DATE__ / __TIME__, the page's ETag. The CMake build recompiles it
# on every change (main/CMakeLists.txt, OBJECT_DEPENDS), but PlatformIO compiles ESP-IDF with SCons, which does
# not see that; the stamp then stayed at the last clean build and browsers kept the old page (304). Removing the
# object before each build makes SCons compile it again.
import os

Import("env")  # noqa: F821 (provided by PlatformIO)

obj = os.path.join(env.subst("$BUILD_DIR"), "main", "build_info.c.o")  # noqa: F821
if os.path.exists(obj):
    os.remove(obj)
