#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Research benchmark: rustc timing breakdown in unkernel guest (CORRECTED exit-status capture).
# Correction vs the run recorded in bench_research_run1.log: rc() must not pipe rustc
# through tail (that masked rustc's exit status with tail's rc=0, mislabeling failed
# invocations — e.g. -Z threads on stable — as successful 450–510 ms rows).
set -u
now_ms() { awk '{printf "%.0f\n", $1 * 1000}' /proc/uptime; }

echo "=== RUST RESEARCH BENCH (exit-status-corrected) ==="
if ! command -v rustc >/dev/null 2>&1; then
    echo "installing..."
    grep -q '^[^#].*community' /etc/apk/repositories || { MAIN_URL=$(grep '^[^#].*/main' /etc/apk/repositories | head -n 1); echo "$MAIN_URL" | sed 's|/main$|/community|' | sudo tee -a /etc/apk/repositories >/dev/null; }
    sudo apk update >/dev/null 2>&1
    T0=$(now_ms)
    sudo apk add --no-cache rust gdb lld musl-dev rust-gdb >/dev/null 2>&1
    T1=$(now_ms)
    echo "apk install: $((T1 - T0)) ms"
fi
rustc --version

mkdir -p /tmp/rb
cp /work/twosum.rs /tmp/rb/twosum.rs
cd /tmp/rb

rc() {
    LABEL="$1"; shift
    rm -f /tmp/rb/out.bin
    T0=$(now_ms)
    ERR=$(rustc "$@" /tmp/rb/twosum.rs -o /tmp/rb/out.bin 2>&1)
    RC=$?
    T1=$(now_ms)
    echo "$ERR" | tail -n 2
    if [ "$RC" -ne 0 ] || [ ! -f /tmp/rb/out.bin ]; then
        echo "BENCH | $LABEL | rc=$RC | $((T1-T0)) ms | FAILED"
    else
        echo "BENCH | $LABEL | rc=$RC | $((T1-T0)) ms"
    fi
}

rc "warm_g_O0_lld" -g -C opt-level=0 -C link-arg=-fuse-ld=lld
rc "warm_g_O0_lld_rerun" -g -C opt-level=0 -C link-arg=-fuse-ld=lld
rc "warm_dbg0_lld" -C debuginfo=0 -C opt-level=0 -C link-arg=-fuse-ld=lld
rc "warm_dbg1_lld" -C debuginfo=1 -C opt-level=0 -C link-arg=-fuse-ld=lld
rc "warm_dbg2_lld" -C debuginfo=2 -C opt-level=0 -C link-arg=-fuse-ld=lld
rc "warm_dbg2_cgu16" -C debuginfo=2 -C opt-level=0 -C link-arg=-fuse-ld=lld -C codegen-units=16
rc "warm_dbg2_abort" -g -C opt-level=0 -C link-arg=-fuse-ld=lld -C panic=abort
rc "emit_metadata_only" --emit=metadata
rc "emit_mir" --emit=mir -g
rc "emit_obj_only" -g -C opt-level=0 --emit=obj

cat > /tmp/rb/minimal.rs << 'EOG'
fn main() { println!("hi"); }
EOG
T0=$(now_ms); rustc -g -C opt-level=0 -C link-arg=-fuse-ld=lld /tmp/rb/minimal.rs -o /tmp/rb/min.bin >/dev/null 2>&1; RC=$?; T1=$(now_ms)
echo "BENCH | minimal_hello_g | rc=$RC | $((T1-T0)) ms"

rustc -vV
echo "=== DONE ==="
EOF
