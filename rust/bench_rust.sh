#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Copyright (C) 2026 Mousetap contributors
set -u

now_ms() {
    awk '{printf "%.0f\n", $1 * 1000}' /proc/uptime
}

echo "=== RUST BENCHMARK IN UNKERNEL ==="
uname -a
cat /etc/alpine-release
free -m

echo "--- Enabling community repo ---"
if ! grep -q '^[^#].*community' /etc/apk/repositories; then
    MAIN_URL=$(grep '^[^#].*/main' /etc/apk/repositories | head -n 1)
    COMM_URL=$(echo "$MAIN_URL" | sed 's|/main$|/community|')
    echo "$COMM_URL" | sudo tee -a /etc/apk/repositories >/dev/null
fi
cat /etc/apk/repositories

echo "--- Updating apk & checking rust packages ---"
sudo apk update 2>&1 | tail -n 5
apk search -x rust rust-stdlib rust-gdb gdb lld gcc musl-dev 2>&1 || true

echo "--- Installing rust + gdb + lld + gcc + musl-dev ---"
T0=$(now_ms)
sudo apk add --no-cache rust gdb lld gcc musl-dev 2>&1 | tail -n 25
T1=$(now_ms)
echo "apk add rust+gdb+lld+gcc+musl-dev time: $((T1 - T0)) ms"

echo "--- Versions ---"
rustc --version
rustc --print sysroot
gdb --version | head -n 2
ld.lld --version 2>&1 | head -n 1

echo "--- Disk usage breakdown ---"
for pkg in rust rust-stdlib rust-gdb gdb lld gcc musl-dev llvm21-libs llvm20-libs llvm19-libs; do
    apk info -s "$pkg" 2>/dev/null || true
done
echo "Installed LLVM/Rust packages:"
apk info | grep -E 'rust|llvm|clang|lld|gdb|gcc|musl' || true
echo "Sizes of key binaries/dirs:"
SYSROOT=$(rustc --print sysroot)
ls -lh "$(which rustc)" 2>/dev/null || true
du -sh "$SYSROOT/lib/rustlib" 2>/dev/null || true
du -sh "$SYSROOT/lib/libstd"* "$SYSROOT/lib/librustc_driver"* 2>/dev/null || true
ls -lh "$SYSROOT/lib/libstd"* "$SYSROOT/lib/librustc_driver"* 2>/dev/null || true
ls -lh /usr/lib/libLLVM* 2>/dev/null || true
ls -lh "$SYSROOT/lib/rustlib/"*"/lib/libstd"* 2>/dev/null || true
echo "Total rustlib target lib:"
du -sh "$SYSROOT/lib/rustlib/"*"/lib" 2>/dev/null || true
echo "Check for rust-gdb pretty printers:"
find /usr -name '*rust*gdb*' -o -name 'gdb_load_rust_pretty_printers*' 2>/dev/null || true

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

echo "--- Compile benchmarks (COLD -> WARM) ---"
# 1. Cold default debug (-g -C opt-level=0)
run_compile "cold_default_g_O0" /tmp/rustbench/b_cold -g -C opt-level=0

# 2. Warm default debug (-g -C opt-level=0)
run_compile "warm_default_g_O0" /tmp/rustbench/b_warm -g -C opt-level=0

# 3. With lld (-g -C opt-level=0 -C link-arg=-fuse-ld=lld)
run_compile "warm_g_O0_lld" /tmp/rustbench/b_lld -g -C opt-level=0 -C link-arg=-fuse-ld=lld

# 4. debuginfo=1 + lld
run_compile "warm_dbg1_O0_lld" /tmp/rustbench/b_dbg1 -C debuginfo=1 -C opt-level=0 -C link-arg=-fuse-ld=lld

# 5. prefer-dynamic (-g -C opt-level=0 -C prefer-dynamic)
run_compile "warm_g_O0_prefdyn" /tmp/rustbench/b_dyn -g -C opt-level=0 -C prefer-dynamic

# 6. prefer-dynamic + lld
run_compile "warm_g_O0_prefdyn_lld" /tmp/rustbench/b_dyn_lld -g -C opt-level=0 -C prefer-dynamic -C link-arg=-fuse-ld=lld

# 7. debuginfo=1 + prefer-dynamic + lld
run_compile "warm_dbg1_O0_prefdyn_lld" /tmp/rustbench/b_dbg1_dyn_lld -C debuginfo=1 -C opt-level=0 -C prefer-dynamic -C link-arg=-fuse-ld=lld

# 8. debuginfo=2 + prefer-dynamic + lld + codegen-units=1
run_compile "warm_g_O0_prefdyn_lld_cgu1" /tmp/rustbench/b_cgu1 -g -C opt-level=0 -C prefer-dynamic -C link-arg=-fuse-ld=lld -C codegen-units=1

# 9. Incremental compile (cold incr, then 1-line edit warm incr)
rm -rf /tmp/rustinc
run_compile "incr_cold_g_prefdyn_lld" /tmp/rustbench/b_inc1 -g -C opt-level=0 -C prefer-dynamic -C link-arg=-fuse-ld=lld -C incremental=/tmp/rustinc
sed -i 's/let target = 9;/let target = 13;/' /tmp/rustbench/twosum.rs
run_compile "incr_warm_1line_g_prefdyn_lld" /tmp/rustbench/b_inc2 -g -C opt-level=0 -C prefer-dynamic -C link-arg=-fuse-ld=lld -C incremental=/tmp/rustinc
cp /work/twosum.rs /tmp/rustbench/twosum.rs

# 10. Verify dynamic binary runs (check LD_LIBRARY_PATH / rpath)
echo "--- Running compiled binaries ---"
T0=$(now_ms)
/tmp/rustbench/b_warm
T1=$(now_ms)
echo "Run static binary: $((T1 - T0)) ms"

RUSTLIB_DIR=$(echo "$SYSROOT/lib/rustlib/"*"/lib")
T0=$(now_ms)
LD_LIBRARY_PATH="$RUSTLIB_DIR:$SYSROOT/lib" /tmp/rustbench/b_dyn_lld
RC_DYN=$?
T1=$(now_ms)
echo "Run prefer-dynamic binary (rc=$RC_DYN): $((T1 - T0)) ms"
ldd /tmp/rustbench/b_dyn_lld 2>&1 || true

# 11. Test gdb -i=mi on b_dyn_lld (or b_warm if dyn failed)
TEST_BIN="/tmp/rustbench/b_warm"
if [ "$RC_DYN" -eq 0 ] && [ -x /tmp/rustbench/b_dyn_lld ]; then
    TEST_BIN="/tmp/rustbench/b_dyn_lld"
fi

echo "--- Testing GDB -i=mi on $TEST_BIN ---"
cat << 'EOF' > /tmp/rustbench/mi_cmds.txt
-file-exec-and-symbols /tmp/rustbench/b_warm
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
-data-evaluate-expression map
-exec-continue
-stack-list-locals --simple-values
-data-evaluate-expression root
-data-evaluate-expression node
-data-evaluate-expression n
-exec-continue
-gdb-exit
EOF

T0=$(now_ms)
gdb -q -i=mi < /tmp/rustbench/mi_cmds.txt 2>&1
RC_GDB=$?
T1=$(now_ms)
echo "GDB MI exit=$RC_GDB time: $((T1 - T0)) ms"

echo "=== RUST BENCHMARK DONE ==="
