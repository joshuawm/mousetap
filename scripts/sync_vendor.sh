#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Populates extension/vendor/ (gitignored) with everything the side panel
# dynamically imports:
#
#   extension/vendor/go/        go_adapter.mjs, wasm_exec.js (from go/),
#                               plus go/go_dbg.wasm built by go/build.sh when
#                               that script exists (and go_dbg.wasm is absent
#                               or --build is passed).
#   extension/vendor/unkernel/  web.js (the unkernel browser SDK bundled from
#                               $UNKERNEL_DIR/js/web.ts) and
#                               web-wasi-entry.js (the WASI worker entry bundled
#                               from $UNKERNEL_DIR/js/web/web-wasi-entry.ts),
#                               plus the shared chunks rolldown emits for web.js
#                               (load-*.js, net-tunnel-*.js, client-*.js,
#                               vk-host-*.js, vk-shader-*.js), unkernel.wasm,
#                               and available distro images from assets/.
#
# Usage: scripts/sync_vendor.sh [--build]   (run from the repository root or
# anywhere; paths are resolved relative to this script)
#
# Environment:
#   UNKERNEL_DIR  path to an unkernel checkout (default: /data/unkernel).
#                 The extension bundles the SDK from its source with the
#                 rolldown binary from unkernel's node_modules (the upstream
#                 `pnpm build` produces dist/web.mjs, which needs a Zig/WASI
#                 kernel build first, so we bundle js/web.ts directly instead:
#                 equivalent code, no kernel toolchain required).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR="$ROOT/extension/vendor"
GO_DIR="$ROOT/go"
BUILD_WASM=0
for arg in "$@"; do
  case "$arg" in
    --build) BUILD_WASM=1 ;;
    *) echo "usage: $0 [--build]" >&2; exit 2 ;;
  esac
done

command -v node >/dev/null || { echo "error: node is required" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Go adapter
# ---------------------------------------------------------------------------
mkdir -p "$VENDOR/go"
for f in go_adapter.mjs wasm_exec.js; do
  if [[ -f "$GO_DIR/$f" ]]; then
    cp "$GO_DIR/$f" "$VENDOR/go/$f"
  else
    echo "warning: $GO_DIR/$f not found; skipping" >&2
  fi
done

if [[ ! -f "$GO_DIR/go_dbg.wasm" || "$BUILD_WASM" == 1 ]]; then
  if [[ -f "$GO_DIR/build.sh" ]]; then
    echo "==> Building go/go_dbg.wasm via go/build.sh"
    (cd "$GO_DIR" && bash build.sh)
  elif [[ ! -f "$GO_DIR/go_dbg.wasm" ]]; then
    echo "warning: $GO_DIR/go_dbg.wasm missing and go/build.sh not present; " \
      "the Go adapter will fail at start with a fetch error" >&2
  fi
fi
if [[ -f "$GO_DIR/go_dbg.wasm" ]]; then
  cp "$GO_DIR/go_dbg.wasm" "$VENDOR/go/go_dbg.wasm"
fi

# ---------------------------------------------------------------------------
# unkernel browser SDK
# ---------------------------------------------------------------------------
UNKERNEL_DIR="${UNKERNEL_DIR:-/data/unkernel}"
if [[ ! -d "$UNKERNEL_DIR" ]]; then
  echo "error: UNKERNEL_DIR=$UNKERNEL_DIR does not exist" >&2
  exit 1
fi
ROLLODOWN="$UNKERNEL_DIR/node_modules/.pnpm/node_modules/.bin/rolldown"
if [[ ! -x "$ROLLODOWN" ]]; then
  # Fall back to a rolldown on PATH (npx/bunx also work if launched manually).
  ROLLODOWN="$(command -v rolldown || true)"
fi
if [[ -z "$ROLLODOWN" ]]; then
  echo "error: rolldown not found. Run 'pnpm install' in $UNKERNEL_DIR first, " \
    "or put rolldown on PATH." >&2
  exit 1
fi

mkdir -p "$VENDOR/unkernel"
echo "==> Bundling $UNKERNEL_DIR/js/web.ts -> $VENDOR/unkernel/web.js"
(cd "$UNKERNEL_DIR" && "$ROLLODOWN" js/web.ts --format esm \
  --dir "$VENDOR/unkernel" --platform browser)

# The bundle locates its WASI worker at ./web-wasi-entry.ts (the source layout);
# we ship it compiled as web-wasi-entry.js, so point the URL at the .js file.
sed -i 's|web-wasi-entry\.ts|web-wasi-entry.js|g' "$VENDOR/unkernel/web.js"

echo "==> Bundling $UNKERNEL_DIR/js/web/web-wasi-entry.ts -> $VENDOR/unkernel/web-wasi-entry.js"
(cd "$UNKERNEL_DIR" && "$ROLLODOWN" js/web/web-wasi-entry.ts --format esm \
  --file "$VENDOR/unkernel/web-wasi-entry.js" --platform browser)

KERNEL_WASM="$UNKERNEL_DIR/vendor/build/bundle/unkernel.wasm"
if [[ ! -f "$KERNEL_WASM" ]]; then
  KERNEL_WASM="$UNKERNEL_DIR/web/kernel/unkernel.wasm"
fi
if [[ -f "$KERNEL_WASM" ]]; then
  echo "==> Copying unkernel.wasm into the extension"
  cp "$KERNEL_WASM" "$VENDOR/unkernel/unkernel.wasm"
else
  echo "warning: unkernel.wasm not found under $UNKERNEL_DIR; Python/Java/C/C++/Rust debugging will be unavailable" >&2
fi

for image in base-thin.erofs lang-java.erofs lang-cpp.erofs lang-rust.erofs lang-php.erofs lang-ruby.erofs lang-csharp.erofs lang-kotlin.erofs lang-dart.erofs lang-swift.erofs lang-beam.erofs lang-racket.erofs lang-scala.erofs; do
  if [[ -f "$ROOT/assets/$image" ]]; then
    echo "==> Copying $image into the extension"
    cp "$ROOT/assets/$image" "$VENDOR/unkernel/$image"
  else
    echo "warning: assets/$image not found; its unkernel language runtime will be unavailable" >&2
  fi
done

rm -f "$VENDOR/unkernel"/snap-*.kwsnap.gz "$VENDOR/unkernel"/snap-*.kwsnap.dr
for snap in snap-python.kwsnap.dr snap-java.kwsnap.dr snap-cpp.kwsnap.dr snap-rust.kwsnap.dr snap-php.kwsnap.dr snap-ruby.kwsnap.dr snap-csharp.kwsnap.dr snap-kotlin.kwsnap.dr snap-dart.kwsnap.dr snap-swift.kwsnap.dr snap-erlang.kwsnap.dr snap-elixir.kwsnap.dr snap-racket.kwsnap.dr snap-scala.kwsnap.dr llvm.wasm.dr rustc.wasm.dr swift-frontend.wasm.dr wasi-manifest.json; do
  if [[ -f "$ROOT/assets/$snap" ]]; then
    echo "==> Copying $snap into the extension"
    cp "$ROOT/assets/$snap" "$VENDOR/unkernel/$snap"
  fi
done

chmod a+r "$VENDOR/unkernel"/* "$VENDOR/go"/* 2>/dev/null || true

echo "==> vendor/ contents:"
ls -lh "$VENDOR/go" "$VENDOR/unkernel"
