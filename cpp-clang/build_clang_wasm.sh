#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Build a wasm32-wasip1 AArch64-only Clang + LLD compiler (targeting aarch64-linux-musl)
# from vendor/src/llvm22 + wasi-sdk, optimized with -Oz and Binaryen wasm-opt.
#
# Usage:
#   ./build_clang_wasm.sh --check          # Verify prerequisites and print CMake plan (fast)
#   ./build_clang_wasm.sh                  # Full build (multicall llvm.wasm = clang + lld)
#   MODE=separate ./build_clang_wasm.sh    # Build separate clang.wasm and lld.wasm

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${UNKERNEL_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)/unkernel}"
REF_LLVM="$REPO_ROOT/vendor/src/llvm22"
WORK_DIR="${WORK_DIR:-$SCRIPT_DIR/build-clang-wasm}"
LLVM_SRC="$WORK_DIR/llvm-src"
BUILD_NATIVE="$WORK_DIR/build-native"
BUILD_WASI="$WORK_DIR/build-wasi"
OUT_DIR="$WORK_DIR/out"

WASI_SDK_VERSION="${WASI_SDK_VERSION:-25.0}"
WASI_SDK_MAJOR="${WASI_SDK_VERSION%%.*}"
WASI_SDK_TARBALL="wasi-sdk-${WASI_SDK_VERSION}-x86_64-linux.tar.gz"
WASI_SDK_URL="https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${WASI_SDK_MAJOR}/${WASI_SDK_TARBALL}"
WASI_SDK_PATH="${WASI_SDK_PATH:-$WORK_DIR/wasi-sdk-${WASI_SDK_VERSION}-x86_64-linux}"

MODE="${MODE:-multicall}"   # multicall (single llvm.wasm for clang+lld) | separate
JOBS="${JOBS:-$(nproc)}"
CHECK_ONLY=0

for arg in "$@"; do
    case "$arg" in
        --check|--dry-run) CHECK_ONLY=1 ;;
        --multicall) MODE="multicall" ;;
        --separate) MODE="separate" ;;
        -h|--help)
            sed -n '2,10p' "$0"
            exit 0
            ;;
        *)
            echo "Unknown argument: $arg" >&2
            exit 2
            ;;
    esac
done

# Locate host tools
HOST_CC="${HOST_CC:-$(command -v /usr/lib/llvm-22/bin/clang || command -v clang || command -v gcc || true)}"
HOST_CXX="${HOST_CXX:-$(command -v /usr/lib/llvm-22/bin/clang++ || command -v clang++ || command -v g++ || true)}"
CMAKE="${CMAKE:-$(command -v cmake || true)}"
NINJA="${NINJA:-$(command -v ninja || true)}"
WASM_OPT="${WASM_OPT:-$(command -v "$REPO_ROOT/vendor/toolchain/binaryen/bin/wasm-opt" || command -v wasm-opt || true)}"

check_prereqs() {
    local ok=1
    echo "=== Checking prerequisites ==="
    for pair in \
        "HOST_CC:$HOST_CC" \
        "HOST_CXX:$HOST_CXX" \
        "cmake:$CMAKE" \
        "ninja:$NINJA" \
        "git:$(command -v git || true)" \
        "curl:$(command -v curl || true)"; do
        local name="${pair%%:*}"
        local val="${pair#*:}"
        if [[ -n "$val" && -x "$val" ]]; then
            printf "  [OK]   %-12s %s\n" "$name" "$val"
        else
            printf "  [MISS] %-12s not found\n" "$name"
            ok=0
        fi
    done

    if [[ -n "$WASM_OPT" && -x "$WASM_OPT" ]]; then
        printf "  [OK]   %-12s %s (%s)\n" "wasm-opt" "$WASM_OPT" "$("$WASM_OPT" --version | head -n1)"
    else
        printf "  [WARN] %-12s not found (will skip wasm-opt -Oz pass)\n" "wasm-opt"
    fi

    if [[ -d "$REF_LLVM/.git" ]]; then
        local rev
        rev="$(git -C "$REF_LLVM" rev-parse --short HEAD)"
        printf "  [OK]   %-12s %s (HEAD=%s, sparse; will clone --reference with clang added)\n" "llvm22" "$REF_LLVM" "$rev"
    else
        printf "  [MISS] %-12s %s not found\n" "llvm22" "$REF_LLVM"
        ok=0
    fi

    if [[ -f "$WASI_SDK_PATH/share/cmake/wasi-sdk.cmake" ]]; then
        printf "  [OK]   %-12s %s\n" "wasi-sdk" "$WASI_SDK_PATH"
    else
        printf "  [AUTO] %-12s not installed yet (will download %s)\n" "wasi-sdk" "$WASI_SDK_URL"
    fi

    local avail_gb
    avail_gb="$(df -BG "$SCRIPT_DIR" | awk 'NR==2 {gsub("G","",$4); print $4}')"
    printf "  [INFO] %-12s %s GiB free on %s (recommended >= 10 GiB)\n" "disk" "$avail_gb" "$SCRIPT_DIR"
    printf "  [INFO] %-12s %s cores, MODE=%s\n" "build" "$JOBS" "$MODE"

    if [[ "$ok" -ne 1 ]]; then
        echo "Prerequisite check failed." >&2
        exit 1
    fi
}

COMMON_WASI_CMAKE_ARGS=(
    -G Ninja
    -DCMAKE_TOOLCHAIN_FILE="$WASI_SDK_PATH/share/cmake/wasi-sdk-pthread.cmake"
    -DCMAKE_MODULE_PATH="$WASI_SDK_PATH/share/cmake"
    -DWASI_SDK_PREFIX="$WASI_SDK_PATH"
    -DUNIX=1
    -DCMAKE_BUILD_TYPE=MinSizeRel
    "-DCMAKE_C_FLAGS_MINSIZEREL=-Oz -DNDEBUG -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_GETPID"
    "-DCMAKE_CXX_FLAGS_MINSIZEREL=-Oz -DNDEBUG -fno-exceptions -fno-rtti -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_GETPID"
    "-DCMAKE_EXE_LINKER_FLAGS=-Wl,-z,stack-size=8388608,--stack-first,--gc-sections,--max-memory=536870912 -lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-mman -lwasi-emulated-getpid"
    -DLLVM_ENABLE_PROJECTS="clang;lld"
    -DLLVM_TARGETS_TO_BUILD="AArch64"
    -DLLVM_DEFAULT_TARGET_TRIPLE="aarch64-linux-musl"
    -DLLVM_HOST_TRIPLE="wasm32-wasip1"
    -DLLVM_TABLEGEN="$BUILD_NATIVE/bin/llvm-tblgen"
    -DCLANG_TABLEGEN="$BUILD_NATIVE/bin/clang-tblgen"
    -DLLVM_ENABLE_THREADS=OFF
    -DLLVM_ENABLE_PIC=OFF
    -DLLVM_ENABLE_EH=OFF
    -DLLVM_ENABLE_RTTI=OFF
    -DLLVM_ENABLE_ZLIB=OFF
    -DLLVM_ENABLE_ZSTD=OFF
    -DLLVM_ENABLE_TERMINFO=OFF
    -DLLVM_ENABLE_LIBXML2=OFF
    -DLLVM_ENABLE_BACKTRACES=OFF
    -DLLVM_ENABLE_CRASH_OVERRIDES=OFF
    -DLLVM_ENABLE_PLUGINS=OFF
    -DLLVM_BUILD_LLVM_DYLIB=OFF
    -DLLVM_LINK_LLVM_DYLIB=OFF
    -DLLVM_INCLUDE_TESTS=OFF
    -DLLVM_INCLUDE_EXAMPLES=OFF
    -DLLVM_INCLUDE_BENCHMARKS=OFF
    -DLLVM_INCLUDE_DOCS=OFF
    -DLLVM_INCLUDE_UTILS=OFF
    -DCLANG_INCLUDE_TESTS=OFF
    -DCLANG_INCLUDE_DOCS=OFF
    -DCLANG_ENABLE_OBJC_REWRITER=OFF
    -DCLANG_ENABLE_STATIC_ANALYZER=OFF
    -DCLANG_DEFAULT_LINKER=lld
)

if [[ "$MODE" == "multicall" ]]; then
    COMMON_WASI_CMAKE_ARGS+=(
        -DLLVM_TOOL_LLVM_DRIVER_BUILD=ON
        -DLLVM_DRIVER_TOOLS="clang;lld"
    )
    WASI_NINJA_TARGETS=(llvm)
else
    WASI_NINJA_TARGETS=(clang lld)
fi

check_prereqs

if [[ "$CHECK_ONLY" -eq 1 ]]; then
    echo ""
    echo "=== Dry-run plan (MODE=$MODE) ==="
    echo "1. Source:   $LLVM_SRC (sparse clone referencing $REF_LLVM: cmake, libunwind/include, llvm, clang, lld, third-party)"
    echo "2. WASI SDK: $WASI_SDK_PATH"
    echo "3. Stage 1:  Native llvm-tblgen + clang-tblgen -> $BUILD_NATIVE"
    echo "4. Stage 2:  cmake ${COMMON_WASI_CMAKE_ARGS[*]} -S $LLVM_SRC/llvm -B $BUILD_WASI"
    echo "             ninja -C $BUILD_WASI -j $JOBS ${WASI_NINJA_TARGETS[*]}"
    echo "5. Stage 3:  wasm-opt -Oz --strip-debug -> $OUT_DIR/"
    echo "Check passed."
    exit 0
fi

mkdir -p "$WORK_DIR" "$OUT_DIR"

# 1. Fetch wasi-sdk if missing
if [[ ! -f "$WASI_SDK_PATH/share/cmake/wasi-sdk.cmake" ]]; then
    echo "=== Downloading $WASI_SDK_TARBALL ==="
    curl -fL "$WASI_SDK_URL" -o "$WORK_DIR/$WASI_SDK_TARBALL"
    tar -xzf "$WORK_DIR/$WASI_SDK_TARBALL" -C "$WORK_DIR"
    rm -f "$WORK_DIR/$WASI_SDK_TARBALL"
fi

# 2. Prepare sparse llvm-project checkout with clang included (never touches vendor/src/llvm22)
if [[ ! -d "$LLVM_SRC/.git" ]]; then
    LLVM_TAG="${LLVM_TAG:-llvmorg-22.1.8}"
    echo "=== Preparing sparse LLVM+Clang+LLD checkout ($LLVM_TAG) ==="
    git clone --depth 1 --branch "$LLVM_TAG" --filter=blob:none --no-checkout \
        https://github.com/llvm/llvm-project.git "$LLVM_SRC"
    git -C "$LLVM_SRC" sparse-checkout init --cone
    git -C "$LLVM_SRC" sparse-checkout set cmake libunwind/include llvm clang lld third-party
    git -C "$LLVM_SRC" checkout
    if [[ -f "$SCRIPT_DIR/llvm-wasi.patch" ]]; then
        git -C "$LLVM_SRC" apply "$SCRIPT_DIR/llvm-wasi.patch"
    fi
fi

# 3. Stage 1: Build native llvm-tblgen & clang-tblgen
if [[ ! -x "$BUILD_NATIVE/bin/llvm-tblgen" || ! -x "$BUILD_NATIVE/bin/clang-tblgen" ]]; then
    echo "=== Stage 1: Native llvm-tblgen & clang-tblgen ==="
    "$CMAKE" -G Ninja \
        -S "$LLVM_SRC/llvm" \
        -B "$BUILD_NATIVE" \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_C_COMPILER="$HOST_CC" \
        -DCMAKE_CXX_COMPILER="$HOST_CXX" \
        -DLLVM_ENABLE_PROJECTS="clang;lld" \
        -DLLVM_TARGETS_TO_BUILD="AArch64" \
        -DLLVM_INCLUDE_TESTS=OFF \
        -DLLVM_INCLUDE_EXAMPLES=OFF \
        -DLLVM_INCLUDE_BENCHMARKS=OFF \
        -DCLANG_INCLUDE_TESTS=OFF \
        -DCLANG_ENABLE_OBJC_REWRITER=OFF \
        -DCLANG_ENABLE_STATIC_ANALYZER=OFF
    "$NINJA" -C "$BUILD_NATIVE" -j "$JOBS" llvm-tblgen clang-tblgen
else
    echo "=== Stage 1: Native llvm-tblgen & clang-tblgen already built ==="
fi

# 4. Stage 2: Cross-compile AArch64-only clang + lld to wasm32-wasip1
echo "=== Stage 2: Cross-compiling to wasm32-wasip1 (MODE=$MODE) ==="
"$CMAKE" -S "$LLVM_SRC/llvm" -B "$BUILD_WASI" "${COMMON_WASI_CMAKE_ARGS[@]}"
"$NINJA" -C "$BUILD_WASI" -j "$JOBS" "${WASI_NINJA_TARGETS[@]}"

# 5. Stage 3: Optimize with wasm-opt -Oz and report sizes
echo "=== Stage 3: Packaging & wasm-opt -Oz ==="
for tgt in "${WASI_NINJA_TARGETS[@]}"; do
    src_bin="$BUILD_WASI/bin/$tgt"
    [[ -f "${src_bin}.wasm" ]] && src_bin="${src_bin}.wasm"
    raw_out="$OUT_DIR/${tgt}.raw.wasm"
    opt_out="$OUT_DIR/${tgt}.wasm"
    cp "$src_bin" "$raw_out"
    if [[ -n "$WASM_OPT" && -x "$WASM_OPT" ]]; then
        "$WASM_OPT" -Oz --strip-debug --strip-producers \
            --enable-threads --enable-bulk-memory --enable-sign-ext --enable-mutable-globals \
            "$raw_out" -o "$opt_out"
    else
        cp "$raw_out" "$opt_out"
    fi
    gzip -9 -c "$opt_out" > "${opt_out}.gz"
    ls -lh "$raw_out" "$opt_out" "${opt_out}.gz"
done

echo "=== Done! Artifacts in $OUT_DIR ==="
