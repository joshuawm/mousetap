#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build /data/lc-debug/assets/lang-cpp.erofs: clean Alpine rootfs with
// WASI llvm.wasm (AArch64 clang+lld), Clang headers, libstdc++/musl-dev/CRT,
// GDB + trimmed Python3, /opt/lc-debug/{gdb_daemon.py,harness_c.py,harness_cpp.py,stl_inspect.py},
// and prebuilt /opt/lc-debug/lc_preamble.hpp.pch.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createKernel, directBackend, fetchDistro, NetStack, nodeFs, serveWasiPrograms } from "/data/unkernel/js/node.ts";

const CPP_DIR = path.resolve(import.meta.dirname);
const ASSETS_DIR = path.resolve(CPP_DIR, "../assets");
const LLVM_WASM_PATH = path.join(CPP_DIR, "build-clang-wasm/out/llvm.wasm");
const CLANG_RES_DIR = path.join(CPP_DIR, "build-clang-wasm/build-wasi/lib/clang/22");
const MKFS_EROFS = "/data/unkernel/vendor/toolchain/erofs-utils/bin/mkfs.erofs";
const TAR_PATH = path.join(ASSETS_DIR, "lang-cpp.tar");
const EROFS_PATH = path.join(ASSETS_DIR, "lang-cpp.erofs");

const GUEST_SCRIPT = `
set -euo pipefail

echo "=== Installing packages (gdb, python3, libstdc++-dev, musl-dev, gcc for CRT) ==="
sudo apk add --no-cache gdb python3 libstdc++ libstdc++-dev musl-dev libgcc gcc

GCCVER=$(ls /usr/include/c++ | sort | tail -n 1)
GCCLIB="/usr/lib/gcc/aarch64-alpine-linux-musl/$GCCVER"
echo "GCCVER=$GCCVER GCCLIB=$GCCLIB"

echo "=== Saving CRT, libgcc.a, and gcc-gdb pretty-printers, then removing native gcc/binutils ==="
mkdir -p /tmp/gcc-crt /tmp/gcc-gdb-py
cp "$GCCLIB"/crtbegin*.o "$GCCLIB"/crtend*.o "$GCCLIB"/libgcc.a "$GCCLIB"/libgcc_eh.a /tmp/gcc-crt/
if [ -d "/usr/share/gcc-$GCCVER" ]; then
  cp -a "/usr/share/gcc-$GCCVER" /tmp/gcc-gdb-py/
fi
sudo apk del --no-cache gcc binutils || true
sudo mkdir -p "$GCCLIB"
sudo cp /tmp/gcc-crt/* "$GCCLIB/"
sudo ln -sf /usr/lib/libgcc_s.so.1 "$GCCLIB/libgcc_s.so"
sudo chmod -R a+rX "$GCCLIB"
if [ -d "/tmp/gcc-gdb-py/gcc-$GCCVER" ]; then
  sudo cp -a "/tmp/gcc-gdb-py/gcc-$GCCVER" "/usr/share/gcc-$GCCVER"
  sudo chmod -R a+rX "/usr/share/gcc-$GCCVER"
fi
rm -rf /tmp/gcc-crt /tmp/gcc-gdb-py

echo "=== Trimming Python3 & docs ==="
PYDIR=$(ls -d /usr/lib/python3.* | head -n 1)
sudo rm -rf \
  "$PYDIR/test" \
  "$PYDIR/idlelib" \
  "$PYDIR/pydoc_data" \
  "$PYDIR/ensurepip" \
  "$PYDIR/tkinter" \
  "$PYDIR/turtledemo" \
  "$PYDIR/unittest" \
  "$PYDIR/lib2to3" \
  /usr/share/doc \
  /usr/share/man \
  /usr/share/info
# Keep __pycache__ so Python3 starts fast inside AArch64 emulation.

echo "=== Installing WASI llvm.wasm + symlinks + Clang resource headers ==="
sudo mkdir -p /usr/local/bin /usr/local/lib/clang/22/include /opt/lc-debug
sudo cp /mnt/cpp/build-clang-wasm/out/llvm.wasm /usr/local/bin/llvm.wasm
sudo chmod 755 /usr/local/bin/llvm.wasm
sudo ln -sf llvm.wasm /usr/local/bin/clang++
sudo ln -sf llvm.wasm /usr/local/bin/clang
sudo ln -sf llvm.wasm /usr/local/bin/ld.lld

# Copy generic + AArch64 Clang builtin headers (skip x86/CUDA/HIP/PPC/Hexagon/RISC-V/S390/HLSL)
for f in /mnt/clang-res/include/*.h /mnt/clang-res/include/module.modulemap; do
  [ -f "$f" ] || continue
  base=$(basename "$f")
  case "$base" in
    *avx*|*sse*|*mmintrin*|*x86*|*bmi*|*fma*|*amx*|*cuda*|*hip*|*opencl*|*ppc*|*altivec*|*hexagon*|*hvx*|*riscv*|*s390*|*msa*|*lsx*|*lasx*|*larch*|*vel*|*htm*|*hlsl*|*sifive*|*andes*|*spirv*|*nvptx*|*amdgpu*|*gpuintrin*|*wasm_*|*zos*)
      continue ;;
  esac
  sudo cp "$f" /usr/local/lib/clang/22/include/
done
sudo chmod -R a+rX /usr/local/lib/clang

echo "=== Installing /opt/lc-debug scripts ==="
sudo cp /mnt/cpp/gdb_daemon.py /mnt/cpp/harness_c.py /mnt/cpp/harness_cpp.py /mnt/cpp/stl_inspect.py /opt/lc-debug/
sudo chmod 755 /opt/lc-debug/gdb_daemon.py
sudo chmod 644 /opt/lc-debug/harness_c.py /opt/lc-debug/harness_cpp.py /opt/lc-debug/stl_inspect.py

echo "=== Building /opt/lc-debug/lc_preamble.hpp.pch and lc_runtime.o via llvm.wasm ==="
python3 -c '
import sys
sys.path.insert(0, "/opt/lc-debug")
from harness_cpp import PCH_HEADER, build_runtime_cpp
open("/tmp/lc_preamble.hpp", "w").write(PCH_HEADER)
open("/tmp/lc_runtime.cpp", "w").write(build_runtime_cpp())
'
sudo cp /tmp/lc_preamble.hpp /opt/lc-debug/lc_preamble.hpp
sudo chmod 644 /opt/lc-debug/lc_preamble.hpp
sudo /usr/local/bin/clang++ -std=c++17 -g -O0 -fintegrated-cc1 \
  -target aarch64-alpine-linux-musl \
  -resource-dir /usr/local/lib/clang/22 \
  -isystem "/usr/include/c++/$GCCVER" \
  -isystem "/usr/include/c++/$GCCVER/aarch64-alpine-linux-musl" \
  -isystem "/usr/include/c++/$GCCVER/backward" \
  -isystem /usr/local/lib/clang/22/include \
  -isystem /usr/include \
  -fPIE -x c++-header /opt/lc-debug/lc_preamble.hpp \
  -o /opt/lc-debug/lc_preamble.hpp.pch
sudo /usr/local/bin/clang++ -std=c++17 -O2 -c -fintegrated-cc1 \
  -target aarch64-alpine-linux-musl \
  -resource-dir /usr/local/lib/clang/22 \
  -isystem "/usr/include/c++/$GCCVER" \
  -isystem "/usr/include/c++/$GCCVER/aarch64-alpine-linux-musl" \
  -isystem "/usr/include/c++/$GCCVER/backward" \
  -isystem /usr/local/lib/clang/22/include \
  -isystem /usr/include \
  -fPIE /tmp/lc_runtime.cpp \
  -o /tmp/lc_rt_only.o
cat > /tmp/lc_types.cpp << 'TYPEEOF'
struct ListNode { int val; ListNode *next; };
struct TreeNode { int val; TreeNode *left; TreeNode *right; };
ListNode _lc_dwarf_list = {0, nullptr};
TreeNode _lc_dwarf_tree = {0, nullptr, nullptr};
TYPEEOF
sudo /usr/local/bin/clang++ -std=c++17 -g -O0 -c -fintegrated-cc1 \
  -target aarch64-alpine-linux-musl \
  -fPIE /tmp/lc_types.cpp \
  -o /tmp/lc_types.o
sudo /usr/local/bin/ld.lld -flavor gnu -r /tmp/lc_rt_only.o /tmp/lc_types.o -o /opt/lc-debug/lc_runtime.o
sudo rm -f /tmp/lc_runtime.cpp /tmp/lc_rt_only.o /tmp/lc_types.cpp /tmp/lc_types.o
sudo chmod 644 /opt/lc-debug/lc_preamble.hpp.pch /opt/lc-debug/lc_runtime.o
ls -lh /usr/local/bin/llvm.wasm /opt/lc-debug/lc_preamble.hpp.pch /opt/lc-debug/lc_runtime.o

if [ "\${LC_KEEP_FULL_WASI:-0}" != "1" ]; then
  echo "=== Replacing /usr/local/bin/llvm.wasm with 8-byte WASI stub (resolved on host via llvm.wasm.dr) ==="
  sudo sh -c 'printf "\\000asm\\001\\000\\000\\000" > /usr/local/bin/llvm.wasm'
  sudo chmod 755 /usr/local/bin/llvm.wasm
fi

echo "=== Packing / into /mnt/out/lang-cpp.tar ==="
sudo tar -cf /mnt/out/lang-cpp.tar \
  --exclude='proc/*' \
  --exclude='sys/*' \
  --exclude='dev/*' \
  --exclude='tmp/*' \
  --exclude='run/*' \
  --exclude='mnt/*' \
  --exclude='var/cache/apk/*' \
  -C / .
echo "TAR DONE"
`;

async function main() {
  const t0 = performance.now();
  const distro = await fetchDistro("alpine");
  const vm = await createKernel({
    distro,
    net: new NetStack({ backend: directBackend() }),
    mounts: {
      "/mnt/cpp": { fs: nodeFs(CPP_DIR), readOnly: true },
      "/mnt/clang-res": { fs: nodeFs(CLANG_RES_DIR), readOnly: true },
      "/mnt/out": { fs: nodeFs(ASSETS_DIR), readOnly: false },
    },
  });
  const wasi = serveWasiPrograms(vm.vsock, { log: (m) => console.error("[wasi]", m) });
  try {
    const res = await vm.exec("sh", ["-c", GUEST_SCRIPT]);
    process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.exitCode !== 0) {
      throw new Error(`Guest build failed with exit code ${res.exitCode}`);
    }
  } finally {
    wasi.close();
    await vm.stop?.();
  }

  console.log("=== Building lang-cpp.erofs with mkfs.erofs (-zzstd -L kwroot) ===");
  if (fs.existsSync(EROFS_PATH)) fs.unlinkSync(EROFS_PATH);
  execFileSync(MKFS_EROFS, ["--quiet", "--tar=f", "-zzstd", "-L", "kwroot", EROFS_PATH, TAR_PATH], {
    stdio: "inherit",
  });
  fs.unlinkSync(TAR_PATH);

  if (process.env.LC_KEEP_FULL_WASI !== "1") {
    console.log("=== Generating assets/llvm.wasm.dr and updating assets/wasi-manifest.json ===");
    const rawWasm = fs.readFileSync(LLVM_WASM_PATH);
    const drBytes = zlib.deflateRawSync(rawWasm, { level: 6 });
    const drPath = path.join(ASSETS_DIR, "llvm.wasm.dr");
    fs.writeFileSync(`${drPath}.tmp`, drBytes);
    fs.renameSync(`${drPath}.tmp`, drPath);
    const drSha256 = crypto.createHash("sha256").update(drBytes).digest("hex");
    const manifestPath = path.join(ASSETS_DIR, "wasi-manifest.json");
    const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};
    manifest["llvm.wasm.dr"] = { sha256: drSha256, drBytes: drBytes.byteLength, rawBytes: rawWasm.byteLength };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    console.log(`Wrote llvm.wasm.dr (${(drBytes.byteLength / 1e6).toFixed(2)} MB, sha256=${drSha256.slice(0, 12)}...)`);
  }

  const sz = fs.statSync(EROFS_PATH).size;
  console.log(`Built ${EROFS_PATH}: ${(sz / (1024 * 1024)).toFixed(2)} MiB (${sz} bytes) in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
