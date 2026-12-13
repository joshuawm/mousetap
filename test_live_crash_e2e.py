"""Headed crash/recovery matrix on LeetCode Two Sum, Case 2. No submissions."""

import argparse
import os
import tempfile
from contextlib import suppress
from pathlib import Path

from playwright.sync_api import Error, expect, sync_playwright

from test_live_e2e import (
    EXTENSION, LANGUAGE, MODEL, check_recovery, check_snapshot, select_second_case, set_solution,
)


STORE = ("JavaScript", "TypeScript", "Python3", "Go", "Java", "C", "C++")
CASES = {
    "JavaScript": ("""function twoSum(nums, target) {
    const marker = target + 31;
    throw Error("boom " + marker);
}""", 3, """const queue = new MinPriorityQueue();
    for (const value of nums) queue.enqueue(value);
    return [nums.indexOf(queue.front()), 2];"""),
    "TypeScript": ("""function twoSum(nums: number[], target: number): number[] {
    const marker: number = target + 31;
    throw Error("boom " + marker);
}""", 3, "const queue = new MinPriorityQueue(); queue.enqueue(nums[1]); return [1, queue.dequeue()];"),
    "Python3": ("""class Solution:
    def twoSum(self, nums, target):
        marker = target + 31
        raise ValueError(marker)""", 4, "return [nums.index(SortedList(nums)[0]), gcd(target, nums[1])]"),
    "Go": ("""func twoSum(nums []int, target int) []int {
    marker := target + 31
    panic(marker)
}""", 3, "return []int{slices.Index(nums, slices.Min(nums)), marker - 35}"),
    "Java": ("""class Solution {
    public int[] twoSum(int[] nums, int target) {
        int marker = target + 31;
        throw new IllegalStateException("boom " + marker);
    }
}""", 4, "return new int[]{1, new Pair<>(target, nums[1]).getValue()};"),
    "C": ("""int* twoSum(int* nums, int numsSize, int target, int* returnSize) {
    int marker = target + 31;
    abort();
}""", 3, """typedef struct { int key; UT_hash_handle hh; } Entry;
    Entry entry = {.key = nums[1]}, *table = NULL;
    HASH_ADD_INT(table, key, &entry);
    int *result = malloc(2 * sizeof(int));
    result[0] = HASH_COUNT(table);
    result[1] = table->key;
    HASH_DEL(table, &entry);
    *returnSize = 2;
    return result;"""),
    "C++": ("""class Solution {
public:
    vector<int> twoSum(vector<int>& nums, int target) {
        int marker = target + 31;
        abort();
    }
};""", 5, "return {1, nums[1]};"),
    "Rust": ("""impl Solution {
    pub fn two_sum(nums: Vec<i32>, target: i32) -> Vec<i32> {
        let marker = target + 31;
        panic!("boom {}", marker);
    }
}""", 4, "vec![1, nums[1]]"),
    "Swift": ("""class Solution {
    func twoSum(_ nums: [Int], _ target: Int) -> [Int] {
        let marker = target + 31
        fatalError(String(marker))
    }
}""", 4, "return [1, nums[1]]"),
    "PHP": ("""class Solution {
    function twoSum($nums, $target) {
        $marker = $target + 31;
        throw new Exception("boom " . $marker);
    }
}""", 4, "return [1, $nums[1]];"),
    "Ruby": ("""require "algorithms"
def two_sum(nums, target)
  marker = target + 31
  raise "boom #{marker}"
end""", 4, "[1, Containers::MinHeap.new(nums).min]"),
    "C#": ("""public class Solution {
    public int[] TwoSum(int[] nums, int target) {
        int marker = target + 31;
        throw new Exception("boom " + marker);
    }
}""", 4, 'return new int[]{1, (int)BigInteger.Parse(Regex.Match("n=2", "[0-9]+").Value)};'),
    "Kotlin": ("""class Solution {
    fun twoSum(nums: IntArray, target: Int): IntArray {
        val marker = target + 31
        error("boom $marker")
    }
}""", 4, "return intArrayOf(1, nums[1])"),
    "Scala": ("""object Solution {
    def twoSum(nums: Array[Int], target: Int): Array[Int] = {
        val marker = target + 31
        throw new RuntimeException("boom " + marker)
    }
}""", 4, "Array(1, nums(1))"),
    "Dart": ("""class Solution {
    List<int> twoSum(List<int> nums, int target) {
        int marker = target + 31;
        throw StateError("boom $marker");
    }
}""", 4, "return [1, nums[1]];"),
    "Erlang": ("""two_sum(Nums, Target) ->
    Marker = Target + 31,
    erlang:error(Marker).""", 3, "[1, lists:nth(2, Nums)]."),
    "Elixir": ("""defmodule Solution do
  def two_sum(nums, target) do
    marker = target + 31
    raise "boom #{marker}"
  end
end""", 4, "[1, Enum.at(nums, 1)]"),
    "Racket": ("""(define (two-sum nums target)
  (define marker (+ target 31))
  (error 'boom "~a" marker))""", 3, "(list 1 (second nums)))"),
}


def run_case(page, language, shots):
    source, line, fix = CASES[language]
    set_solution(page, language, source)
    expect(page.locator(LANGUAGE)).to_have_text(language)
    debug = page.locator("#lc-debug-native-btn")
    debug.click()
    expect(page.locator("#p-result")).to_be_visible(timeout=120000)
    assert page.evaluate(f"() => {MODEL}.getValue()") == source, "Site replaced crash case"
    print(language, page.locator("#p-vars").text_content()[:220])
    check_snapshot(page, line)
    page.screenshot(path=shots / f"{language}-crash.png")
    lines = source.splitlines()
    indent = len(lines[line - 1]) - len(lines[line - 1].lstrip())
    lines[line - 1] = " " * indent + fix
    set_solution(page, language, "\n".join(lines))
    debug.click()
    check_recovery(page, timeout=120000)
    page.screenshot(path=shots / f"{language}-recovered.png")
    print(language, "PASS: snapshot and recovery")


def run_group(playwright, extension, site, languages, shots):
    failures = []
    context = playwright.chromium.launch_persistent_context(
        "", headless=False, executable_path=os.getenv("LC_CHROMIUM"),
        viewport={"width": 1540, "height": 990},
        args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
    )
    try:
        page = context.pages[0]
        page.set_default_timeout(20000)
        page.set_default_navigation_timeout(60000)
        response = page.goto(f"https://{site}/problems/two-sum/description/", wait_until="domcontentloaded")
        assert response and response.ok, f"{site}: HTTP {response and response.status}"
        print(context.browser.version, page.title())
        page.wait_for_function(f"() => !!{MODEL}", timeout=30000)
        select_second_case(page)
        for language in languages:
            try:
                run_case(page, language, shots)
            except Exception as error:
                failures.append(language)
                print(language, "FAIL:", str(error)[:500])
                with suppress(Error):
                    print(str(page.locator("#p-status,#p-result").all_text_contents())[:500])
                    page.screenshot(path=shots / f"{language}-failed.png")
                    page.keyboard.press("Escape")
    finally:
        context.close()
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", choices=["store", "full"])
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--site", choices=["leetcode.cn", "leetcode.com"], default="leetcode.cn")
    parser.add_argument("--isolate", action="store_true", help="Start a fresh browser per language")
    args = parser.parse_args()
    supported = STORE if args.profile == "store" else tuple(CASES)
    languages = args.languages or supported
    if not set(languages).issubset(supported):
        parser.error(f"Supported languages: {', '.join(supported)}")
    extension = EXTENSION.with_name(args.profile)
    shots = Path(os.getenv("LC_NATIVE_E2E_SHOT_DIR") or tempfile.mkdtemp(prefix="lc-crash-")) / args.site / args.profile
    shots.mkdir(parents=True, exist_ok=True)
    print("Screenshots:", shots)
    failures = []
    with sync_playwright() as playwright:
        groups = [[language] for language in languages] if args.isolate else [languages]
        for group in groups:
            try:
                failures.extend(run_group(playwright, extension, args.site, group, shots))
            except Error as error:
                print(group, "FAIL:", str(error)[:500])
                failures.extend(group)
    print(f"{args.profile}: {len(languages) - len(failures)}/{len(languages)} passed")
    if failures:
        raise SystemExit(f"Failed: {', '.join(failures)}")


if __name__ == "__main__":
    main()
