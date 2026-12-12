#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Build /data/lc-debug/assets/lang-swift.erofs + swift-frontend.wasm.dr via WASI Swift 6.3.3.
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node --experimental-wasm-jspi "$SCRIPT_DIR/make_swift_erofs.mjs" "$@"
