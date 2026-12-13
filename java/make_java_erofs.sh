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
MKFS_EROFS="${MKFS_EROFS:-mkfs.erofs}"
TAR_OUT="$ASSETS_DIR/lang-java.tar"
EROFS_OUT="$ASSETS_DIR/lang-java.erofs"
if [ "${1:-}" = "--kotlin-base" ]; then
    EROFS_OUT="$ASSETS_DIR/kotlin-base.erofs"
fi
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
const { sdk, kernel } = await import(`${process.argv[2]}/scripts/sdk.mjs`);
const { createKernel, directBackend, fetchDistro, nodeFs } = sdk;

const lcDir = process.argv[2];
const erofsOut = process.argv[3];
const updateOnly = process.argv[4] === "1";

const distro = updateOnly ? erofsOut : process.env.ALPINE_EROFS || await fetchDistro("alpine");
const vm = await createKernel({
	kernel,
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
echo "[guest] Installing openjdk21-jdk + runtime deps..."
apk add --no-cache openjdk21-jdk zlib libstdc++ libgcc

echo "[guest] Building minimal jlink runtime (java.base, java.compiler, jdk.compiler, java.management)..."
JVM_DIR=/usr/lib/jvm/java-21-openjdk
rm -rf /opt/lc-debug/jre
"$JVM_DIR/bin/jlink" \
    -J-XX:TieredStopAtLevel=1 -J-XX:CICompilerCount=1 \
    --add-modules java.base,java.compiler,jdk.compiler,java.management${erofsOut.endsWith("kotlin-base.erofs") ? ",java.desktop,java.logging,java.naming,jdk.unsupported,jdk.zipfs" : ""} \
    --strip-java-debug-attributes \
    --no-header-files \
    --no-man-pages \
    --compress=zip-0 \
    --output /opt/lc-debug/jre

# Remove ct.sym (only for javac --release <older>) and unused tools/CDS archives
rm -f \
    /opt/lc-debug/jre/lib/ct.sym \
    /opt/lc-debug/jre/lib/server/classes*.jsa \
    /opt/lc-debug/jre/bin/keytool \
    /opt/lc-debug/jre/bin/serialver

echo "[guest] Purging full openjdk21-jdk and X11/ALSA/font deps..."
apk del --no-cache openjdk21-jdk
ln -sf /opt/lc-debug/jre/bin/java /usr/bin/java
ln -sf /opt/lc-debug/jre/bin/javac /usr/bin/javac

echo "[guest] Pruning apk, docs, and unused libs..."
rm -rf \
    /usr/share/doc \
    /usr/share/man \
    /usr/share/info \
    /usr/share/ca-certificates \
    /usr/share/apk \
    /etc/ssl \
    /etc/apk \
    /lib/apk \
    /sbin/apk \
    /usr/lib/libapk.so* \
    /usr/lib/libcrypto.so* \
    /usr/lib/libssl.so* \
    /usr/lib/libbrotli*.so*
`;

const guestScript = `
set -eu
${installPart}

echo "[guest] Compiling TreeNode.java, ListNode.java, Pair.java, LcJavaDaemon.java into /opt/lc-debug/java..."
rm -rf /opt/lc-debug/java
mkdir -p /opt/lc-debug/java
javac -J-XX:TieredStopAtLevel=1 -J-XX:CICompilerCount=1 \
    -d /opt/lc-debug/java \
    /mnt/lc/java/TreeNode.java \
    /mnt/lc/java/ListNode.java \
    /mnt/lc/java/Pair.java \
    /mnt/lc/java/LcJavaDaemon.java
find /opt/lc-debug/java -name '*.class' -exec chmod 644 {} +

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
	await vm.stop();
}
process.exit(0);
EOF

echo "[make_java_erofs] Building $EROFS_OUT with mkfs.erofs (-zzstd,19 -C65536)..."
"$MKFS_EROFS" -L kwroot -zzstd,19 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_java_erofs] DONE: $EROFS_OUT"
