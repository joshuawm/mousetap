#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Build /data/lc-debug/assets/lang-swift.erofs:
#   Debian Trixie + Swift 6.0.3 (swiftlang + libc6-dev) + GDB + python3 + gdb_daemon.py + swift_inspect.py
#   Aggressively stripped of LLDB (~325 MB), SourceKit (~400 MB), lib_InternalSwiftScan.so (~178 MB),
#   lib/swift/embedded (~200 MB), lib/swift_static (~150 MB), clang-17 (~153 MB, replaced by 6-line gcc shim),
#   libLTO.so (~85 MB), gcc cc1/lto1 (~87 MB), DocC/Format/SwiftPM/llvm-* tools, and .swiftdoc/.swiftinterface.
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
MKFS_EROFS="/data/unkernel/vendor/toolchain/erofs-utils/bin/mkfs.erofs"
TAR_OUT="$ASSETS_DIR/lang-swift.tar"
EROFS_OUT="$ASSETS_DIR/lang-swift.erofs"
BUILD_DATA="$SCRIPT_DIR/.build-data.img"

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT" "$EROFS_OUT" "$BUILD_DATA"

echo "[make_swift_erofs] Booting Debian in unkernel to install & strip Swift 6.0.3 + GDB + python3..."

node --experimental-wasm-jspi - "$LC_DIR" "$BUILD_DATA" <<'EOF'
import { bundledBoot, createImageFromKwsparse, createKernel, directBackend, fetchDistro, nodeFs, openDisk } from "/data/unkernel/js/node.ts";
import fs from "node:fs";

const lcDir = process.argv[2];
const buildData = process.argv[3];
const kernelPath = "/data/unkernel/vendor/build/bundle/unkernel.wasm";
const mod = await WebAssembly.compile(fs.readFileSync(kernelPath));
await createImageFromKwsparse(buildData, bundledBoot(mod).datadisk);

const vm = await createKernel({
	kernel: mod,
	distro: await fetchDistro("debian"),
	disks: [await openDisk(buildData)],
	memoryMiB: 1536,
	net: directBackend(),
	mounts: {
		"/mnt/lc": { fs: nodeFs(lcDir), readOnly: false },
	},
});

const guestScript = `
set -eu
apt-get update -qq
apt-get install -y -qq --no-install-recommends swiftlang libc6-dev gdb python3 >/dev/null

echo "[guest] Removing >1.5 GiB of unused Swift/LLVM/GCC components..."
rm -rf \
    /usr/libexec/swift/bin/lldb* \
    /usr/libexec/swift/bin/sourcekit-lsp \
    /usr/libexec/swift/bin/swift-docc* \
    /usr/libexec/swift/bin/docc \
    /usr/libexec/swift/bin/swift-format* \
    /usr/libexec/swift/bin/swift-package* \
    /usr/libexec/swift/bin/swift-build* \
    /usr/libexec/swift/bin/swift-test* \
    /usr/libexec/swift/bin/swift-run* \
    /usr/libexec/swift/bin/swift-experimental-sdk* \
    /usr/libexec/swift/bin/swift-sdk* \
    /usr/libexec/swift/bin/swift-symbolgraph-extract \
    /usr/libexec/swift/bin/swift-api-digester \
    /usr/libexec/swift/bin/swift-api-checker.py \
    /usr/libexec/swift/bin/clang* \
    /usr/libexec/swift/bin/lld* \
    /usr/libexec/swift/bin/ld.lld* \
    /usr/libexec/swift/bin/llvm-* \
    /usr/libexec/swift/lib/liblldb* \
    /usr/libexec/swift/lib/libsourcekitd* \
    /usr/libexec/swift/lib/libLTO.so* \
    /usr/libexec/swift/lib/swift/host/lib_InternalSwiftScan.so \
    /usr/libexec/swift/lib/swift/embedded \
    /usr/libexec/swift/lib/swift_static \
    /usr/libexec/swift/lib/swift/pm \
    /usr/libexec/swift/lib/swift/Framework* \
    /usr/libexec/swift/share \
    /usr/libexec/gcc/aarch64-linux-gnu/*/cc1 \
    /usr/libexec/gcc/aarch64-linux-gnu/*/lto1 \
    /usr/bin/aarch64-linux-gnu-lto-dump* \
    /usr/share/doc \
    /usr/share/man \
    /usr/share/locale \
    /var/lib/apt/lists/* \
    /var/cache/apt/archives/*

find /usr/libexec/swift -name '*.swiftdoc' -o -name '*.swiftsourceinfo' -o -name '*.swiftinterface' | xargs -r rm -f

# Replace 153 MB clang-17 with a 6-line linker-driver shim forwarding to system gcc/ld.bfd.
cat <<'SHIM' > /usr/libexec/swift/bin/clang
#!/bin/sh
n=$#
while [ "$n" -gt 0 ]; do
  a=$1; shift; n=$((n-1))
  case "$a" in
    --target=*|-fuse-ld=*) continue ;;
  esac
  set -- "$@" "$a"
done
exec /usr/bin/gcc "$@"
SHIM
chmod 755 /usr/libexec/swift/bin/clang

mkdir -p /opt/lc-debug/swift
cp /mnt/lc/cpp-clang/gdb_daemon.py /opt/lc-debug/gdb_daemon.py
cp /mnt/lc/swift/harness_swift.py /opt/lc-debug/swift/harness_swift.py
cp /mnt/lc/swift/swift_inspect.py /opt/lc-debug/swift/swift_inspect.py
chmod 755 /opt/lc-debug/gdb_daemon.py
chmod 644 /opt/lc-debug/swift/harness_swift.py /opt/lc-debug/swift/swift_inspect.py

echo "[guest] Precompiling /opt/lc-debug/swift/LcHarness.{o,swiftmodule} (~3.5x faster user compiles)..."
python3 -c "import sys; sys.path.insert(0, '/opt/lc-debug/swift'); import harness_swift; open('/tmp/LcHarness.swift', 'w').write(harness_swift.emit_module_source())"
swiftc -Onone -parse-as-library -emit-module -emit-object -module-name LcHarness \
    /tmp/LcHarness.swift \
    -o /opt/lc-debug/swift/LcHarness.o \
    -emit-module-path /opt/lc-debug/swift/LcHarness.swiftmodule
chmod 644 /opt/lc-debug/swift/LcHarness.o /opt/lc-debug/swift/LcHarness.swiftmodule
rm -f /tmp/LcHarness.swift
ls -lh /opt/lc-debug/swift/LcHarness.*

echo "[guest] Smoke-testing stripped swiftc -g -Onone -use-ld=bfd + GDB swift_inspect.py..."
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

swiftc -g -Onone -use-ld=bfd /tmp/hi.swift -o /tmp/hi_swift
/tmp/hi_swift
gdb -q -nx -batch -x /opt/lc-debug/swift/swift_inspect.py \
    -ex "b hi.swift:5" -ex "run" -ex "c" -ex "lc-locals" -ex "lc-eval diff" -ex "quit" \
    /tmp/hi_swift
rm -f /tmp/hi.swift /tmp/hi_swift

du -sh /usr/libexec/swift /opt/lc-debug

tar -cf /mnt/lc/assets/lang-swift.tar \
    --exclude='proc/*' --exclude='sys/*' --exclude='dev/*' \
    --exclude='tmp/*' --exclude='run/*' --exclude='mnt/*' --exclude='data/*' \
    -C / .
ls -lh /mnt/lc/assets/lang-swift.tar
`;

try {
	const res = await vm.exec("sh", ["-c", guestScript], { user: "root", timeout: 600000 });
	process.stdout.write(res.stdout);
	if (res.stderr) process.stderr.write(res.stderr);
	if (res.exitCode !== 0) process.exit(res.exitCode);
} finally {
	try { vm.stop({ reason: "done" }); } catch {}
}
process.exit(0);
EOF

rm -f "$BUILD_DATA"
echo "[make_swift_erofs] Building $EROFS_OUT with mkfs.erofs (-zzstd,9)..."
"$MKFS_EROFS" -L kwroot -zzstd,9 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_swift_erofs] DONE: $EROFS_OUT"
