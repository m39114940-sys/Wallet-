#!/usr/bin/env bash
set -euo pipefail

# Upstream tendermint-rs v0.40.1 commit. This is deliberately pinned to the
# same protocol generation as the CometBFT v0.40.1 Go prototype.
readonly UPSTREAM_TAG="v0.40.1"
readonly UPSTREAM_COMMIT="6cc391c80ae988615508bd87285571ba130b604c"
readonly UPSTREAM_REPOSITORY="https://github.com/cometbft/tendermint-rs.git"

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
output_dir="$repo_root/node/vendor/cometbft-light-client"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

if ! command -v wasm-pack >/dev/null 2>&1; then
  echo "wasm-pack is required (CI pins 0.13.1; install it with: cargo install wasm-pack --locked --version 0.13.1)" >&2
  exit 1
fi
if ! rustup target list --installed | grep -qx "wasm32-unknown-unknown"; then
  echo "Rust target wasm32-unknown-unknown is required (run: rustup target add wasm32-unknown-unknown)" >&2
  exit 1
fi

git -C "$tmp_dir" init --quiet
git -C "$tmp_dir" remote add origin "$UPSTREAM_REPOSITORY"
git -C "$tmp_dir" fetch --quiet --depth=1 origin "refs/tags/$UPSTREAM_TAG:refs/tags/$UPSTREAM_TAG"
git -C "$tmp_dir" checkout --quiet --detach "refs/tags/$UPSTREAM_TAG"

actual_commit="$(git -C "$tmp_dir" rev-parse HEAD)"
if [[ "$actual_commit" != "$UPSTREAM_COMMIT" ]]; then
  echo "unexpected tendermint-rs source commit: $actual_commit" >&2
  exit 1
fi

rm -rf "$output_dir"
mkdir -p "$output_dir"
wasm-pack build "$tmp_dir/light-client-js" \
  --target nodejs \
  --release \
  --out-dir "$output_dir"

test -s "$output_dir/tendermint_light_client_js.js"
test -s "$output_dir/tendermint_light_client_js_bg.wasm"
echo "Built tendermint-light-client-js $UPSTREAM_TAG from $UPSTREAM_COMMIT"
