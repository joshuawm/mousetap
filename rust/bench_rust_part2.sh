#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Copyright (C) 2026 Mousetap contributors
set -u

now_ms() {
    awk '{printf "%.0f\n", $1 * 1000}' /proc/uptime
}

echo "=== RUST BENCHMARK PART 2 ==="
if ! command -v rustc >/dev/null 2>&1; then
    echo "rustc not found (disk not flushed on timeout), reinstalling..."
    sudo apk add --no-cache rust rust-gdb gdb lld gcc musl-dev 2>&1 | tail -n 10
else
    echo "rustc already installed! Adding rust-gdb..."
    sudo apk add --no-cache rust-gdb 2>&1 | tail -n 5
fi

echo "--- Detailed disk breakdown ---"
for pkg in rust rust-gdb gdb lld22 lld22-libs llvm22-libs gcc musl-dev libgcc libgcc-static scudo-malloc; do
    apk info -s "$pkg" 2>/dev/null || true
done

echo "--- Top files in rust package ---"
apk info -L rust 2>/dev/null | sed 's|^|/|' | xargs -r du -k 2>/dev/null | sort -rn | head -n 30

echo "--- rust-gdb files ---"
apk info -L rust-gdb 2>/dev/null || true
find /usr/lib/rustlib/etc /usr/share -name '*rust*' 2>/dev/null || true

mkdir -p /tmp/rustbench
cp /work/twosum.rs /tmp/rustbench/twosum.rs
cd /tmp/rustbench

run_compile() {
    LABEL="$1"
    OUT="$2"
    shift 2
    rm -f "$OUT"
    T0=$(now_ms)
    rustc "$@" /tmp/rustbench/twosum.rs -o "$OUT" 2>&1
    RC=$?
    T1=$(now_ms)
    SZ=$(ls -lh "$OUT" 2>/dev/null | awk '{print $5}')
    echo "BENCH | $LABEL | rc=$RC | $((T1 - T0)) ms | bin=${SZ:-none}"
}

echo "--- Compile vs Link & Debuginfo breakdown ---"
# Emit obj only (no link)
run_compile "emit_obj_only_g_O0" /tmp/rustbench/b_obj.o -g -C opt-level=0 --emit=obj
# debuginfo=0 (no debuginfo at all, to see debuginfo overhead)
run_compile "dbg0_O0_lld" /tmp/rustbench/b_dbg0 -C debuginfo=0 -C opt-level=0 -C link-arg=-fuse-ld=lld
# debuginfo=2 + lld (for gdb test)
run_compile "dbg2_O0_lld" /tmp/rustbench/b_dbg2 -g -C opt-level=0 -C link-arg=-fuse-ld=lld
# Incremental cold + warm 1-line edit
rm -rf /tmp/rustinc
run_compile "incr_cold_dbg2_lld" /tmp/rustbench/b_inc1 -g -C opt-level=0 -C link-arg=-fuse-ld=lld -C incremental=/tmp/rustinc
sed -i 's/let target = 9;/let target = 13;/' /tmp/rustbench/twosum.rs
run_compile "incr_warm_1line_dbg2_lld" /tmp/rustbench/b_inc2 -g -C opt-level=0 -C link-arg=-fuse-ld=lld -C incremental=/tmp/rustinc
cp /work/twosum.rs /tmp/rustbench/twosum.rs

echo "--- Run binary ---"
T0=$(now_ms)
/tmp/rustbench/b_dbg2
T1=$(now_ms)
echo "Run binary time: $((T1 - T0)) ms"

echo "--- GDB -i=mi test (plain gdb) ---"
cat << 'EOF' > /tmp/rustbench/mi_cmds.txt
-file-exec-and-symbols /tmp/rustbench/b_dbg2
-break-insert twosum.rs:32
-break-insert twosum.rs:45
-exec-run
-stack-list-locals --simple-values
-data-evaluate-expression nums
-data-evaluate-expression target
-data-evaluate-expression map
-exec-next
-exec-next
-exec-next
-exec-next
-exec-next
-stack-list-locals --simple-values
-data-evaluate-expression map
-exec-continue
-stack-list-locals --simple-values
-data-evaluate-expression root
-data-evaluate-expression node
-data-evaluate-expression n
-data-evaluate-expression n.val
-exec-continue
-gdb-exit
EOF

T0=$(now_ms)
gdb -q -i=mi < /tmp/rustbench/mi_cmds.txt 2>&1
RC_GDB=$?
T1=$(now_ms)
echo "Plain GDB MI exit=$RC_GDB time: $((T1 - T0)) ms"

echo "--- GDB -i=mi test (with rust-gdb pretty printers) ---"
if [ -d /usr/lib/rustlib/etc ]; then
    T0=$(now_ms)
    gdb -q -i=mi \
        -d /usr/lib/rustlib/etc \
        -iex "add-auto-load-safe-path /usr/lib/rustlib/etc" \
        -ex "python import sys; sys.path.insert(0, '/usr/lib/rustlib/etc'); import gdb_load_rust_pretty_printers" \
        < /tmp/rustbench/mi_cmds.txt 2>&1
    RC_RGDB=$?
    T1=$(now_ms)
    echo "Rust-GDB MI exit=$RC_RGDB time: $((T1 - T0)) ms"
else
    echo "No /usr/lib/rustlib/etc found"
fi

echo "=== RUST BENCHMARK PART 2 DONE ==="
