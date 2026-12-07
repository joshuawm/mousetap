#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
set -u

now_ms() {
    awk '{printf "%.0f\n", $1 * 1000}' /proc/uptime
}

echo "=== GO FAST-PATH BENCHMARK IN UNKERNEL ==="
MAIN_URL=$(grep '^[^#].*/main' /etc/apk/repositories | head -n 1)
COMM_URL=$(echo "$MAIN_URL" | sed 's|/main$|/community|')
echo "$COMM_URL" | sudo tee -a /etc/apk/repositories >/dev/null
sudo apk update >/dev/null 2>&1

T0=$(now_ms)
sudo apk add --no-cache go gdb delve 2>&1 | tail -n 10
T1=$(now_ms)
echo "apk add go+gdb+delve time: $((T1 - T0)) ms"
apk info -s go delve gdb 2>/dev/null || true

mkdir -p /tmp/gobench
cp /work/twosum.go /tmp/gobench/main.go
cd /tmp/gobench
go mod init lcbench >/dev/null 2>&1 || true

# Note: -gcflags="-N -l" disables opt/inlining ONLY for main package (not all stdlib).
echo "--- Go COLD compile (-gcflags='-N -l', CGO_ENABLED=0, GOMAXPROCS=1) ---"
T0=$(now_ms)
CGO_ENABLED=0 GOMAXPROCS=1 go build -gcflags="-N -l" -o /tmp/gobench/twosum .
T1=$(now_ms)
echo "Go COLD compile (-N -l main only): $((T1 - T0)) ms"
ls -lh /tmp/gobench/twosum

echo "--- Go run binary ---"
T0=$(now_ms)
/tmp/gobench/twosum
T1=$(now_ms)
echo "Go binary run: $((T1 - T0)) ms"

echo "--- Go WARM compile (1-line edit, warm GOCACHE) ---"
sed -i 's/return nil/return []int{}/' /tmp/gobench/main.go
T0=$(now_ms)
CGO_ENABLED=0 GOMAXPROCS=1 go build -gcflags="-N -l" -o /tmp/gobench/twosum .
T1=$(now_ms)
echo "Go WARM compile (-N -l main only): $((T1 - T0)) ms"

echo "--- Testing GDB on Go binary ---"
T0=$(now_ms)
gdb -q -batch \
    -ex "b main.twoSum" \
    -ex "run" \
    -ex "info locals" \
    -ex "n" \
    -ex "n" \
    -ex "p target" \
    -ex "c" \
    /tmp/gobench/twosum 2>&1
RC=$?
T1=$(now_ms)
echo "GDB on Go exit=$RC time: $((T1 - T0)) ms"

echo "--- Testing Delve (dlv exec) on Go binary ---"
T0=$(now_ms)
dlv exec /tmp/gobench/twosum --headless=false --accept-multiclient=false <<'EOF' 2>&1
break main.twoSum
continue
locals
next
next
print target
continue
quit
EOF
RC=$?
T1=$(now_ms)
echo "Delve on Go exit=$RC time: $((T1 - T0)) ms"

echo "=== GO FAST-PATH BENCHMARK DONE ==="
