#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (C) 2026 Mousetap contributors
#
# Cross-compile swift-frontend.wasm (Swift 6.3.3, targeting AArch64 ELF) for
# wasm32-wasip1 using the WASI host patch series from tothambrus11/swift-toolchain-wasm.
#
# Usage:
#   ./build_swift_wasm.sh                 # Run all stages (00..30)
#   STAGE=fetch ./build_swift_wasm.sh     # Run a single stage: fetch|patch|host-tools|cmark-wasm|llvm-wasm|swift-frontend-wasm
#   BUILD_UNTIL=20-llvm-wasm ./build_swift_wasm.sh
#
# Output:
#   /data/swift-wasi-build/out/swift-frontend.wasm

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH_DIR="$SCRIPT_DIR/patches"

BUILD_ROOT="${BUILD_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/swift-wasi-build}"
TC_SRC="${TC_SRC:-$BUILD_ROOT/src}"
TC_BUILD="${TC_BUILD:-$BUILD_ROOT/build}"
TC_OUT="${TC_OUT:-$BUILD_ROOT/out}"

SWIFT_VERSION="${SWIFT_VERSION:-6.3.3}"
SWIFT_TAG="swift-${SWIFT_VERSION}-RELEASE"
WASI_SDK_VERSION="${WASI_SDK_VERSION:-34.0}"
WASI_SDK_MAJOR="${WASI_SDK_VERSION%%.*}"
WASI_SDK_PATH="${WASI_SDK_PATH:-$TC_SRC/wasi-sdk-${WASI_SDK_VERSION}-x86_64-linux}"
WASI_SDK_URL="https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${WASI_SDK_MAJOR}/wasi-sdk-${WASI_SDK_VERSION}-x86_64-linux.tar.gz"

LLVM_SRC="${TC_SRC}/llvm-project"
SWIFT_SRC="${TC_SRC}/swift"
SWIFT_CMARK_SRC="${TC_SRC}/swift-cmark"

HOST_CC="${HOST_CC:-/usr/lib/llvm-22/bin/clang}"
HOST_CXX="${HOST_CXX:-/usr/lib/llvm-22/bin/clang++}"
CMAKE="${CMAKE:-$(command -v cmake)}"
NINJA="${NINJA:-$(command -v ninja)}"
JOBS="${JOBS:-4}"
WASM_TARGET="wasm32-wasip1"
STACK_SIZE=16777216

WASI_EMULATION_DEFINES="-D_WASI_EMULATED_MMAN -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_GETPID"
WASI_EMULATION_LIBS="-lwasi-emulated-mman -lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-getpid"
COMMON_C_FLAGS="-Oz -DNDEBUG -ffunction-sections -fdata-sections ${WASI_EMULATION_DEFINES}"
COMMON_CXX_FLAGS="-Oz -DNDEBUG -fno-exceptions -ffunction-sections -fdata-sections ${WASI_EMULATION_DEFINES}"

mkdir -p "$TC_SRC" "$TC_BUILD" "$TC_OUT"

log()  { printf '\033[1;34m==>\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[1;33m warning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m error:\033[0m %s\n' "$*" >&2; exit 1; }

stage_fetch() {
  if [[ -x "${WASI_SDK_PATH}/bin/clang" ]]; then
    log "wasi-sdk ${WASI_SDK_VERSION} already present at ${WASI_SDK_PATH}"
  else
    log "fetching wasi-sdk ${WASI_SDK_VERSION}..."
    curl -fsSL "$WASI_SDK_URL" | tar -xz -C "$TC_SRC"
  fi

  if [[ -d "${LLVM_SRC}/llvm" ]]; then
    log "llvm-project already present at ${LLVM_SRC}"
  else
    log "sparse-cloning swiftlang/llvm-project @ ${SWIFT_TAG}..."
    git clone --depth 1 --branch "$SWIFT_TAG" --single-branch \
      --filter=blob:none --sparse \
      https://github.com/swiftlang/llvm-project.git "$LLVM_SRC"
    git -C "$LLVM_SRC" sparse-checkout set llvm clang cmake third-party
  fi

  if [[ -d "${SWIFT_SRC}/lib" ]]; then
    log "swift already present at ${SWIFT_SRC}"
  else
    log "cloning swiftlang/swift @ ${SWIFT_TAG}..."
    git clone --depth 1 --branch "$SWIFT_TAG" --single-branch \
      https://github.com/swiftlang/swift.git "$SWIFT_SRC"
  fi

  if [[ -d "${SWIFT_CMARK_SRC}/src" ]]; then
    log "swift-cmark already present at ${SWIFT_CMARK_SRC}"
  else
    log "cloning swiftlang/swift-cmark @ ${SWIFT_TAG}..."
    git clone --depth 1 --branch "$SWIFT_TAG" --single-branch \
      https://github.com/swiftlang/swift-cmark.git "$SWIFT_CMARK_SRC"
  fi
}

apply_series() {
  local name="$1" repo="$2"
  local dir="${PATCH_DIR}/${name}"
  shopt -s nullglob
  local patches=("${dir}"/*.patch)
  [[ ${#patches[@]} -gt 0 ]] || { log "no ${name} patches"; return 0; }
  [[ -d "${repo}/.git" ]] || die "missing git checkout: ${repo}"

  local patch base all_applied=1
  for patch in "${patches[@]}"; do
    git -C "$repo" apply --reverse --check "$patch" >/dev/null 2>&1 || { all_applied=0; break; }
  done
  if (( all_applied )); then
    log "${name}: patches already applied, leaving tree untouched"
    return 0
  fi

  if ! git -C "$repo" diff --quiet 2>/dev/null; then
    log "resetting ${name} checkout before applying patches..."
    git -C "$repo" checkout -- . 2>/dev/null || true
    git -C "$repo" clean -fdq -- "*.inc" 2>/dev/null || true
  fi

  for patch in "${patches[@]}"; do
    base="$(basename "$patch")"
    if git -C "$repo" apply --check "$patch" >/dev/null 2>&1; then
      git -C "$repo" apply "$patch"
      log "applied: ${name}/${base}"
    else
      die "cannot apply ${name}/${base} to ${repo}"
    fi
  done
}

stage_patch() {
  apply_series llvm "$LLVM_SRC"
  apply_series swift "$SWIFT_SRC"
}

stage_host_tools() {
  local host_bin="${TC_BUILD}/host-bin"
  local host_build="${TC_BUILD}/host"

  if [[ -x "${host_bin}/llvm-tblgen" && -x "${host_bin}/llvm-min-tblgen" && -x "${host_bin}/clang-tblgen" ]]; then
    log "native tblgen already present at ${host_bin}"
    return 0
  fi

  log "configuring native host tools (llvm-tblgen, llvm-min-tblgen, clang-tblgen)..."
  "$CMAKE" -G Ninja -S "${LLVM_SRC}/llvm" -B "$host_build" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_COMPILER="$HOST_CC" \
    -DCMAKE_CXX_COMPILER="$HOST_CXX" \
    -DLLVM_TARGETS_TO_BUILD=AArch64 \
    -DLLVM_ENABLE_PROJECTS=clang \
    -DLLVM_INCLUDE_TESTS=OFF \
    -DLLVM_INCLUDE_BENCHMARKS=OFF \
    -DLLVM_INCLUDE_EXAMPLES=OFF \
    -DLLVM_ENABLE_ZSTD=OFF \
    -DLLVM_ENABLE_LIBXML2=OFF \
    -DLLVM_ENABLE_TERMINFO=OFF

  log "building native TableGen binaries with ${JOBS} jobs..."
  "$NINJA" -C "$host_build" -j "$JOBS" llvm-tblgen llvm-min-tblgen clang-tblgen

  mkdir -p "$host_bin"
  cp "${host_build}/bin/llvm-tblgen" "${host_build}/bin/llvm-min-tblgen" "${host_build}/bin/clang-tblgen" "$host_bin/"
  log "reclaiming host build tree ${host_build}..."
  rm -rf "$host_build"
  ls -lh "$host_bin"
}

stage_cmark_wasm() {
  local build_dir="${TC_BUILD}/wasm-cmark"
  local install_dir="${TC_BUILD}/wasm-cmark-install"

  if [[ -f "${install_dir}/lib/cmake/cmark-gfm-config.cmake" ]]; then
    log "cmark-gfm already built for ${WASM_TARGET}"
    return 0
  fi

  log "configuring swift-cmark for ${WASM_TARGET}..."
  "$CMAKE" -G Ninja -S "$SWIFT_CMARK_SRC" -B "$build_dir" \
    -DCMAKE_TOOLCHAIN_FILE="${WASI_SDK_PATH}/share/cmake/wasi-sdk-p1.cmake" \
    -DWASI_SDK_PREFIX="${WASI_SDK_PATH}" \
    -DUNIX=1 \
    -DCMAKE_BUILD_TYPE=MinSizeRel \
    -DCMAKE_C_FLAGS_MINSIZEREL="-Oz -DNDEBUG -ffunction-sections -fdata-sections" \
    -DCMAKE_INSTALL_PREFIX="$install_dir" \
    -DCMARK_TESTS=OFF -DCMARK_SHARED=OFF -DCMARK_STATIC=ON -DBUILD_TESTING=OFF

  "$NINJA" -C "$build_dir" -j "$JOBS"
  "$NINJA" -C "$build_dir" install
  log "cmark-gfm installed at ${install_dir}"
}

stage_llvm_wasm() {
  local build_dir="${TC_BUILD}/wasm-llvm"
  local host_bin="${TC_BUILD}/host-bin"
  local done_marker="${build_dir}/.llvm-clang-libs-done"

  if [[ -f "$done_marker" && -f "${build_dir}/lib/cmake/llvm/LLVMConfig.cmake" ]]; then
    log "LLVM + clang libraries already built at ${build_dir}"
    return 0
  fi

  log "configuring LLVM + clang libraries (AArch64 target) for ${WASM_TARGET}..."
  "$CMAKE" -G Ninja -S "${LLVM_SRC}/llvm" -B "$build_dir" \
    -DCMAKE_TOOLCHAIN_FILE="${WASI_SDK_PATH}/share/cmake/wasi-sdk-p1.cmake" \
    -DWASI_SDK_PREFIX="${WASI_SDK_PATH}" \
    -DUNIX=1 \
    -DCMAKE_BUILD_TYPE=MinSizeRel \
    -DLLVM_ENABLE_PROJECTS=clang \
    -DLLVM_TARGETS_TO_BUILD=AArch64 \
    -DLLVM_NATIVE_TOOL_DIR="$host_bin" \
    -DLLVM_DEFAULT_TARGET_TRIPLE=aarch64-unknown-linux-gnu \
    -DLLVM_HOST_TRIPLE="$WASM_TARGET" \
    -DLLVM_ENABLE_THREADS=OFF \
    -DLLVM_ENABLE_RTTI=OFF \
    -DLLVM_ENABLE_PIC=OFF \
    -DLLVM_ENABLE_ZLIB=OFF \
    -DLLVM_ENABLE_ZSTD=OFF \
    -DLLVM_ENABLE_LIBXML2=OFF \
    -DLLVM_ENABLE_TERMINFO=OFF \
    -DLLVM_ENABLE_LIBPFM=OFF \
    -DLLVM_ENABLE_LIBEDIT=OFF \
    -DLLVM_ENABLE_CRASH_OVERRIDES=OFF \
    -DLLVM_ENABLE_BACKTRACES=OFF \
    -DLLVM_ENABLE_UNWIND_TABLES=OFF \
    -DLLVM_BUILD_TOOLS=OFF \
    -DLLVM_INCLUDE_TESTS=OFF \
    -DLLVM_INCLUDE_BENCHMARKS=OFF \
    -DLLVM_INCLUDE_EXAMPLES=OFF \
    -DLLVM_INCLUDE_UTILS=OFF \
    -DLLVM_TOOL_LLVM_DRIVER_BUILD=OFF \
    -DCLANG_ENABLE_STATIC_ANALYZER=OFF \
    -DCLANG_ENABLE_ARCMT=OFF \
    -DCMAKE_C_FLAGS_MINSIZEREL="$COMMON_C_FLAGS" \
    -DCMAKE_CXX_FLAGS_MINSIZEREL="$COMMON_CXX_FLAGS" \
    -DCMAKE_EXE_LINKER_FLAGS="${WASI_EMULATION_LIBS} -Wl,-z,stack-size=${STACK_SIZE}"

  log "building llvm-libraries and clang-libraries with ${JOBS} jobs..."
  "$NINJA" -C "$build_dir" -j "$JOBS" llvm-libraries clang-libraries
  touch "$done_marker"

  log "disk usage after LLVM+clang build:"
  df -h /data >&2
  # Prune intermediate .o files under CMakeFiles once static .a archives exist
  # so Stage 30 has ample headroom on /data.
  log "pruning intermediate .o files in ${build_dir}..."
  find "$build_dir" -type f -name '*.o' -path '*/CMakeFiles/*.dir/*' -delete || true
  df -h /data >&2
}

stage_swift_frontend_wasm() {
  local llvm_build="${TC_BUILD}/wasm-llvm"
  local swift_build="${TC_BUILD}/wasm-swift"
  local host_bin="${TC_BUILD}/host-bin"
  local cmark_install="${TC_BUILD}/wasm-cmark-install"
  local native_clang_dir="/usr/lib/llvm-22/bin"

  [[ -d "${llvm_build}/lib/cmake/llvm" ]] || die "run llvm-wasm first"
  [[ -f "${cmark_install}/lib/cmake/cmark-gfm-config.cmake" ]] || die "run cmark-wasm first"

  log "configuring swift-frontend (AArch64 target) for ${WASM_TARGET}..."
  "$CMAKE" -G Ninja -S "$SWIFT_SRC" -B "$swift_build" \
    -DCMAKE_TOOLCHAIN_FILE="${WASI_SDK_PATH}/share/cmake/wasi-sdk-p1.cmake" \
    -DWASI_SDK_PREFIX="${WASI_SDK_PATH}" \
    -DUNIX=1 \
    -DCMAKE_BUILD_TYPE=MinSizeRel \
    -DLLVM_DIR="${llvm_build}/lib/cmake/llvm" \
    -DClang_DIR="${llvm_build}/lib/cmake/clang" \
    -DLLVM_TABLEGEN="${host_bin}/llvm-tblgen" \
    -DCLANG_TABLEGEN="${host_bin}/clang-tblgen" \
    -Dcmark-gfm_DIR="${cmark_install}/lib/cmake" \
    -Dcmark-gfm-extensions_DIR="${cmark_install}/lib/cmake" \
    -DSWIFT_PATH_TO_CMARK_SOURCE="$SWIFT_CMARK_SRC" \
    -DSWIFT_PATH_TO_CMARK_BUILD="${TC_BUILD}/wasm-cmark" \
    -DSWIFT_HOST_VARIANT_SDK=WASI \
    -DSWIFT_HOST_VARIANT_ARCH=wasm32 \
    -DSWIFT_WASI_SYSROOT_PATH="${WASI_SDK_PATH}/share/wasi-sysroot" \
    -DSWIFT_INCLUDE_TOOLS=ON \
    -DSWIFT_BUILD_STDLIB=OFF \
    -DSWIFT_BUILD_DYNAMIC_STDLIB=OFF \
    -DSWIFT_BUILD_STATIC_STDLIB=OFF \
    -DSWIFT_BUILD_REMOTE_MIRROR=OFF \
    -DSWIFT_BUILD_SOURCEKIT=OFF \
    -DSWIFT_INCLUDE_TESTS=OFF \
    -DSWIFT_INCLUDE_DOCS=OFF \
    -DSWIFT_BUILD_SWIFT_SYNTAX=OFF \
    -DSWIFT_ENABLE_SWIFT_IN_SWIFT=OFF \
    -DBOOTSTRAPPING_MODE=OFF \
    -DSWIFT_USE_LINKER="" \
    -DSWIFT_NATIVE_CLANG_TOOLS_PATH="$native_clang_dir" \
    -DCMAKE_C_FLAGS_MINSIZEREL="$COMMON_C_FLAGS" \
    -DCMAKE_CXX_FLAGS_MINSIZEREL="$COMMON_CXX_FLAGS" \
    -DCMAKE_EXE_LINKER_FLAGS="${WASI_EMULATION_LIBS} -Wl,-z,stack-size=${STACK_SIZE},--stack-first,--gc-sections,--strip-debug"

  log "building swift-frontend with ${JOBS} jobs..."
  "$NINJA" -C "$swift_build" -j "$JOBS" swift-frontend

  install -D "${swift_build}/bin/swift-frontend" "${TC_OUT}/swift-frontend.wasm"
  local raw_sz dr_sz
  raw_sz="$(stat -c%s "${TC_OUT}/swift-frontend.wasm")"
  dr_sz="$(node -e "const fs=require('fs'),z=require('zlib'); const b=z.deflateRawSync(fs.readFileSync(process.argv[1]),{level:6}); console.log(b.length);" "${TC_OUT}/swift-frontend.wasm")"
  log "wrote ${TC_OUT}/swift-frontend.wasm (raw=$((raw_sz / 1024 / 1024)) MiB [$raw_sz bytes], deflate-raw=$((dr_sz / 1024 / 1024)) MiB [$dr_sz bytes])"
}

run_stage() {
  case "$1" in
    fetch|00-fetch)             stage_fetch ;;
    patch|05-patch)             stage_patch ;;
    host-tools|10-host-tools)   stage_host_tools ;;
    cmark-wasm|15-cmark-wasm)   stage_cmark_wasm ;;
    llvm-wasm|20-llvm-wasm)     stage_llvm_wasm ;;
    swift-frontend-wasm|30-swift-frontend-wasm) stage_swift_frontend_wasm ;;
    *) die "unknown stage: $1" ;;
  esac
}

if [[ -n "${STAGE:-}" ]]; then
  run_stage "$STAGE"
  exit 0
fi

for s in 00-fetch 05-patch 10-host-tools 15-cmark-wasm 20-llvm-wasm 30-swift-frontend-wasm; do
  run_stage "$s"
  if [[ "${BUILD_UNTIL:-}" == "$s" ]]; then
    log "stopping at BUILD_UNTIL=${BUILD_UNTIL}"
    exit 0
  fi
done
