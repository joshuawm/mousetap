#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
set -u

now_ms() {
    awk '{printf "%.0f\n", $1 * 1000}' /proc/uptime
}

echo "=== GO BENCHMARK IN UNKERNEL ==="
uname -a
cat /etc/alpine-release

echo "--- Enabling community repo ---"
cat /etc/apk/repositories
if ! grep -q '^[^#].*community' /etc/apk/repositories; then
    MAIN_URL=$(grep '^[^#].*/main' /etc/apk/repositories | head -n 1)
    COMM_URL=$(echo "$MAIN_URL" | sed 's|/main$|/community|')
    echo "$COMM_URL" | sudo tee -a /etc/apk/repositories >/dev/null
fi
cat /etc/apk/repositories

echo "--- Checking apk availability for go / delve / gdb ---"
sudo apk update 2>&1 | tail -n 5
apk search -x go delve gdb 2>&1 || true

echo "--- Installing go + gdb ---"
T0=$(now_ms)
sudo apk add --no-cache go gdb 2>&1 | tail -n 15
T1=$(now_ms)
echo "apk add go+gdb time: $((T1 - T0)) ms"

echo "--- Disk usage ---"
du -sh /usr/lib/go 2>/dev/null || true
apk info -s go 2>/dev/null || true
apk info -s gdb 2>/dev/null || true
go version

mkdir -p /tmp/gobench
cp /work/twosum.go /tmp/gobench/main.go
cd /tmp/gobench
go mod init lcbench >/dev/null 2>&1 || true

echo "--- Go COLD compile (go build -gcflags='all=-N -l') ---"
T0=$(now_ms)
go build -gcflags="all=-N -l" -o /tmp/gobench/twosum .
T1=$(now_ms)
echo "Go COLD compile: $((T1 - T0)) ms"
ls -lh /tmp/gobench/twosum

echo "--- Go run binary ---"
T0=$(now_ms)
/tmp/gobench/twosum
T1=$(now_ms)
echo "Go binary run: $((T1 - T0)) ms"

echo "--- Go WARM compile (1-line edit, warm GOCACHE) ---"
sed -i 's/return nil/return []int{}/' /tmp/gobench/main.go
T0=$(now_ms)
go build -gcflags="all=-N -l" -o /tmp/gobench/twosum .
T1=$(now_ms)
echo "Go WARM compile: $((T1 - T0)) ms"

echo "--- Check delve availability ---"
apk search delve 2>&1 || true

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

echo "=== GO BENCHMARK DONE ==="
