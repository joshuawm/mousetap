#!/bin/sh
set -e

echo "=== VERSIONS ==="
g++ --version | head -n 1
clang++ --version | head -n 1
ld.lld --version | head -n 1
gdb --version | head -n 1
python3 --version

# Helper to time a command in ms using python3 monotonic clock
bench() {
    label="$1"
    shift
    python3 -c '
import subprocess, sys, time
label = sys.argv[1]
cmd = sys.argv[2:]
t0 = time.monotonic()
r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
dt = (time.monotonic() - t0) * 1000.0
print(f"BENCH|{label}|{dt:.1f}ms|rc={r.returncode}")
if r.returncode != 0:
    print("STDERR:", r.stderr[:500])
' "$label" "$@"
}

# Copy sources to /tmp (tmpfs in RAM, avoiding 9p overhead)
cp /work/twosum_v1.cpp /tmp/twosum_v1.cpp
cp /work/twosum_v2.cpp /tmp/twosum_v2.cpp

echo ""
echo "=== PART B: MINIMAL-HEADER COMPILATION BENCHMARKS ==="

# 1. g++ -g -O0 (minimal headers, default ld.bfd)
bench "g++_min_cold" g++ -g -O0 /tmp/twosum_v1.cpp -o /tmp/gpp_v1
bench "g++_min_warm" g++ -g -O0 /tmp/twosum_v2.cpp -o /tmp/gpp_v2

# 2. g++ -g -O0 -fuse-ld=lld
bench "g++_lld_min" g++ -g -O0 -fuse-ld=lld /tmp/twosum_v1.cpp -o /tmp/gpp_lld_v1

# 3. clang++ -g -O0 -fuse-ld=lld (cold and warm)
bench "clang++_lld_min_cold" clang++ -g -O0 -fuse-ld=lld /tmp/twosum_v1.cpp -o /tmp/clang_v1
bench "clang++_lld_min_warm" clang++ -g -O0 -fuse-ld=lld /tmp/twosum_v2.cpp -o /tmp/clang_v2

# 4. Breakdown: clang++ -c (compile only) vs ld.lld (link only)
bench "clang++_compile_only" clang++ -g -O0 -c /tmp/twosum_v1.cpp -o /tmp/twosum_v1.o
bench "clang++_link_lld_only" clang++ -fuse-ld=lld /tmp/twosum_v1.o -o /tmp/clang_linked

# 5. Precompiled header (minimal: <cstdio>, <unordered_map>, <vector>)
cat << 'EOF' > /tmp/lc_min.hpp
#include <cstdio>
#include <unordered_map>
#include <vector>
EOF
cat << 'EOF' > /tmp/twosum_pch_v1.cpp
std::vector<int> twoSum(const std::vector<int>& nums, int target) {
    std::unordered_map<int, int> seen;
    for (int i = 0; i < (int)nums.size(); ++i) {
        int need = target - nums[i];
        auto it = seen.find(need);
        if (it != seen.end()) {
            return {it->second, i};
        }
        seen[nums[i]] = i;
    }
    return {};
}
int main() {
    std::vector<int> nums = {2, 7, 11, 15};
    auto ans = twoSum(nums, 9);
    std::printf("ans=[%d,%d]\n", ans[0], ans[1]);
    return 0;
}
EOF

bench "clang++_build_pch" clang++ -g -O0 -x c++-header /tmp/lc_min.hpp -o /tmp/lc_min.hpp.pch
bench "clang++_lld_with_pch" clang++ -g -O0 -include-pch /tmp/lc_min.hpp.pch -fuse-ld=lld /tmp/twosum_pch_v1.cpp -o /tmp/clang_pch_v1

bench "g++_build_pch" g++ -g -O0 -x c++-header /tmp/lc_min.hpp -o /tmp/lc_min.hpp.gch
bench "g++_lld_with_pch" g++ -g -O0 -include /tmp/lc_min.hpp -fuse-ld=lld /tmp/twosum_pch_v1.cpp -o /tmp/gpp_pch_v1

# Check binary runs properly
/tmp/clang_v1
/tmp/clang_v2

echo ""
echo "=== PART A: RESIDENT GDB/MI DAEMON BENCHMARK ==="
python3 /work/gdb_daemon.py /tmp/clang_v1 /tmp/clang_v2 /work/stl_inspect.py
echo "=== ALL_DONE ==="
