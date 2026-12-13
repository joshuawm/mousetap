#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Build assets/lang-scala.erofs on top of lang-java.erofs (reuses trimmed OpenJDK 21!).
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
UNKERNEL_DIR="${UNKERNEL_DIR:-$(cd "$LC_DIR/.." && pwd)/unkernel}"
export UNKERNEL_DIR
MKFS_EROFS="$UNKERNEL_DIR/vendor/toolchain/erofs-utils/bin/mkfs.erofs"
TAR_OUT="$ASSETS_DIR/lang-scala.tar"
EROFS_OUT="$ASSETS_DIR/lang-scala.erofs"
JAVA_EROFS="$ASSETS_DIR/lang-java.erofs"
BUILD_DATA="$SCRIPT_DIR/.build-data.img"

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT" "$EROFS_OUT" "$BUILD_DATA"

echo "[make_scala_erofs] Downloading Scala 2.13.16 jars on host..."
HOST_DL="$(mktemp -d)"
trap 'rm -rf "$HOST_DL" "$BUILD_DATA"' EXIT
BASE="https://repo1.maven.org/maven2/org/scala-lang"
VER="2.13.16"
curl -fsSL "$BASE/scala-library/$VER/scala-library-$VER.jar" -o "$HOST_DL/scala-library-$VER.jar"
curl -fsSL "$BASE/scala-reflect/$VER/scala-reflect-$VER.jar" -o "$HOST_DL/scala-reflect-$VER.jar"
curl -fsSL "$BASE/scala-compiler/$VER/scala-compiler-$VER.jar" -o "$HOST_DL/scala-compiler-$VER.jar"

echo "[make_scala_erofs] Booting lang-java.erofs in unkernel to add Scala 2.13.16 + LcScalaDaemon..."

node --experimental-wasm-jspi - "$LC_DIR" "$JAVA_EROFS" "$BUILD_DATA" "$HOST_DL" <<'EOF'
import { bundledBoot, createImageFromKwsparse, createKernel, nodeFs, openDisk } from "../../unkernel/js/node.ts";
import fs from "node:fs";

const lcDir = process.argv[2];
const javaErofs = process.argv[3];
const buildData = process.argv[4];
const hostJars = process.argv[5];
const kernelPath = `${process.env.UNKERNEL_DIR}/vendor/build/bundle/unkernel.wasm`;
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
mkdir -p /opt/lc-debug/scala/classes
VER="2.13.16"
cp /mnt/jars/*.jar /opt/lc-debug/scala/
chmod 644 /opt/lc-debug/scala/*.jar

echo "[guest] Compiling ListNode.scala + TreeNode.scala with scalac..."
java -Xmx384m -XX:TieredStopAtLevel=1 -XX:CICompilerCount=1 \
    -cp "/opt/lc-debug/scala/*" \
    scala.tools.nsc.Main \
    -classpath "/opt/lc-debug/scala/scala-library-$VER.jar" \
    -d /opt/lc-debug/scala/classes \
    /mnt/lc/scala/ListNode.scala \
    /mnt/lc/scala/TreeNode.scala

echo "[guest] Compiling LcScalaDaemon.java..."
javac -J-XX:TieredStopAtLevel=1 -J-XX:CICompilerCount=1 \
    -cp "/opt/lc-debug/scala/*" \
    -d /opt/lc-debug/scala/classes \
    /mnt/lc/java/GuestSupport.java /mnt/lc/scala/LcScalaDaemon.java

echo "[guest] Smoke-testing LcScalaDaemon..."
java -Xmx384m -XX:TieredStopAtLevel=1 -XX:CICompilerCount=1 \
    -cp "/opt/lc-debug/scala/classes:/opt/lc-debug/scala/*" \
    LcScalaDaemon <<'SCALAEOF'
{"cmd":"start","metaData":{"name":"twoSum","params":[{"name":"nums","type":"integer[]"},{"name":"target","type":"integer"}],"return":{"type":"integer[]"}},"code":"object Solution {\\n    def twoSum(nums: Array[Int], target: Int): Array[Int] = {\\n        val map = scala.collection.mutable.HashMap[Int, Int]()\\n        for (i <- nums.indices) {\\n            val diff = target - nums(i)\\n            if (map.contains(diff)) return Array(map(diff), i)\\n            map(nums(i)) = i\\n        }\\n        Array()\\n    }\\n}\\n","testCase":"[2,7,11,15]\\n9","breakpoints":[6]}
{"cmd":"eval","expr":"diff"}
{"cmd":"stepOver"}
{"cmd":"continue"}
{"cmd":"quit"}
SCALAEOF

du -sh /opt/lc-debug/scala

tar -cf /mnt/lc/assets/lang-scala.tar \
    --exclude='proc/*' --exclude='sys/*' --exclude='dev/*' \
    --exclude='tmp/*' --exclude='run/*' --exclude='mnt/*' --exclude='data/*' \
    --exclude='var/cache/apk/*' \
    -C / .
ls -lh /mnt/lc/assets/lang-scala.tar
`;

try {
	const res = await vm.exec("sh", ["-c", guestScript], { user: "root", timeout: 240000 });
	process.stdout.write(res.stdout);
	if (res.stderr) process.stderr.write(res.stderr);
	if (res.exitCode !== 0) process.exit(res.exitCode);
} finally {
	try { vm.stop({ reason: "done" }); } catch {}
	fs.rmSync(buildData, { force: true });
}
process.exit(0);
EOF

echo "[make_scala_erofs] Building $EROFS_OUT with mkfs.erofs (-zzstd,9)..."
"$MKFS_EROFS" -L kwroot -zzstd,9 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_scala_erofs] DONE: $EROFS_OUT"
