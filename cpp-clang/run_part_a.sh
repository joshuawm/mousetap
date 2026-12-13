#!/bin/sh
set -e
LC_BINS="${LC_BINS:-$HOME/lc_bins}"
mkdir -p "$LC_BINS"
if [ ! -x "$LC_BINS/twosum_v1" ]; then
    cp /work/twosum_v1.cpp "$LC_BINS/twosum_v1.cpp"
    g++ -g -O0 -fuse-ld=lld "$LC_BINS/twosum_v1.cpp" -o "$LC_BINS/twosum_v1"
fi
if [ ! -x "$LC_BINS/twosum_v2" ]; then
    cp /work/twosum_v2.cpp "$LC_BINS/twosum_v2.cpp"
    g++ -g -O0 -fuse-ld=lld "$LC_BINS/twosum_v2.cpp" -o "$LC_BINS/twosum_v2"
fi
echo "=== PART A: RESIDENT GDB/MI DAEMON ==="
python3 -u /work/gdb_daemon.py "$LC_BINS/twosum_v1" "$LC_BINS/twosum_v2" /work/stl_inspect.py
echo "=== PART A DONE ==="
