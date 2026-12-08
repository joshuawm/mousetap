#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Build /data/lc-debug/assets/lang-kotlin.erofs on top of lang-java.erofs (reuses trimmed OpenJDK 21!).
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
MKFS_EROFS="/data/unkernel/vendor/toolchain/erofs-utils/bin/mkfs.erofs"
TAR_OUT="$ASSETS_DIR/lang-kotlin.tar"
EROFS_OUT="$ASSETS_DIR/lang-kotlin.erofs"
JAVA_EROFS="$ASSETS_DIR/lang-java.erofs"
BUILD_DATA="/tmp/lc-kotlin-build-data.img"

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT" "$EROFS_OUT" "$BUILD_DATA"

echo "[make_kotlin_erofs] Booting lang-java.erofs in unkernel to add trimmed Kotlin 2.1.20 + LcKotlinDaemon..."

node --experimental-wasm-jspi - "$LC_DIR" "$JAVA_EROFS" "$BUILD_DATA" <<'EOF'
import { bundledBoot, createImageFromKwsparse, createKernel, directBackend, nodeFs, openDisk } from "/data/unkernel/js/node.ts";
import fs from "node:fs";

const lcDir = process.argv[2];
const javaErofs = process.argv[3];
const buildData = process.argv[4];
const kernelPath = "/data/unkernel/vendor/build/bundle/unkernel.wasm";
const mod = await WebAssembly.compile(fs.readFileSync(kernelPath));
await createImageFromKwsparse(buildData, bundledBoot(mod).datadisk);

const vm = await createKernel({
	kernel: mod,
	distro: javaErofs,
	disks: [await openDisk(buildData)],
	memoryMiB: 1024,
	net: directBackend(),
	mounts: {
		"/mnt/lc": { fs: nodeFs(lcDir), readOnly: false },
	},
});

const guestScript = `
set -eu
apk add --no-cache curl unzip >/dev/null
mkdir -p /opt/lc-debug/kotlin /tmp/ktdl
curl -fsSL https://github.com/JetBrains/kotlin/releases/download/v2.1.20/kotlin-compiler-2.1.20.zip -o /tmp/ktdl/kt.zip
# Extract ONLY the 3 jars needed for in-process K2JVMCompiler + runtime (skip scripting, daemon, reflect, js, etc.)
unzip -q -j /tmp/ktdl/kt.zip \
    "kotlinc/lib/kotlin-compiler.jar" \
    "kotlinc/lib/kotlin-stdlib.jar" \
    "kotlinc/lib/annotations-13.0.jar" \
    "kotlinc/lib/kotlinx-coroutines-core-jvm.jar" \
    "kotlinc/lib/trove4j.jar" \
    -d /opt/lc-debug/kotlin
rm -rf /tmp/ktdl
apk del curl unzip >/dev/null 2>&1 || true

javac -J-XX:TieredStopAtLevel=1 -J-XX:CICompilerCount=1 \
    -cp "/opt/lc-debug/kotlin/*" \
    -d /opt/lc-debug/kotlin \
    /mnt/lc/kotlin/LcKotlinDaemon.java

du -sh /opt/lc-debug/kotlin

tar -cf /mnt/lc/assets/lang-kotlin.tar \
    --exclude='proc/*' --exclude='sys/*' --exclude='dev/*' \
    --exclude='tmp/*' --exclude='run/*' --exclude='mnt/*' --exclude='data/*' \
    --exclude='var/cache/apk/*' \
    -C / .
ls -lh /mnt/lc/assets/lang-kotlin.tar
`;

try {
	const res = await vm.exec("sh", ["-c", guestScript], { user: "root", timeout: 180000 });
	process.stdout.write(res.stdout);
	if (res.stderr) process.stderr.write(res.stderr);
	if (res.exitCode !== 0) process.exit(res.exitCode);
} finally {
	try { vm.stop({ reason: "done" }); } catch {}
}
process.exit(0);
EOF

rm -f "$BUILD_DATA"
echo "[make_kotlin_erofs] Building $EROFS_OUT with mkfs.erofs (-zzstd,9)..."
"$MKFS_EROFS" -L kwroot -zzstd,9 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_kotlin_erofs] DONE: $EROFS_OUT"
