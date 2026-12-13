#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (C) 2026 Mousetap contributors
# Builds the QuickJS-ng LeetCode JS/TS debugger:
#   - native qjs_dbg binary into /tmp/lcdbg-build/qjs_dbg (or $LCDBG_NATIVE_OUT)
#   - wasm32-wasip1 reactor module into js-qjs/qjs_dbg.wasm
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NATIVE_OUT="${LCDBG_NATIVE_OUT:-/tmp/lcdbg-build}"
QJS_SRC="${QJS_SRC:-/home/user/.gemini/antigravity-cli/brain/6ee96054-f2f5-413c-848e-3bb3af426d0a/scratch/js-scan/quickjs-ng}"
WASI_SYSROOT="${WASI_SYSROOT:-/home/user/.gemini/antigravity-cli/brain/6ee96054-f2f5-413c-848e-3bb3af426d0a/scratch/wasi-sysroot}"
WASM_CLANG="${WASM_CLANG:-clang-22}"

if [[ ! -f "$QJS_SRC/quickjs.c" ]]; then
  echo "Cloning quickjs-ng into $QJS_SRC..."
  git clone --depth 1 https://github.com/quickjs-ng/quickjs.git "$QJS_SRC"
  git -C "$QJS_SRC" apply "$HERE/quickjs-debug.patch"
fi

SRCS=(
  "$QJS_SRC/quickjs.c"
  "$QJS_SRC/dtoa.c"
  "$QJS_SRC/libregexp.c"
  "$QJS_SRC/libunicode.c"
  "$HERE/qjs_dbg.c"
)

echo "==> Building native qjs_dbg -> $NATIVE_OUT/qjs_dbg"
mkdir -p "$NATIVE_OUT"
gcc -Os -D_GNU_SOURCE -I"$QJS_SRC" "${SRCS[@]}" -lm -lpthread -o "$NATIVE_OUT/qjs_dbg"

echo "==> Building wasm32-wasip1 reactor -> $HERE/qjs_dbg.wasm"
RT_LIB="$(find "$WASI_SYSROOT" -path '*wasm32-unknown-wasip1/libclang_rt.builtins.a' -o -path '*wasm32-wasip1/libclang_rt.builtins.a' | head -n 1)"
"$WASM_CLANG" \
  --target=wasm32-wasip1 \
  --sysroot="$WASI_SYSROOT" \
  -mexec-model=reactor \
  -Oz -DNDEBUG \
  -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS \
  -I"$QJS_SRC" \
  "${SRCS[@]}" \
  -nodefaultlibs \
  "$RT_LIB" \
  -lc -lm -lwasi-emulated-signal -lwasi-emulated-process-clocks \
  -Wl,--strip-all \
  -Wl,--allow-undefined \
  -o "$HERE/qjs_dbg.wasm"

echo "==> Done. qjs_dbg.wasm: $(stat -c '%s' "$HERE/qjs_dbg.wasm") bytes"
