#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Build assets/lang-csharp.erofs (Alpine + trimmed CoreCLR + Roslyn + LcCSharpDaemon).
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
UNKERNEL_DIR="${UNKERNEL_DIR:-$(cd "$LC_DIR/.." && pwd)/unkernel}"
export UNKERNEL_DIR
MKFS_EROFS="$UNKERNEL_DIR/vendor/toolchain/erofs-utils/bin/mkfs.erofs"
TAR_OUT="$ASSETS_DIR/lang-csharp.tar"
EROFS_OUT="$ASSETS_DIR/lang-csharp.erofs"
BUILD_DATA="${BUILD_DATA:-/tmp/lc-csharp-build-data.img}"

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT" "$EROFS_OUT" "$BUILD_DATA"

echo "[make_csharp_erofs] Booting Alpine in unkernel to build LcCSharpDaemon and trim .NET 10..."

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
	distro: await fetchDistro("alpine"),
	disks: [await openDisk(buildData)],
	memoryMiB: 1536,
	cpus: 2,
	net: directBackend(),
	mounts: {
		"/mnt/lc": { fs: nodeFs(lcDir), readOnly: false },
	},
});

const guestScript = `
set -eu
if ! grep -q '^[^#].*community' /etc/apk/repositories; then
    MAIN_URL=$(grep '^[^#].*/main' /etc/apk/repositories | head -n 1)
    echo "$MAIN_URL" | sed 's|/main$|/community|' >> /etc/apk/repositories
fi

echo "[guest] Installing dotnet10-sdk..."
apk add --no-cache dotnet10-sdk >/dev/null

ROSLYN_DIR=$(echo /usr/lib/dotnet/sdk/*/Roslyn/bincore)
echo "[guest] Roslyn dir: $ROSLYN_DIR"

echo "[guest] Building LcCSharpDaemon..."
rm -rf /tmp/csbuild /opt/lc-debug/csharp
mkdir -p /tmp/csbuild /opt/lc-debug/csharp
cp /mnt/lc/csharp/LcCSharpDaemon.csproj /mnt/lc/csharp/LcCSharpDaemon.cs /tmp/csbuild/
cd /tmp/csbuild
DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_TieredPGO=0 \
    dotnet build -m:1 --disable-build-servers -c Release -p:ROSLYN_DIR="$ROSLYN_DIR" -o /opt/lc-debug/csharp
rm -rf /tmp/csbuild /root/.nuget /root/.local/share/NuGet /root/.dotnet

echo "[guest] Trimming .NET SDK, packs, templates, ASP.NET, ICU, docs..."
rm -rf \
    /usr/lib/dotnet/sdk \
    /usr/lib/dotnet/packs \
    /usr/lib/dotnet/templates \
    /usr/lib/dotnet/sdk-manifests \
    /usr/lib/dotnet/shared/Microsoft.AspNetCore.App \
    /usr/share/icu \
    /usr/share/doc \
    /usr/share/man

# Trim unused heavy BCL DLLs (keep System.Collections.Immutable, System.Reflection.Metadata, System.Text.Json, etc. for Roslyn + LeetCode)
RT_DIR=$(echo /usr/lib/dotnet/shared/Microsoft.NETCore.App/*)
for pat in \
    "System.Net.*" "System.Xml*" "System.Data*" "System.Web*" \
    "System.Drawing*" "System.Transactions*" \
    "System.Formats.*" "System.IO.Pipes*" "System.IO.MemoryMappedFiles*" \
    "System.IO.IsolatedStorage*" \
    "System.ComponentModel.Annotations*" "System.ComponentModel.DataAnnotations*" \
    "System.Runtime.Serialization*" "System.Reflection.DispatchProxy*" \
    "System.Private.Xml*" "System.Private.DataContractSerialization*"; do
    rm -f "$RT_DIR"/$pat 2>/dev/null || true
done

echo "[guest] Smoke-testing trimmed daemon..."
printf '{"cmd":"start","metaData":{"name":"twoSum","params":[{"name":"nums","type":"integer[]"},{"name":"target","type":"integer"}],"return":{"type":"integer[]"}},"code":"public class Solution {\\n  public int[] TwoSum(int[] nums, int target) {\\n    var map = new Dictionary<int, int>();\\n    for (int i = 0; i < nums.Length; i++) {\\n      int diff = target - nums[i];\\n      if (map.ContainsKey(diff)) return new int[] { map[diff], i };\\n      map[nums[i]] = i;\\n    }\\n    return new int[0];\\n  }\\n}\\n","testCase":"[2,7,11,15]\\n9","breakpoints":[5]}\\n{"cmd":"continue"}\\n{"cmd":"quit"}\\n' | \
    DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 DOTNET_NOLOGO=1 dotnet /opt/lc-debug/csharp/LcCSharpDaemon.dll

echo "[guest] Disk usage of /usr/lib/dotnet and /opt/lc-debug/csharp:"
du -sh /usr/lib/dotnet /opt/lc-debug/csharp

echo "[guest] Packing / into /mnt/lc/assets/lang-csharp.tar..."
tar -cf /mnt/lc/assets/lang-csharp.tar \
    --exclude='proc/*' \
    --exclude='sys/*' \
    --exclude='dev/*' \
    --exclude='tmp/*' \
    --exclude='run/*' \
    --exclude='mnt/*' \
    --exclude='data/*' \
    --exclude='var/cache/apk/*' \
    -C / .
ls -lh /mnt/lc/assets/lang-csharp.tar
echo "[guest] TAR DONE"
`;

try {
	const res = await vm.exec("sh", ["-c", guestScript], { user: "root", timeout: 420000 });
	process.stdout.write(res.stdout);
	if (res.stderr) process.stderr.write(res.stderr);
	if (res.exitCode !== 0) process.exit(res.exitCode);
} finally {
	try { vm.stop({ reason: "done" }); } catch {}
}
process.exit(0);
EOF

rm -f "$BUILD_DATA"
echo "[make_csharp_erofs] Building $EROFS_OUT with mkfs.erofs (-zzstd,9)..."
"$MKFS_EROFS" -L kwroot -zzstd,9 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_csharp_erofs] DONE: $EROFS_OUT"
