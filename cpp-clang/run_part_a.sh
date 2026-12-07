#!/bin/sh
set -e
mkdir -p /home/user/lc_bins
if [ ! -x /home/user/lc_bins/twosum_v1 ]; then
    cp /work/twosum_v1.cpp /home/user/lc_bins/twosum_v1.cpp
    g++ -g -O0 -fuse-ld=lld /home/user/lc_bins/twosum_v1.cpp -o /home/user/lc_bins/twosum_v1
fi
if [ ! -x /home/user/lc_bins/twosum_v2 ]; then
    cp /work/twosum_v2.cpp /home/user/lc_bins/twosum_v2.cpp
    g++ -g -O0 -fuse-ld=lld /home/user/lc_bins/twosum_v2.cpp -o /home/user/lc_bins/twosum_v2
fi
echo "=== PART A: RESIDENT GDB/MI DAEMON ==="
python3 -u /work/gdb_daemon.py /home/user/lc_bins/twosum_v1 /home/user/lc_bins/twosum_v2 /work/stl_inspect.py
echo "=== PART A DONE ==="
