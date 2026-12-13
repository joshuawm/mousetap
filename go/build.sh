#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (C) 2026 Mousetap contributors
# Builds the Go (yaegi) LeetCode debugger:
#   - native go_dbg binary (for go/test_go_dbg.mjs) into /tmp/lcdbg-build/
#   - js/wasm go_dbg.wasm served by assets/serve.mjs from go/
#
# wasm_exec.js must match the installed Go version, so it is copied from
# $(go env GOROOT)/lib/wasm/wasm_exec.js.
#
# Usage: ./build.sh            (build everything)
#        OFFLINE=1 ./build.sh  (pass GOFLAGS=-mod=mod GOPROXY=off)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NATIVE_OUT="${LCDBG_NATIVE_OUT:-/tmp/lcdbg-build}"

if [[ "${OFFLINE:-0}" == "1" ]]; then
  export GOFLAGS="-mod=mod"
  export GOPROXY=off
fi

cd "$HERE"

echo "==> go mod tidy"
go mod tidy

echo "==> Building native go_dbg -> $NATIVE_OUT/go_dbg"
mkdir -p "$NATIVE_OUT"
go build -trimpath -o "$NATIVE_OUT/go_dbg" .

echo "==> Building js/wasm go_dbg.wasm"
GOOS=js GOARCH=wasm go build -trimpath -ldflags="-s -w" -o "$HERE/go_dbg.wasm" .

WASM_EXEC="$(go env GOROOT)/lib/wasm/wasm_exec.js"
if [[ ! -f "$WASM_EXEC" ]]; then
  WASM_EXEC="$(go env GOROOT)/misc/wasm/wasm_exec.js"
fi
cp "$WASM_EXEC" "$HERE/wasm_exec.js"

echo "==> Done. wasm: $(stat -c '%s' "$HERE/go_dbg.wasm") bytes"
echo "    native test binary: $NATIVE_OUT/go_dbg"
echo "    run tests: node $HERE/test_go_dbg.mjs"
echo "    run bench: node $HERE/bench_go_dbg.mjs"
