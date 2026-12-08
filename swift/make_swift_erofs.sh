#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Build /data/lc-debug/assets/lang-swift.erofs:
#   Debian Trixie + Swift 6.0.3 (swiftlang + libc6-dev) + GDB + swift_inspect.py
#   Aggressively stripped of LLDB (~325 MB), SourceKit (~400 MB), DocC/Format/SwiftPM,
#   lib_FoundationICU.so (~39 MB), and .swiftdoc/.swiftinterface to shrink from 2.1 GiB to ~100-120 MB EROFS!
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

echo "[make_swift_erofs] Booting Debian in unkernel to install & strip Swift 6.0.3 + GDB..."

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
apt-get install -y -qq --no-install-recommends swiftlang libc6-dev gdb >/dev/null

echo "[guest] Removing LLDB (~325 MB), SourceKit (~400 MB), DocC, SwiftPM, ICU, docs..."
rm -rf \
    /usr/libexec/swift/bin/lldb* \
    /usr/libexec/swift/bin/sourcekit-lsp \
    /usr/libexec/swift/bin/swift-docc* \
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
    /usr/libexec/swift/bin/clangd \
    /usr/libexec/swift/bin/lld* \
    /usr/libexec/swift/bin/ld.lld* \
    /usr/libexec/swift/lib/liblldb* \
    /usr/libexec/swift/lib/libsourcekitd* \
    /usr/libexec/swift/lib/lib_InternalSwiftScan* \
    /usr/libexec/swift/lib/swift_static \
    /usr/libexec/swift/lib/swift/pm \
    /usr/libexec/swift/lib/swift/Framework* \
    /usr/libexec/swift/share \
    /usr/share/doc \
    /usr/share/man \
    /usr/share/locale \
    /var/lib/apt/lists/* \
    /var/cache/apt/archives/*

find /usr/libexec/swift -name '*.swiftdoc' -o -name '*.swiftsourceinfo' -o -name '*.swiftinterface' | xargs -r rm -f

mkdir -p /opt/lc-debug/swift
cp /mnt/lc/swift/swift_inspect.py /opt/lc-debug/swift/swift_inspect.py

echo "[guest] Smoke-testing stripped swiftc -g -use-ld=bfd + GDB swift_inspect.py..."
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
let res = twoSum([2, 7, 11, 15], 9)
print("Swift ok:", res)
SWIFTEOF

swiftc -g -Onone -use-ld=bfd /tmp/hi.swift -o /tmp/hi_swift
/tmp/hi_swift
gdb -q -batch -x /opt/lc-debug/swift/swift_inspect.py \
    -ex "b hi.swift:5" -ex "run" -ex "lc-locals" -ex "lc-eval diff" -ex "quit" \
    /tmp/hi_swift
rm -f /tmp/hi.swift /tmp/hi_swift

du -sh /usr/libexec/swift /opt/lc-debug/swift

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
