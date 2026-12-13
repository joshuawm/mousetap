#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Build assets/lang-php.erofs (Alpine + php85 + dbg_daemon.php).
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
UNKERNEL_DIR="${UNKERNEL_DIR:-$(cd "$LC_DIR/.." && pwd)/unkernel}"
export UNKERNEL_DIR
MKFS_EROFS="$UNKERNEL_DIR/vendor/toolchain/erofs-utils/bin/mkfs.erofs"
TAR_OUT="$ASSETS_DIR/lang-php.tar"
EROFS_OUT="$ASSETS_DIR/lang-php.erofs"

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT" "$EROFS_OUT"

echo "[make_php_erofs] Booting Alpine in unkernel to install php85..."

node --experimental-wasm-jspi - "$LC_DIR" <<'EOF'
import { createKernel, directBackend, fetchDistro, nodeFs } from "../../unkernel/js/node.ts";

const lcDir = process.argv[2];
const vm = await createKernel({
	distro: await fetchDistro("alpine"),
	memoryMiB: 512,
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
apk add --no-cache php85 php85-tokenizer >/dev/null
rm -rf /usr/share/doc /usr/share/man

mkdir -p /opt/lc-debug/php
cp /mnt/lc/php/dbg_daemon.php /opt/lc-debug/php/dbg_daemon.php
chmod 755 /opt/lc-debug/php/dbg_daemon.php

echo "[guest] Smoke-testing PHP 8.5 daemon..."
printf '{"cmd":"start","metaData":{"name":"twoSum","params":[{"name":"nums","type":"integer[]"},{"name":"target","type":"integer"}],"return":{"type":"integer[]"}},"code":"class Solution {\\n  function twoSum($nums, $target) {\\n    $map = [];\\n    for ($i = 0; $i < count($nums); $i++) {\\n      $diff = $target - $nums[$i];\\n      if (isset($map[$diff])) { return [$map[$diff], $i]; }\\n      $map[$nums[$i]] = $i;\\n    }\\n    return [];\\n  }\\n}\\n","testCase":"[2,7,11,15]\\n9","breakpoints":[5]}\\n{"cmd":"eval","expr":"$diff"}\\n{"cmd":"stepOver"}\\n{"cmd":"continue"}\\n{"cmd":"quit"}\\n' | \
    php /opt/lc-debug/php/dbg_daemon.php

tar -cf /mnt/lc/assets/lang-php.tar \
    --exclude='proc/*' \
    --exclude='sys/*' \
    --exclude='dev/*' \
    --exclude='tmp/*' \
    --exclude='run/*' \
    --exclude='mnt/*' \
    --exclude='var/cache/apk/*' \
    -C / .
ls -lh /mnt/lc/assets/lang-php.tar
`;

try {
	const res = await vm.exec("sh", ["-c", guestScript], { user: "root", timeout: 120000 });
	process.stdout.write(res.stdout);
	if (res.stderr) process.stderr.write(res.stderr);
	if (res.exitCode !== 0) process.exit(res.exitCode);
} finally {
	try { vm.stop({ reason: "done" }); } catch {}
}
process.exit(0);
EOF

echo "[make_php_erofs] Building $EROFS_OUT with mkfs.erofs (-zzstd,9)..."
"$MKFS_EROFS" -L kwroot -zzstd,9 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_php_erofs] DONE: $EROFS_OUT"
