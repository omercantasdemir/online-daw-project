#!/usr/bin/env bash
# Builds the audio core (../wasm) for the browser into public/wasm/ (daw.js + daw_bg.wasm).
# Installs Rust and wasm-bindgen-cli first when they're missing (Vercel's build image has neither).
set -euo pipefail
cd "$(dirname "$0")/../../wasm"

if ! command -v cargo >/dev/null; then
  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
  # shellcheck disable=SC1091
  . "$HOME/.cargo/env"
fi
rustup target add wasm32-unknown-unknown

# The CLI must match the wasm-bindgen crate version in Cargo.lock exactly.
want=$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/[^0-9.]/, ""); print; exit }' Cargo.lock)
have=$(wasm-bindgen --version 2>/dev/null | awk '{ print $2 }' || true)
if [ "$have" != "$want" ]; then
  cargo install --locked wasm-bindgen-cli --version "$want"
fi

cargo build --locked --release --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir ../web/public/wasm --out-name daw \
  target/wasm32-unknown-unknown/release/daw_wasm.wasm
ls -l ../web/public/wasm
