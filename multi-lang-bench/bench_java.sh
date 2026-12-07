#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
set -u

now_ms() {
    awk '{printf "%.0f\n", $1 * 1000}' /proc/uptime
}

echo "=== JAVA BENCHMARK IN UNKERNEL ==="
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

echo "--- Checking apk openjdk packages ---"
sudo apk update 2>&1 | tail -n 5
apk search -e 'openjdk*-jdk' 2>&1 || apk search openjdk | grep -- '-jdk' | head -n 20

JDK_PKG="openjdk21-jdk"
if ! apk info "$JDK_PKG" >/dev/null 2>&1; then
    if apk search -x openjdk21-jdk | grep -q openjdk21-jdk; then
        JDK_PKG="openjdk21-jdk"
    elif apk search -x openjdk17-jdk | grep -q openjdk17-jdk; then
        JDK_PKG="openjdk17-jdk"
    else
        JDK_PKG=$(apk search openjdk | grep -- '-jdk-' | head -n 1 | sed 's/-[0-9].*//')
    fi
fi
echo "Selected JDK package: $JDK_PKG"

echo "--- Installing $JDK_PKG ---"
T0=$(now_ms)
sudo apk add --no-cache "$JDK_PKG" 2>&1 | tail -n 15
T1=$(now_ms)
echo "apk add $JDK_PKG time: $((T1 - T0)) ms"

echo "--- Disk usage ---"
du -sh /usr/lib/jvm/* 2>/dev/null || true
apk info -s "$JDK_PKG" 2>/dev/null || true
java -version 2>&1
javac -version 2>&1

mkdir -p /tmp/javabench
cp /work/Solution.java /tmp/javabench/Solution.java
cd /tmp/javabench

echo "--- Java COLD compile (javac -g Solution.java) ---"
T0=$(now_ms)
javac -g Solution.java
T1=$(now_ms)
echo "javac COLD compile: $((T1 - T0)) ms"

echo "--- Java WARM compile (javac -g Solution.java) ---"
T0=$(now_ms)
javac -g Solution.java
T1=$(now_ms)
echo "javac WARM compile: $((T1 - T0)) ms"

echo "--- Java run (java Solution) ---"
T0=$(now_ms)
java Solution
T1=$(now_ms)
echo "java run: $((T1 - T0)) ms"

echo "--- Java run (-XX:TieredStopAtLevel=1 -Xint comparison) ---"
T0=$(now_ms)
java -Xint Solution
T1=$(now_ms)
echo "java -Xint run: $((T1 - T0)) ms"

echo "--- Testing jdb breakpoint + locals + step + cont ---"
T0=$(now_ms)
jdb Solution <<'EOF' 2>&1
stop in Solution.twoSum
run
locals
next
next
print target
cont
EOF
RC=$?
T1=$(now_ms)
echo "jdb session exit=$RC time: $((T1 - T0)) ms"

echo "=== JAVA BENCHMARK DONE ==="
