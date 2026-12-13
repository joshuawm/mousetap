#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Build assets/lang-ruby.erofs (Alpine + trimmed ruby 3.4 + dbg_daemon.rb).
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
UNKERNEL_DIR="${UNKERNEL_DIR:-$(cd "$LC_DIR/.." && pwd)/unkernel}"
export UNKERNEL_DIR
MKFS_EROFS="$UNKERNEL_DIR/vendor/toolchain/erofs-utils/bin/mkfs.erofs"
TAR_OUT="$ASSETS_DIR/lang-ruby.tar"
EROFS_OUT="$ASSETS_DIR/lang-ruby.erofs"

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT" "$EROFS_OUT"

echo "[make_ruby_erofs] Booting Alpine in unkernel to install & trim Ruby..."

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
apk add --no-cache ruby >/dev/null

echo "[guest] Trimming unused Ruby stdlib, gems, ri, docs..."
rm -rf \
    /usr/lib/ruby/gems \
    /usr/lib/ruby/3.4.0/rdoc* \
    /usr/lib/ruby/3.4.0/irb* \
    /usr/lib/ruby/3.4.0/reline* \
    /usr/lib/ruby/3.4.0/bundler* \
    /usr/lib/ruby/3.4.0/rubygems* \
    /usr/lib/ruby/3.4.0/net \
    /usr/lib/ruby/3.4.0/open-uri.rb \
    /usr/lib/ruby/3.4.0/openssl* \
    /usr/lib/ruby/3.4.0/fiddle* \
    /usr/lib/ruby/3.4.0/drb* \
    /usr/lib/ruby/3.4.0/did_you_mean* \
    /usr/lib/ruby/3.4.0/prism* \
    /usr/lib/ruby/3.4.0/syntax_suggest* \
    /usr/lib/ruby/3.4.0/aarch64-linux-musl/enc/trans \
    /usr/share/ri \
    /usr/share/doc \
    /usr/share/man

mkdir -p /opt/lc-debug/ruby
cp /mnt/lc/ruby/dbg_daemon.rb /opt/lc-debug/ruby/dbg_daemon.rb
cp /mnt/lc/ruby/algorithms.rb /opt/lc-debug/ruby/algorithms.rb
chmod 755 /opt/lc-debug/ruby/dbg_daemon.rb
chmod 644 /opt/lc-debug/ruby/algorithms.rb

echo "[guest] Smoke-testing Ruby TracePoint daemon (with --disable-gems)..."
printf '{"cmd":"start","metaData":{"name":"twoSum","params":[{"name":"nums","type":"integer[]"},{"name":"target","type":"integer"}],"return":{"type":"integer[]"}},"code":"def two_sum(nums, target)\\n  map = {}\\n  nums.each_with_index do |n, i|\\n    diff = target - n\\n    return [map[diff], i] if map.key?(diff)\\n    map[n] = i\\n  end\\n  []\\nend\\n","testCase":"[2,7,11,15]\\n9","breakpoints":[4]}\\n{"cmd":"eval","expr":"diff"}\\n{"cmd":"stepOver"}\\n{"cmd":"continue"}\\n{"cmd":"quit"}\\n' | \
    ruby --disable-gems /opt/lc-debug/ruby/dbg_daemon.rb

du -sh /usr/lib/ruby /opt/lc-debug/ruby

tar -cf /mnt/lc/assets/lang-ruby.tar \
    --exclude='proc/*' \
    --exclude='sys/*' \
    --exclude='dev/*' \
    --exclude='tmp/*' \
    --exclude='run/*' \
    --exclude='mnt/*' \
    --exclude='var/cache/apk/*' \
    -C / .
ls -lh /mnt/lc/assets/lang-ruby.tar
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

echo "[make_ruby_erofs] Building $EROFS_OUT with mkfs.erofs (-zzstd,9)..."
"$MKFS_EROFS" -L kwroot -zzstd,9 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_ruby_erofs] DONE: $EROFS_OUT"
