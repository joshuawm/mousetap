#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Build /data/lc-debug/assets/lang-java.erofs (Alpine + trimmed openjdk21-jdk + compiled LcJavaDaemon).
# Usage:
#   ./make_java_erofs.sh                  # full build from fresh Alpine + apk add openjdk21-jdk
#   ./make_java_erofs.sh --update-classes # fast rebuild reusing existing lang-java.erofs JDK
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
MKFS_EROFS="/data/unkernel/vendor/toolchain/erofs-utils/bin/mkfs.erofs"
TAR_OUT="$ASSETS_DIR/lang-java.tar"
EROFS_OUT="$ASSETS_DIR/lang-java.erofs"
UPDATE_ONLY=0
if [ "${1:-}" = "--update-classes" ] && [ -f "$EROFS_OUT" ]; then
    UPDATE_ONLY=1
fi

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT"

if [ "$UPDATE_ONLY" = "1" ]; then
    echo "[make_java_erofs] Fast update: booting existing $EROFS_OUT to recompile LcJavaDaemon..."
else
    rm -f "$EROFS_OUT"
    echo "[make_java_erofs] Full build: booting Alpine in unkernel to install openjdk21-jdk and compile LcJavaDaemon..."
fi

node --experimental-wasm-jspi - "$LC_DIR" "$EROFS_OUT" "$UPDATE_ONLY" <<'EOF'
import { createKernel, directBackend, fetchDistro, nodeFs } from "/data/unkernel/js/node.ts";

const lcDir = process.argv[2];
const erofsOut = process.argv[3];
const updateOnly = process.argv[4] === "1";

const distro = updateOnly ? erofsOut : await fetchDistro("alpine");
const vm = await createKernel({
	distro,
	net: updateOnly ? undefined : directBackend(),
	mounts: {
		"/mnt/lc": { fs: nodeFs(lcDir), readOnly: false },
	},
});

const installPart = updateOnly
	? ""
	: `
if ! grep -q '^[^#].*community' /etc/apk/repositories; then
    MAIN_URL=$(grep '^[^#].*/main' /etc/apk/repositories | head -n 1)
    echo "$MAIN_URL" | sed 's|/main$|/community|' >> /etc/apk/repositories
fi
echo "[guest] Installing openjdk21-jdk..."
apk add --no-cache openjdk21-jdk

echo "[guest] Trimming unneeded JDK files (jmods, src.zip, man, demo, legal)..."
JVM_DIR=/usr/lib/jvm/java-21-openjdk
rm -rf \
    "$JVM_DIR/jmods" \
    "$JVM_DIR/lib/src.zip" \
    "$JVM_DIR/man" \
    "$JVM_DIR/demo" \
    "$JVM_DIR/legal" \
    "$JVM_DIR/include" \
    /usr/share/doc \
    /usr/share/man
`;

const guestScript = `
set -eu
${installPart}

echo "[guest] Compiling TreeNode.java, ListNode.java, LcJavaDaemon.java into /opt/lc-debug/java..."
rm -rf /opt/lc-debug/java
mkdir -p /opt/lc-debug/java
javac -J-XX:TieredStopAtLevel=1 -J-XX:CICompilerCount=1 \
    -d /opt/lc-debug/java \
    /mnt/lc/java/TreeNode.java \
    /mnt/lc/java/ListNode.java \
    /mnt/lc/java/LcJavaDaemon.java
chmod 644 /opt/lc-debug/java/*.class

echo "[guest] Verifying java & javac..."
java -version 2>&1 | head -n 1
javac -version 2>&1
ls -lh /opt/lc-debug/java

echo "[guest] Packing / into /mnt/lc/assets/lang-java.tar..."
tar -cf /mnt/lc/assets/lang-java.tar \
    --exclude='proc/*' \
    --exclude='sys/*' \
    --exclude='dev/*' \
    --exclude='tmp/*' \
    --exclude='run/*' \
    --exclude='mnt/*' \
    --exclude='var/cache/apk/*' \
    -C / .
ls -lh /mnt/lc/assets/lang-java.tar
echo "[guest] TAR DONE"
`;

try {
	const res = await vm.exec("sh", ["-c", guestScript], { user: "root" });
	process.stdout.write(res.stdout);
	if (res.stderr) process.stderr.write(res.stderr);
	if (res.exitCode !== 0) {
		process.exit(res.exitCode);
	}
} finally {
	try { vm.kill(); } catch {}
}
process.exit(0);
EOF

echo "[make_java_erofs] Building $EROFS_OUT with mkfs.erofs..."
"$MKFS_EROFS" -L kwroot -zzstd,3 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_java_erofs] DONE: $EROFS_OUT"
