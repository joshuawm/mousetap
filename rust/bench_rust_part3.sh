#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Copyright (C) 2026 Mousetap contributors
set -u

now_ms() {
    awk '{printf "%.0f\n", $1 * 1000}' /proc/uptime
}

echo "=== RUST BENCHMARK PART 3: PRETTY PRINTERS & EXACT FILE SIZES ==="
echo "--- Top regular files in rust package (KiB) ---"
apk info -L rust 2>/dev/null | sed 's|^|/|' | while read -r f; do
    [ -f "$f" ] && [ ! -L "$f" ] && du -k "$f"
done | sort -rn | head -n 25

echo "--- Total regular files in rustlib/lib vs bin ---"
du -sh /usr/lib/rustlib/aarch64-alpine-linux-musl/lib /usr/bin/cargo /usr/bin/rustc /usr/bin/rustdoc /usr/lib/librustc_driver*.so /usr/lib/libLLVM.so* 2>/dev/null || true

echo "--- Recompile once for gdb test ---"
mkdir -p /tmp/rustbench
cp /work/twosum.rs /tmp/rustbench/twosum.rs
rustc -g -C opt-level=0 -C link-arg=-fuse-ld=lld /tmp/rustbench/twosum.rs -o /tmp/rustbench/b_dbg2

cat << 'EOF' > /tmp/rustbench/mi_cmds.txt
-enable-pretty-printing
-file-exec-and-symbols /tmp/rustbench/b_dbg2
-break-insert twosum.rs:32
-break-insert twosum.rs:46
-exec-run
-data-evaluate-expression nums
-data-evaluate-expression map
-exec-next
-exec-next
-exec-next
-exec-next
-exec-next
-data-evaluate-expression map
-exec-continue
-data-evaluate-expression root
-data-evaluate-expression node
-data-evaluate-expression n
-data-evaluate-expression n.val
-exec-continue
-gdb-exit
EOF

echo "--- GDB -i=mi WITH /usr/share/rust/etc pretty-printers ---"
T0=$(now_ms)
gdb -q -i=mi \
    -d /usr/share/rust/etc \
    -iex "add-auto-load-safe-path /usr/share/rust/etc" \
    -ex "python import sys; sys.path.insert(0, '/usr/share/rust/etc'); import gdb_load_rust_pretty_printers" \
    < /tmp/rustbench/mi_cmds.txt 2>&1
RC=$?
T1=$(now_ms)
echo "Rust-GDB MI exit=$RC time: $((T1 - T0)) ms"
echo "=== PART 3 DONE ==="
