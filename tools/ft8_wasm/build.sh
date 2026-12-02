#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
# Rebuild main/ft8.wasm from ft8-rs at the commit pinned in Cargo.toml (needs Rust and the
# wasm32-unknown-unknown target: rustup target add wasm32-unknown-unknown).
set -euo pipefail
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
cargo build --release --target wasm32-unknown-unknown --manifest-path "$here/Cargo.toml"
cp "$here/target/wasm32-unknown-unknown/release/ft8_wasm.wasm" "$here/../../main/ft8.wasm"
ls -l "$here/../../main/ft8.wasm"
