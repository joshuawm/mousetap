#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Build assets/lang-dart.erofs (Debian + aggressively trimmed Dart 3.14 JIT SDK + AOT-compiled dbg_daemon).
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
UNKERNEL_DIR="${UNKERNEL_DIR:-$(cd "$LC_DIR/.." && pwd)/unkernel}"
export UNKERNEL_DIR
MKFS_EROFS="$UNKERNEL_DIR/vendor/toolchain/erofs-utils/bin/mkfs.erofs"
TAR_OUT="$ASSETS_DIR/lang-dart.tar"
EROFS_OUT="$ASSETS_DIR/lang-dart.erofs"
BUILD_DATA="/tmp/lc-dart-build-data.img"

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT" "$EROFS_OUT" "$BUILD_DATA"

echo "[make_dart_erofs] Booting Debian in unkernel to install & trim Dart SDK..."

node --experimental-wasm-jspi - "$LC_DIR" "$BUILD_DATA" <<'EOF'
import { bundledBoot, createImageFromKwsparse, createKernel, directBackend, fetchDistro, nodeFs, openDisk } from "../../unkernel/js/node.ts";
import fs from "node:fs";

const lcDir = process.argv[2];
const buildData = process.argv[3];
const kernelPath = `${process.env.UNKERNEL_DIR}/vendor/build/bundle/unkernel.wasm`;
const mod = await WebAssembly.compile(fs.readFileSync(kernelPath));
const tpl = bundledBoot(mod).datadisk;
await createImageFromKwsparse(buildData, tpl);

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
apt-get install -y -qq --no-install-recommends unzip >/dev/null

echo "[guest] Downloading official Dart linux-arm64 SDK..."
mkdir -p /opt/dart /opt/lc-debug/dart /tmp/dartdl
curl -fsSL https://storage.googleapis.com/dart-archive/channels/stable/release/latest/sdk/dartsdk-linux-arm64-release.zip -o /tmp/dartdl/sdk.zip
# Exclude massive web/LSP/doc snapshots we never need (saves ~400 MB immediately!)
unzip -q /tmp/dartdl/sdk.zip -d /opt/dart \
    -x "dart-sdk/bin/snapshots/dartdevc*" \
       "dart-sdk/bin/snapshots/dart2js*" \
       "dart-sdk/bin/snapshots/dart2wasm*" \
       "dart-sdk/bin/snapshots/analysis_server*" \
       "dart-sdk/bin/snapshots/dds*" \
       "dart-sdk/bin/resources/*" \
       "dart-sdk/lib/_internal/js_*" \
       "dart-sdk/lib/_internal/wasm/*" \
       "dart-sdk/include/*"
rm -rf /tmp/dartdl
ln -sf /opt/dart/dart-sdk/bin/dart /usr/local/bin/dart

echo "[guest] Installing resident dartvm dbg_daemon.dart (no AOT binary needed)..."
cp /mnt/lc/dart/dbg_daemon.dart /opt/lc-debug/dart/dbg_daemon.dart
chmod 644 /opt/lc-debug/dart/dbg_daemon.dart

echo "[guest] Trimming AOT compiler tools, sanitizers (ASan/MSan/TSan), unused snapshots, and docs..."
rm -rf \
    /opt/dart/dart-sdk/bin/utils \
    /opt/dart/dart-sdk/bin/dartaotruntime* \
    /opt/dart/dart-sdk/bin/dartcliruntime* \
    /opt/dart/dart-sdk/bin/*.sym \
    /opt/dart/dart-sdk/bin/dart \
    /opt/dart/dart-sdk/bin/snapshots/dartdev_aot* \
    /opt/dart/dart-sdk/bin/snapshots/gen_kernel_aot* \
    /opt/dart/dart-sdk/bin/snapshots/frontend_server_aot* \
    /opt/dart/dart-sdk/bin/snapshots/dart2bytecode* \
    /opt/dart/dart-sdk/bin/snapshots/dart_runtime_service_vm_aot* \
    /opt/dart/dart-sdk/bin/snapshots/dart_tooling_daemon* \
    /opt/dart/dart-sdk/bin/snapshots/kernel_worker_aot* \
    /usr/share/doc \
    /usr/share/man \
    /usr/share/locale \
    /usr/share/perl* \
    /var/lib/apt/lists/* \
    /var/cache/apt/archives/* /var/cache/apt/*.bin

du -sh /opt/dart /opt/lc-debug/dart

echo "[guest] Packing / into /mnt/lc/assets/lang-dart.tar..."
tar -cf /mnt/lc/assets/lang-dart.tar \
    --exclude='proc/*' \
    --exclude='sys/*' \
    --exclude='dev/*' \
    --exclude='tmp/*' \
    --exclude='run/*' \
    --exclude='mnt/*' \
    --exclude='data/*' \
    -C / .
ls -lh /mnt/lc/assets/lang-dart.tar
`;

try {
	const res = await vm.exec("sh", ["-c", guestScript], { user: "root", timeout: 300000 });
	process.stdout.write(res.stdout);
	if (res.stderr) process.stderr.write(res.stderr);
	if (res.exitCode !== 0) process.exit(res.exitCode);
} finally {
	try { vm.stop({ reason: "done" }); } catch {}
}
process.exit(0);
EOF

rm -f "$BUILD_DATA"
echo "[make_dart_erofs] Building $EROFS_OUT with mkfs.erofs (-zzstd,9)..."
"$MKFS_EROFS" -L kwroot -zzstd,9 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_dart_erofs] DONE: $EROFS_OUT"
