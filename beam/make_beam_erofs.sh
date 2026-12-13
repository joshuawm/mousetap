#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Build assets/lang-beam.erofs (Alpine + trimmed Erlang/OTP + Elixir + daemons).
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ASSETS_DIR="$LC_DIR/assets"
UNKERNEL_DIR="${UNKERNEL_DIR:-$(cd "$LC_DIR/.." && pwd)/unkernel}"
export UNKERNEL_DIR
MKFS_EROFS="$UNKERNEL_DIR/vendor/toolchain/erofs-utils/bin/mkfs.erofs"
TAR_OUT="$ASSETS_DIR/lang-beam.tar"
EROFS_OUT="$ASSETS_DIR/lang-beam.erofs"

mkdir -p "$ASSETS_DIR"
rm -f "$TAR_OUT" "$EROFS_OUT"

echo "[make_beam_erofs] Booting Alpine in unkernel to install & trim Erlang + Elixir..."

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
apk add --no-cache erlang elixir >/dev/null

echo "[guest] Trimming unused OTP / Elixir apps, src, and docs..."
for d in \
    /usr/lib/erlang/lib/wx-* \
    /usr/lib/erlang/lib/observer-* \
    /usr/lib/erlang/lib/megaco-* \
    /usr/lib/erlang/lib/diameter-* \
    /usr/lib/erlang/lib/snmp-* \
    /usr/lib/erlang/lib/ssh-* \
    /usr/lib/erlang/lib/eldap-* \
    /usr/lib/erlang/lib/ftp-* \
    /usr/lib/erlang/lib/tftp-* \
    /usr/lib/erlang/lib/odbc-* \
    /usr/lib/erlang/lib/xmerl-* \
    /usr/lib/erlang/lib/edoc-* \
    /usr/lib/erlang/lib/eunit-* \
    /usr/lib/erlang/lib/common_test-* \
    /usr/lib/erlang/lib/dialyzer-* \
    /usr/lib/erlang/lib/reltool-* \
    /usr/lib/erlang/lib/et-* \
    /usr/lib/erlang/lib/mnesia-* \
    /usr/lib/erlang/lib/inets-* \
    /usr/lib/erlang/lib/debugger-* \
    /usr/lib/erlang/lib/jinterface-* \
    /usr/lib/erlang/lib/erl_interface-* \
    /usr/lib/erlang/lib/public_key-* \
    /usr/lib/erlang/lib/ssl-* \
    /usr/lib/erlang/lib/runtime_tools-* \
    /usr/lib/erlang/lib/syntax_tools-* \
    /usr/lib/erlang/lib/tools-* \
    /usr/lib/erlang/lib/parsetools-* \
    /usr/lib/erlang/lib/os_mon-* \
    /usr/lib/erlang/lib/snmp-* \
    /usr/lib/erlang/lib/asn1-* \
    /usr/lib/erlang/lib/crypto-* \
    /usr/lib/erlang/man \
    /usr/lib/erlang/misc \
    /usr/lib/elixir/lib/mix \
    /usr/lib/elixir/lib/ex_unit \
    /usr/lib/elixir/lib/iex \
    /usr/lib/elixir/lib/eex \
    /usr/lib/elixir/lib/logger \
    /usr/share/doc \
    /usr/share/man
do
    rm -rf "$d"
done
# Strip Erlang app src/ and doc/ subdirectories while keeping ebin/ and include/
find /usr/lib/erlang/lib -maxdepth 2 -type d \\( -name doc -o -name examples -o -name src -o -name priv \\) -exec rm -rf {} + 2>/dev/null || true

mkdir -p /opt/lc-debug/erlang /opt/lc-debug/elixir
erlc -o /opt/lc-debug/erlang /mnt/lc/erlang/lc_dbg_daemon.erl
cp /mnt/lc/elixir/dbg_daemon.exs /opt/lc-debug/elixir/dbg_daemon.exs
chmod 755 /opt/lc-debug/elixir/dbg_daemon.exs

echo "[guest] Smoke-testing Erlang daemon..."
erl -noshell -pa /opt/lc-debug/erlang -s lc_dbg_daemon main <<'ERLEOF'
{"cmd":"start","metaData":{"name":"twoSum","params":[{"name":"nums","type":"integer[]"},{"name":"target","type":"integer"}],"return":{"type":"integer[]"}},"code":"-spec two_sum(Nums :: [integer()], Target :: integer()) -> [integer()].\\ntwo_sum(Nums, Target) ->\\n    two_sum(Nums, Target, 0, #{}).\\n\\ntwo_sum([N | Rest], Target, Idx, Map) ->\\n    Diff = Target - N,\\n    case maps:find(Diff, Map) of\\n        {ok, J} -> [J, Idx];\\n        error -> two_sum(Rest, Target, Idx + 1, Map#{N => Idx})\\n    end.\\n","testCase":"[2,7,11,15]\\n9","breakpoints":[6]}
{"cmd":"eval","expr":"Diff"}
{"cmd":"stepOver"}
{"cmd":"continue"}
{"cmd":"quit"}
ERLEOF

echo "[guest] Smoke-testing Elixir daemon..."
elixir /opt/lc-debug/elixir/dbg_daemon.exs <<'EXSEOF'
{"cmd":"start","metaData":{"name":"twoSum","params":[{"name":"nums","type":"integer[]"},{"name":"target","type":"integer"}],"return":{"type":"integer[]"}},"code":"defmodule Solution do\\n  def two_sum(nums, target) do\\n    nums\\n    |> Enum.with_index()\\n    |> Enum.reduce_while(%{}, fn {n, i}, acc ->\\n      diff = target - n\\n      case Map.get(acc, diff) do\\n        nil -> {:cont, Map.put(acc, n, i)}\\n        j -> {:halt, [j, i]}\\n      end\\n    end)\\n  end\\nend\\n","testCase":"[2,7,11,15]\\n9","breakpoints":[6]}
{"cmd":"eval","expr":"diff"}
{"cmd":"stepOver"}
{"cmd":"continue"}
{"cmd":"quit"}
EXSEOF

du -sh /usr/lib/erlang /usr/lib/elixir /opt/lc-debug

tar -cf /mnt/lc/assets/lang-beam.tar \
    --exclude='proc/*' \
    --exclude='sys/*' \
    --exclude='dev/*' \
    --exclude='tmp/*' \
    --exclude='run/*' \
    --exclude='mnt/*' \
    --exclude='var/cache/apk/*' \
    -C / .
ls -lh /mnt/lc/assets/lang-beam.tar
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

echo "[make_beam_erofs] Building $EROFS_OUT with mkfs.erofs (-zzstd,9)..."
"$MKFS_EROFS" -L kwroot -zzstd,9 -C65536 --tar=f "$EROFS_OUT.tmp" "$TAR_OUT"
mv -f "$EROFS_OUT.tmp" "$EROFS_OUT"
rm -f "$TAR_OUT"
ls -lh "$EROFS_OUT"
echo "[make_beam_erofs] DONE: $EROFS_OUT"
