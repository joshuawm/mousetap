#include <cstdio>
#include <unordered_map>
#include <vector>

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
    std::vector<int> nums = {3, 2, 4, 8, 12};
    auto ans = twoSum(nums, 20);
    std::printf("ans=[%d,%d]\n", ans[0], ans[1]);
    return 0;
}
