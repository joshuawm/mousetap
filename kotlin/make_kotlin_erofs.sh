#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Build the Kotlin compiler and daemon on a dedicated OpenJDK 21 runtime.
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
MKFS_EROFS="${MKFS_EROFS:-mkfs.erofs}"
TAR_OUT="$ASSETS_DIR/lang-kotlin.tar"
EROFS_OUT="$ASSETS_DIR/lang-kotlin.erofs"
JAVA_EROFS="$ASSETS_DIR/kotlin-base.erofs"
if [ ! -f "$JAVA_EROFS" ] || [ "$LC_DIR/java/make_java_erofs.sh" -nt "$JAVA_EROFS" ]; then
    sh "$LC_DIR/java/make_java_erofs.sh" --kotlin-base
fi
BUILD_DATA="/tmp/lc-kotlin-build-data.img"

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT" "$BUILD_DATA"

echo "[make_kotlin_erofs] Downloading Kotlin 2.1.20 jars on host..."
HOST_DL="$(mktemp -d)"
trap 'rm -rf "$HOST_DL" "$BUILD_DATA"' EXIT
curl -fsSL https://github.com/JetBrains/kotlin/releases/download/v2.1.20/kotlin-compiler-2.1.20.zip -o "$HOST_DL/kt.zip"
unzip -q -j "$HOST_DL/kt.zip" \
    "kotlinc/lib/kotlin-compiler.jar" \
    "kotlinc/lib/kotlin-stdlib.jar" \
    "kotlinc/lib/annotations-13.0.jar" \
    "kotlinc/lib/kotlinx-coroutines-core-jvm.jar" \
    "kotlinc/lib/trove4j.jar" \
    -d "$HOST_DL/jars"
rm -f "$HOST_DL/kt.zip"

echo "[make_kotlin_erofs] Booting kotlin-base.erofs in unkernel to add trimmed Kotlin 2.1.20 + LcKotlinDaemon..."

node --experimental-wasm-jspi - "$LC_DIR" "$JAVA_EROFS" "$BUILD_DATA" "$HOST_DL/jars" <<'EOF'
const { sdk, kernel: kernelPath } = await import(`${process.argv[2]}/scripts/sdk.mjs`);
const { bundledBoot, createImageFromKwsparse, createKernel, nodeFs, openDisk } = sdk;
import fs from "node:fs";

const lcDir = process.argv[2];
const javaErofs = process.argv[3];
const buildData = process.argv[4];
const hostJars = process.argv[5];
const mod = await WebAssembly.compile(fs.readFileSync(kernelPath));
await createImageFromKwsparse(buildData, bundledBoot(mod).datadisk);

const vm = await createKernel({
	kernel: mod,
	distro: javaErofs,
	disks: [await openDisk(buildData)],
	memoryMiB: 1024,
	mounts: {
		"/mnt/lc": { fs: nodeFs(lcDir), readOnly: false },
		"/mnt/jars": { fs: nodeFs(hostJars), readOnly: true },
	},
});

const guestScript = `
set -eu
modules=$(java --list-modules)
for module in java.desktop java.logging java.naming jdk.unsupported jdk.zipfs; do
    echo "$modules" | grep -F "$module@"
done
mkdir -p /opt/lc-debug/kotlin
cp /mnt/jars/*.jar /opt/lc-debug/kotlin/
chmod 644 /opt/lc-debug/kotlin/*.jar

javac -J-XX:TieredStopAtLevel=1 -J-XX:CICompilerCount=1 \
    -cp "/opt/lc-debug/kotlin/*" \
    -d /opt/lc-debug/kotlin \
    /mnt/lc/java/TreeNode.java /mnt/lc/java/ListNode.java /mnt/lc/java/LcJavaDaemon.java \
    /mnt/lc/java/GuestSupport.java /mnt/lc/kotlin/LcKotlinDaemon.java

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
