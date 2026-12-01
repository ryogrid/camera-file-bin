#!/bin/sh
# Build the grid decoder WASM and place it next to this script, where
# src/decoder/gridDecoder.ts imports it via `./grid/grid_decoder.wasm?url`.
#
# Toolchain: a workspace-local Rust install is used when it exists
# (on Muse's VM); otherwise the environment's own toolchain is used
# as-is (CI runners, developer machines). Preset RUSTUP_HOME /
# CARGO_HOME always win.
set -e
if [ -d "$HOME/workspace/tools/rustup" ]; then
  export RUSTUP_HOME="${RUSTUP_HOME:-$HOME/workspace/tools/rustup}"
fi
if [ -d "$HOME/workspace/tools/cargo" ]; then
  export CARGO_HOME="${CARGO_HOME:-$HOME/workspace/tools/cargo}"
fi
if [ -n "$CARGO_HOME" ]; then
  export PATH="$CARGO_HOME/bin:$PATH"
fi
cd "$(dirname "$0")"
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/grid_decoder.wasm ./grid_decoder.wasm
ls -l ./grid_decoder.wasm
