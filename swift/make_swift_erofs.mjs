#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
//
// Build /data/lc-debug/assets/lang-swift.erofs:
//   Debian Trixie + minimal Swift 6.3.3 AArch64 runtime & modules (/usr/lib/swift)
//   + WASI stubs for swift-frontend.wasm & llvm.wasm/ld.lld
//   + /opt/lc-debug/swiftc-wasi + GDB + trimmed Python3 + gdb_daemon.py + swift_inspect.py
//
// Also compresses /data/swift-wasi-build/out/swift-frontend.wasm -> assets/swift-frontend.wasm.dr
// and updates assets/wasi-manifest.json.
//
// Usage:
//   node --experimental-wasm-jspi swift/make_swift_erofs.mjs

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  bundledBoot,
  createImageFromKwsparse,
  createKernel,
  directBackend,
  fetchDistro,
  nodeFs,
  openDisk,
  serveWasiPrograms,
} from "/data/unkernel/js/node.ts";

const SWIFT_DIR = path.resolve(import.meta.dirname);
const LC_DIR = path.resolve(SWIFT_DIR, "..");
const ASSETS_DIR = path.join(LC_DIR, "assets");
const MKFS_EROFS = "/data/unkernel/vendor/toolchain/erofs-utils/bin/mkfs.erofs";
const KERNEL_WASM = "/data/unkernel/vendor/build/bundle/unkernel.wasm";
const TAR_PATH = path.join(ASSETS_DIR, "lang-swift.tar");
const EROFS_PATH = path.join(ASSETS_DIR, "lang-swift.erofs");
const BUILD_DATA = path.join(SWIFT_DIR, ".build-data.img");

const SWIFT_FRONTEND_WASM =
  process.env.SWIFT_FRONTEND_WASM || "/data/swift-wasi-build/out/swift-frontend.wasm";
const SWIFT_SYSROOT =
  process.env.SWIFT_SYSROOT || "/data/swift-wasi-build/swift-sysroot-aarch64";
const LLVM_WASM =
  process.env.LLVM_WASM || path.resolve(LC_DIR, "cpp-clang/build-clang-wasm/out/llvm.wasm");

for (const f of [SWIFT_FRONTEND_WASM, LLVM_WASM]) {
  if (!fs.existsSync(f)) {
    console.error(`missing input: ${f}`);
    process.exit(1);
  }
}
if (!fs.existsSync(path.join(SWIFT_SYSROOT, "linux/libswiftCore.so"))) {
  console.error(`sysroot lacks linux/libswiftCore.so: ${SWIFT_SYSROOT}`);
  process.exit(1);
}

fs.mkdirSync(ASSETS_DIR, { recursive: true });
for (const p of [TAR_PATH, EROFS_PATH, BUILD_DATA]) {
  fs.rmSync(p, { force: true });
}

const GUEST_SCRIPT = `
set -eu

echo "[make_swift_erofs] Installing runtime & debug packages (gdb, python3, libc6-dev, libstdc++6, libatomic1, libgcc-14-dev)..."
apt-get update -qq
apt-get install -y -qq --no-install-recommends gdb python3 libc6-dev libgcc-14-dev libstdc++6 libatomic1 >/dev/null

GCCLIB=$(ls -d /usr/lib/gcc/aarch64-linux-gnu/* | sort | tail -n 1)
echo "[make_swift_erofs] Keeping CRT + libgcc.a from $GCCLIB and purging sanitizer archives..."
mkdir -p /tmp/gcc-crt
cp -a "$GCCLIB"/crtbegin*.o "$GCCLIB"/crtend*.o "$GCCLIB"/libgcc.a "$GCCLIB"/libgcc_eh.a "$GCCLIB"/libgcc_s.so* /tmp/gcc-crt/
apt-get purge -y -qq libgcc-14-dev >/dev/null
apt-get autoremove -y -qq >/dev/null
mkdir -p "$GCCLIB"
cp -a /tmp/gcc-crt/* "$GCCLIB/"
chmod -R a+rX "$GCCLIB"
rm -rf /tmp/gcc-crt

echo "[make_swift_erofs] Trimming Python3 stdlib & docs..."
PYDIR=$(ls -d /usr/lib/python3.* | head -n 1)
rm -rf \\
  "$PYDIR/test" "$PYDIR/idlelib" "$PYDIR/pydoc_data" "$PYDIR/ensurepip" \\
  "$PYDIR/tkinter" "$PYDIR/turtledemo" "$PYDIR/unittest" "$PYDIR/lib2to3" \\
  /usr/share/doc /usr/share/man /usr/share/info /usr/share/locale \\
  /var/lib/apt/lists/* /var/cache/apt/archives/*

echo "[make_swift_erofs] Installing Swift 6.3.3 AArch64 runtime sysroot (trimmed)..."
mkdir -p /usr/lib/swift
cp -a /mnt/swift-sysroot/. /usr/lib/swift/
# Drop optional modules/libraries not needed by LeetCode Swift solutions.
rm -rf \\
  /usr/lib/swift/linux/libswift_Differentiation.so \\
  /usr/lib/swift/linux/_Differentiation.swiftmodule \\
  /usr/lib/swift/linux/libswiftRegexBuilder.so \\
  /usr/lib/swift/linux/RegexBuilder.swiftmodule \\
  /usr/lib/swift/linux/libswiftDistributed.so \\
  /usr/lib/swift/linux/Distributed.swiftmodule \\
  /usr/lib/swift/linux/libswiftObservation.so \\
  /usr/lib/swift/linux/Observation.swiftmodule \\
  /usr/lib/swift/linux/libswiftRuntime.so \\
  /usr/lib/swift/linux/Runtime.swiftmodule \\
  /usr/lib/swift/linux/Cxx.swiftmodule \\
  /usr/lib/swift/linux/CxxStdlib.swiftmodule \\
  /usr/lib/swift/linux/_TestDiscovery.swiftmodule
chmod -R a+rX /usr/lib/swift

echo "[make_swift_erofs] Installing WASI compilers + /opt/lc-debug tooling..."
mkdir -p /usr/local/bin /opt/lc-debug/swift
cp /mnt/swift-wasm/swift-frontend.wasm /usr/local/bin/swift-frontend.wasm
cp /mnt/llvm-wasm/llvm.wasm /usr/local/bin/llvm.wasm
chmod 755 /usr/local/bin/swift-frontend.wasm /usr/local/bin/llvm.wasm
ln -sf llvm.wasm /usr/local/bin/ld.lld

cp /mnt/lc/cpp-clang/gdb_daemon.py /opt/lc-debug/gdb_daemon.py
cp /mnt/lc/swift/swiftc-wasi /opt/lc-debug/swiftc-wasi
cp /mnt/lc/swift/harness_swift.py /opt/lc-debug/swift/harness_swift.py
cp /mnt/lc/swift/swift_inspect.py /opt/lc-debug/swift/swift_inspect.py
chmod 755 /opt/lc-debug/gdb_daemon.py /opt/lc-debug/swiftc-wasi
chmod 644 /opt/lc-debug/swift/harness_swift.py /opt/lc-debug/swift/swift_inspect.py

echo "[make_swift_erofs] Precompiling /opt/lc-debug/swift/LcHarness.{o,swiftmodule}..."
python3 -c "import sys; sys.path.insert(0, '/opt/lc-debug/swift'); import harness_swift; open('/tmp/LcHarness.swift', 'w').write(harness_swift.emit_module_source())"
mkdir -p /tmp/swift-modcache
/usr/local/bin/swift-frontend.wasm -frontend -c -parse-as-library \
  -emit-module -emit-module-path /opt/lc-debug/swift/LcHarness.swiftmodule \
  -module-name LcHarness \
  -target aarch64-unknown-linux-gnu -g -Onone \
  -resource-dir /usr/lib/swift \
  -module-cache-path /tmp/swift-modcache \
  /tmp/LcHarness.swift -o /opt/lc-debug/swift/LcHarness.o
chmod 644 /opt/lc-debug/swift/LcHarness.o /opt/lc-debug/swift/LcHarness.swiftmodule
rm -rf /tmp/LcHarness.swift /tmp/swift-modcache
ls -lh /opt/lc-debug/swift/LcHarness.*

echo "[make_swift_erofs] Smoke test: compile + link + run + GDB swift_inspect.py via swiftc-wasi..."
cat <<'SWIFTEOF' > /tmp/hi.swift
func twoSum(_ nums: [Int], _ target: Int) -> [Int] {
    var map: [Int: Int] = [:]
    for i in 0..<nums.count {
        let diff = target - nums[i]
        if let j = map[diff] { return [j, i] }
        map[nums[i]] = i
    }
    return []
}
print("Swift ok:", twoSum([2, 7, 11, 15], 9))
SWIFTEOF

t0=$(date +%s%3N)
/opt/lc-debug/swiftc-wasi /tmp/hi.swift -o /tmp/hi_swift
t1=$(date +%s%3N)
echo "SWIFTC_WASI_MS=$((t1 - t0))"
/tmp/hi_swift
gdb -q -nx -batch -x /opt/lc-debug/swift/swift_inspect.py \
  -ex "b hi.swift:5" -ex "run" -ex "c" -ex "lc-locals" -ex "lc-eval diff" -ex "quit" \
  /tmp/hi_swift
rm -rf /tmp/hi.swift /tmp/hi_swift /tmp/swift-modcache

if [ "\${LC_KEEP_FULL_WASI:-0}" != "1" ]; then
  echo "[make_swift_erofs] Replacing swift-frontend.wasm & llvm.wasm with 8-byte WASI stubs..."
  printf "\\000asm\\001\\000\\000\\000" > /usr/local/bin/swift-frontend.wasm
  printf "\\000asm\\001\\000\\000\\000" > /usr/local/bin/llvm.wasm
  chmod 755 /usr/local/bin/swift-frontend.wasm /usr/local/bin/llvm.wasm
fi

du -sh /usr/lib/swift /opt/lc-debug

echo "[make_swift_erofs] Packing / into /mnt/out/lang-swift.tar..."
tar -cf /mnt/out/lang-swift.tar \\
  --exclude='proc/*' --exclude='sys/*' --exclude='dev/*' \\
  --exclude='tmp/*' --exclude='run/*' --exclude='mnt/*' --exclude='data/*' \\
  -C / .
ls -lh /mnt/out/lang-swift.tar
`;

async function main() {
  const t0 = performance.now();
  const mod = await WebAssembly.compile(fs.readFileSync(KERNEL_WASM));
  await createImageFromKwsparse(BUILD_DATA, bundledBoot(mod).datadisk);

  const vm = await createKernel({
    kernel: mod,
    distro: await fetchDistro("debian"),
    disks: [await openDisk(BUILD_DATA)],
    memoryMiB: 1024,
    net: directBackend(),
    mounts: {
      "/mnt/lc": { fs: nodeFs(LC_DIR), readOnly: true },
      "/mnt/swift-wasm": { fs: nodeFs(path.dirname(SWIFT_FRONTEND_WASM)), readOnly: true },
      "/mnt/swift-sysroot": { fs: nodeFs(SWIFT_SYSROOT), readOnly: true },
      "/mnt/llvm-wasm": { fs: nodeFs(path.dirname(LLVM_WASM)), readOnly: true },
      "/mnt/out": { fs: nodeFs(ASSETS_DIR), readOnly: false },
    },
  });

  const wasi = serveWasiPrograms(vm.vsock, { log: (m) => console.error("[wasi]", m) });
  try {
    const res = await vm.exec("sh", ["-c", GUEST_SCRIPT], { user: "root", timeout: 600000 });
    process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.exitCode !== 0) {
      throw new Error(`Guest build failed with exit code ${res.exitCode}`);
    }
  } finally {
    try { wasi.close(); } catch {}
    try { await vm.stop?.(); } catch {}
    fs.rmSync(BUILD_DATA, { force: true });
  }

  console.log("[make_swift_erofs] Building lang-swift.erofs with mkfs.erofs (-zzstd,9)...");
  execFileSync(
    MKFS_EROFS,
    ["-L", "kwroot", "-zzstd,9", "-C65536", "--tar=f", `${EROFS_PATH}.tmp`, TAR_PATH],
    { stdio: "inherit" }
  );
  fs.renameSync(`${EROFS_PATH}.tmp`, EROFS_PATH);
  fs.rmSync(TAR_PATH, { force: true });

  if (process.env.LC_KEEP_FULL_WASI !== "1") {
    console.log("[make_swift_erofs] Compressing swift-frontend.wasm.dr & updating wasi-manifest.json...");
    const manifestPath = path.join(ASSETS_DIR, "wasi-manifest.json");
    const manifest = fs.existsSync(manifestPath)
      ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
      : {};
    const rawWasm = fs.readFileSync(SWIFT_FRONTEND_WASM);
    const drBytes = zlib.deflateRawSync(rawWasm, { level: 6 });
    const drPath = path.join(ASSETS_DIR, "swift-frontend.wasm.dr");
    fs.writeFileSync(`${drPath}.tmp`, drBytes);
    fs.renameSync(`${drPath}.tmp`, drPath);
    const drSha256 = crypto.createHash("sha256").update(drBytes).digest("hex");
    manifest["swift-frontend.wasm.dr"] = {
      sha256: drSha256,
      drBytes: drBytes.byteLength,
      rawBytes: rawWasm.byteLength,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    console.log(
      `Wrote swift-frontend.wasm.dr (${(drBytes.byteLength / 1e6).toFixed(2)} MB, sha256=${drSha256.slice(0, 12)}...)`
    );
  }

  const sz = fs.statSync(EROFS_PATH).size;
  console.log(
    `[make_swift_erofs] DONE: ${EROFS_PATH} (${(sz / (1024 * 1024)).toFixed(2)} MiB [${sz} bytes]) in ${((performance.now() - t0) / 1000).toFixed(1)}s`
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
