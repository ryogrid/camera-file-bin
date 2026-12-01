#!/bin/sh
# Build the grid decoder WASM and place it next to this script, where
# src/decoder/gridDecoder.ts imports it via `./grid/grid_decoder.wasm?url`.
#
# Toolchain: the workspace-local Rust install is used when present
# (RUSTUP_HOME/CARGO_HOME may be preset to override).
set -e
export RUSTUP_HOME="${RUSTUP_HOME:-$HOME/workspace/tools/rustup}"
export CARGO_HOME="${CARGO_HOME:-$HOME/workspace/tools/cargo}"
export PATH="$CARGO_HOME/bin:$PATH"
cd "$(dirname "$0")"
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/grid_decoder.wasm ./grid_decoder.wasm
ls -l ./grid_decoder.wasm
