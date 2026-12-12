#!/usr/bin/env python3
"""Run a broad LeetCode compatibility sweep through the Python daemon."""

from __future__ import annotations

import json
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
DAEMON = ROOT / "python" / "dbg_daemon.py"
PLAN_CLI = ROOT / "compat" / "plan_cli.mjs"
PLAN_CASES = ROOT / "compat" / "plan_cases.json"


@dataclass(frozen=True)
class Case:
    name: str
    category: str
    meta: dict[str, Any]
    code: str
    test_case: str
    expected: Any
    known_gap: str | None = None
    expect_unsupported: bool = False


def load_plan_cases() -> list[Case]:
    """Shared cases (compat/plan_cases.json) that have Python code or expect rejection."""
    data = json.loads(PLAN_CASES.read_text(encoding="utf-8"))
    out = []
    for c in data["cases"]:
        expect = c.get("expect") or {}
        if not expect.get("unsupported") and "python" not in (c.get("code") or {}):
            continue
        out.append(
            Case(
                c["name"],
                c["category"],
                c["metaData"],
                (c.get("code") or {}).get("python", ""),
                c["testCase"],
                expect.get("value"),
                expect_unsupported=bool(expect.get("unsupported")),
            )
        )
    return out


def build_plans(cases: list[Case]) -> list[dict[str, Any]]:
    """Build call plans with the production planner (src/protocol/problem_spec.js)."""
    payload = json.dumps([{"metaData": c.meta, "testCase": c.test_case} for c in cases])
    res = subprocess.run(
        ["node", str(PLAN_CLI)], input=payload, capture_output=True, text=True, check=True
    )
    return json.loads(res.stdout)


def meta(name: str, params: list[tuple[str, str]], ret: str, **extra: Any) -> dict[str, Any]:
    value: dict[str, Any] = {
        "name": name,
        "params": [{"name": param_name, "type": param_type} for param_name, param_type in params],
        "return": {"type": ret},
    }
    value.update(extra)
    return value


CASES = [
    Case(
        "two_sum",
        "array",
        meta("twoSum", [("nums", "integer[]"), ("target", "integer")], "integer[]"),
        """class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        seen = {}
        for i, value in enumerate(nums):
            if target - value in seen:
                return [seen[target - value], i]
            seen[value] = i
        return []
""",
        "[2,7,11,15]\n9",
        [0, 1],
    ),
    Case(
        "valid_parentheses",
        "string/boolean",
        meta("isValid", [("s", "string")], "boolean"),
        """class Solution:
    def isValid(self, s: str) -> bool:
        pairs = {")": "(", "]": "[", "}": "{"}
        stack = []
        for ch in s:
            if ch in pairs:
                if not stack or stack.pop() != pairs[ch]:
                    return False
            else:
                stack.append(ch)
        return not stack
""",
        '"({[]})"',
        True,
    ),
    Case(
        "longest_common_prefix",
        "string[]",
        meta("longestCommonPrefix", [("strs", "string[]")], "string"),
        """class Solution:
    def longestCommonPrefix(self, strs: List[str]) -> str:
        prefix = strs[0] if strs else ""
        for word in strs[1:]:
            while not word.startswith(prefix):
                prefix = prefix[:-1]
        return prefix
""",
        '["flower","flow","flight"]',
        "fl",
    ),
    Case(
        "search_2d_matrix",
        "matrix",
        meta("searchMatrix", [("matrix", "integer[][]"), ("target", "integer")], "boolean"),
        """class Solution:
    def searchMatrix(self, matrix: List[List[int]], target: int) -> bool:
        return any(target in row for row in matrix)
""",
        "[[1,3,5,7],[10,11,16,20],[23,30,34,60]]\n16",
        True,
    ),
    Case(
        "spiral_matrix",
        "matrix",
        meta("spiralOrder", [("matrix", "integer[][]")], "integer[]"),
        """class Solution:
    def spiralOrder(self, matrix: List[List[int]]) -> List[int]:
        result = []
        while matrix:
            result += matrix.pop(0)
            matrix = [list(row) for row in zip(*matrix)][::-1] if matrix else []
        return result
""",
        "[[1,2,3],[4,5,6],[7,8,9]]",
        [1, 2, 3, 6, 9, 8, 7, 4, 5],
    ),
    Case(
        "number_of_islands",
        "character[][]",
        meta("numIslands", [("grid", "character[][]")], "integer"),
        """class Solution:
    def numIslands(self, grid: List[List[str]]) -> int:
        count = 0
        for r in range(len(grid)):
            for c in range(len(grid[0])):
                if grid[r][c] != "1":
                    continue
                count += 1
                stack = [(r, c)]
                grid[r][c] = "0"
                while stack:
                    x, y = stack.pop()
                    for nx, ny in ((x-1,y),(x+1,y),(x,y-1),(x,y+1)):
                        if 0 <= nx < len(grid) and 0 <= ny < len(grid[0]) and grid[nx][ny] == "1":
                            grid[nx][ny] = "0"
                            stack.append((nx, ny))
        return count
""",
        '[["1","1","0","0"],["1","0","0","1"],["0","0","1","1"]]',
        2,
    ),
    Case(
        "merge_intervals",
        "nested array",
        meta("merge", [("intervals", "integer[][]")], "integer[][]"),
        """class Solution:
    def merge(self, intervals: List[List[int]]) -> List[List[int]]:
        out = []
        for start, end in sorted(intervals):
            if out and start <= out[-1][1]:
                out[-1][1] = max(out[-1][1], end)
            else:
                out.append([start, end])
        return out
""",
        "[[1,3],[2,6],[8,10],[15,18]]",
        [[1, 6], [8, 10], [15, 18]],
    ),
    Case(
        "top_k_frequent",
        "hash/heap",
        meta("topKFrequent", [("nums", "integer[]"), ("k", "integer")], "integer[]"),
        """class Solution:
    def topKFrequent(self, nums: List[int], k: int) -> List[int]:
        return [value for value, _ in Counter(nums).most_common(k)]
""",
        "[1,1,1,2,2,3]\n2",
        [1, 2],
    ),
    Case(
        "group_anagrams",
        "string[][]",
        meta("groupAnagrams", [("strs", "string[]")], "string[][]"),
        """class Solution:
    def groupAnagrams(self, strs: List[str]) -> List[List[str]]:
        groups = defaultdict(list)
        for word in strs:
            groups["".join(sorted(word))].append(word)
        return sorted((sorted(group) for group in groups.values()), key=lambda group: group[0])
""",
        '["eat","tea","tan","ate","nat","bat"]',
        [["ate", "eat", "tea"], ["bat"], ["nat", "tan"]],
    ),
    Case(
        "reverse_linked_list",
        "ListNode",
        meta("reverseList", [("head", "ListNode")], "ListNode"),
        """class Solution:
    def reverseList(self, head: Optional[ListNode]) -> Optional[ListNode]:
        prev = None
        while head:
            head.next, prev, head = prev, head, head.next
        return prev
""",
        "[1,2,3,4,5]",
        [5, 4, 3, 2, 1],
    ),
    Case(
        "empty_linked_list",
        "ListNode/null",
        meta("reverseList", [("head", "ListNode")], "ListNode"),
        """class Solution:
    def reverseList(self, head: Optional[ListNode]) -> Optional[ListNode]:
        return head
""",
        "[]",
        [],
    ),
    Case(
        "merge_two_sorted_lists",
        "two ListNode params",
        meta("mergeTwoLists", [("list1", "ListNode"), ("list2", "ListNode")], "ListNode"),
        """class Solution:
    def mergeTwoLists(self, list1: Optional[ListNode], list2: Optional[ListNode]) -> Optional[ListNode]:
        dummy = ListNode()
        cur = dummy
        while list1 and list2:
            if list1.val <= list2.val:
                cur.next, list1 = list1, list1.next
            else:
                cur.next, list2 = list2, list2.next
            cur = cur.next
        cur.next = list1 or list2
        return dummy.next
""",
        "[1,2,4]\n[1,3,4]",
        [1, 1, 2, 3, 4, 4],
    ),
    Case(
        "add_two_numbers",
        "ListNode arithmetic",
        meta("addTwoNumbers", [("l1", "ListNode"), ("l2", "ListNode")], "ListNode"),
        """class Solution:
    def addTwoNumbers(self, l1: Optional[ListNode], l2: Optional[ListNode]) -> Optional[ListNode]:
        dummy = ListNode()
        cur = dummy
        carry = 0
        while l1 or l2 or carry:
            total = carry + (l1.val if l1 else 0) + (l2.val if l2 else 0)
            carry, digit = divmod(total, 10)
            cur.next = ListNode(digit)
            cur = cur.next
            l1 = l1.next if l1 else None
            l2 = l2.next if l2 else None
        return dummy.next
""",
        "[2,4,3]\n[5,6,4]",
        [7, 0, 8],
    ),
    Case(
        "merge_k_lists",
        "ListNode[]",
        meta("mergeKLists", [("lists", "ListNode[]")], "ListNode"),
        """class Solution:
    def mergeKLists(self, lists: List[Optional[ListNode]]) -> Optional[ListNode]:
        values = []
        for head in lists:
            while head:
                values.append(head.val)
                head = head.next
        dummy = ListNode()
        cur = dummy
        for value in sorted(values):
            cur.next = ListNode(value)
            cur = cur.next
        return dummy.next
""",
        "[[1,4,5],[1,3,4],[2,6]]",
        [1, 1, 2, 3, 4, 4, 5, 6],
    ),
    Case(
        "listnode_array_roundtrip",
        "ListNode[] return",
        meta("echo", [("lists", "ListNode[]")], "ListNode[]"),
        """class Solution:
    def echo(self, lists: List[Optional[ListNode]]) -> List[Optional[ListNode]]:
        return lists
""",
        "[[1,2],[],[3]]",
        [[1, 2], [], [3]],
    ),
    Case(
        "invert_binary_tree",
        "TreeNode/null holes",
        meta("invertTree", [("root", "TreeNode")], "TreeNode"),
        """class Solution:
    def invertTree(self, root: Optional[TreeNode]) -> Optional[TreeNode]:
        if root:
            root.left, root.right = self.invertTree(root.right), self.invertTree(root.left)
        return root
""",
        "[4,2,7,1,3,6,9]",
        [4, 7, 2, 9, 6, 3, 1],
    ),
    Case(
        "sparse_binary_tree",
        "TreeNode/null holes",
        meta("invertTree", [("root", "TreeNode")], "TreeNode"),
        """class Solution:
    def invertTree(self, root: Optional[TreeNode]) -> Optional[TreeNode]:
        if root:
            root.left, root.right = self.invertTree(root.right), self.invertTree(root.left)
        return root
""",
        "[1,2,3,null,4]",
        [1, 3, 2, None, None, 4],
    ),
    Case(
        "maximum_depth",
        "TreeNode scalar return",
        meta("maxDepth", [("root", "TreeNode")], "integer"),
        """class Solution:
    def maxDepth(self, root: Optional[TreeNode]) -> int:
        return 0 if root is None else 1 + max(self.maxDepth(root.left), self.maxDepth(root.right))
""",
        "[3,9,20,null,null,15,7]",
        3,
    ),
    Case(
        "empty_tree",
        "TreeNode/null",
        meta("maxDepth", [("root", "TreeNode")], "integer"),
        """class Solution:
    def maxDepth(self, root: Optional[TreeNode]) -> int:
        return 0 if root is None else 1
""",
        "[]",
        0,
    ),
    Case(
        "same_tree",
        "two TreeNode params",
        meta("isSameTree", [("p", "TreeNode"), ("q", "TreeNode")], "boolean"),
        """class Solution:
    def isSameTree(self, p: Optional[TreeNode], q: Optional[TreeNode]) -> bool:
        if not p or not q:
            return p is q
        return p.val == q.val and self.isSameTree(p.left, q.left) and self.isSameTree(p.right, q.right)
""",
        "[1,2,3]\n[1,2,3]",
        True,
    ),
    Case(
        "binary_tree_level_order",
        "TreeNode to integer[][]",
        meta("levelOrder", [("root", "TreeNode")], "integer[][]"),
        """class Solution:
    def levelOrder(self, root: Optional[TreeNode]) -> List[List[int]]:
        if not root:
            return []
        result = []
        queue = deque([root])
        while queue:
            level = []
            for _ in range(len(queue)):
                node = queue.popleft()
                level.append(node.val)
                if node.left:
                    queue.append(node.left)
                if node.right:
                    queue.append(node.right)
            result.append(level)
        return result
""",
        "[3,9,20,null,null,15,7]",
        [[3], [9, 20], [15, 7]],
    ),
    Case(
        "sorted_array_to_bst",
        "TreeNode return",
        meta("sortedArrayToBST", [("nums", "integer[]")], "TreeNode"),
        """class Solution:
    def sortedArrayToBST(self, nums: List[int]) -> Optional[TreeNode]:
        if not nums:
            return None
        mid = len(nums) // 2
        return TreeNode(nums[mid], self.sortedArrayToBST(nums[:mid]), self.sortedArrayToBST(nums[mid+1:]))
""",
        "[-10,-3,0,5,9]",
        [0, -3, 9, -10, None, 5],
    ),
    Case(
        "treenode_array_roundtrip",
        "TreeNode[]",
        meta("echo", [("trees", "TreeNode[]")], "TreeNode[]"),
        """class Solution:
    def echo(self, trees: List[Optional[TreeNode]]) -> List[Optional[TreeNode]]:
        return trees
""",
        "[[1,null,2],[],[3,4]]",
        [[1, None, 2], [], [3, 4]],
    ),
    Case(
        "rotate_array_in_place",
        "void/output.paramindex",
        meta(
            "rotate",
            [("nums", "integer[]"), ("k", "integer")],
            "void",
            output={"paramindex": 0},
        ),
        """class Solution:
    def rotate(self, nums: List[int], k: int) -> None:
        k %= len(nums)
        nums[:] = nums[-k:] + nums[:-k]
""",
        "[1,2,3,4,5,6,7]\n3",
        [5, 6, 7, 1, 2, 3, 4],
    ),
    Case(
        "move_zeroes_in_place",
        "void/output.paramindex",
        meta(
            "moveZeroes",
            [("nums", "integer[]")],
            "void",
            output={"paramindex": 0},
        ),
        """class Solution:
    def moveZeroes(self, nums: List[int]) -> None:
        write = 0
        for value in nums:
            if value:
                nums[write] = value
                write += 1
        nums[write:] = [0] * (len(nums) - write)
""",
        "[0,1,0,3,12]",
        [1, 3, 12, 0, 0],
    ),
    Case(
        "list_angle_bracket_type",
        "list<integer>",
        meta("echo", [("values", "list<integer>")], "list<integer>"),
        """class Solution:
    def echo(self, values: List[int]) -> List[int]:
        return values[::-1]
""",
        "[1,2,3]",
        [3, 2, 1],
    ),
    Case(
        "floating_point",
        "double",
        meta("average", [("values", "double[]")], "double"),
        """class Solution:
    def average(self, values: List[float]) -> float:
        return sum(values) / len(values)
""",
        "[1.5,2.5,3.0]",
        7 / 3,
    ),
    Case(
        "json_null_scalar",
        "null",
        meta("isNone", [("value", "string")], "boolean"),
        """class Solution:
    def isNone(self, value: Optional[str]) -> bool:
        return value is None
""",
        "null",
        True,
    ),
]


class DaemonClient:
    def __init__(self) -> None:
        self.proc = subprocess.Popen(
            [sys.executable, "-u", str(DAEMON)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        ready = self.recv()
        if ready.get("event") != "ready":
            raise RuntimeError(f"daemon did not become ready: {ready}")

    def send(self, value: dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(value, separators=(",", ":")) + "\n")
        self.proc.stdin.flush()

    def recv(self) -> dict[str, Any]:
        assert self.proc.stdout is not None
        line = self.proc.stdout.readline()
        if not line:
            stderr = self.proc.stderr.read() if self.proc.stderr else ""
            raise RuntimeError(f"daemon exited unexpectedly: {stderr}")
        return json.loads(line)

    def run(self, case: Case, plan: dict[str, Any]) -> dict[str, Any]:
        self.send(
            {
                "cmd": "start",
                "metaData": case.meta,
                "code": case.code,
                "testCase": case.test_case,
                "plan": plan,
                "breakpoints": [],
            }
        )
        while True:
            event = self.recv()
            if event.get("event") in {"exited", "error"}:
                return event

    def close(self) -> None:
        if self.proc.poll() is None:
            try:
                self.send({"cmd": "quit"})
            except (BrokenPipeError, OSError):
                pass
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=3)
        for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            if stream:
                stream.close()


def main() -> int:
    started = time.perf_counter()
    client = DaemonClient()
    results: list[dict[str, Any]] = []
    cases = CASES + load_plan_cases()
    plans = build_plans(cases)
    try:
        for case, built in zip(cases, plans):
            case_started = time.perf_counter()
            if "plan" not in built:
                # Planner rejected it before any runtime would start.
                actual = None
                error = built["error"]
                passed = case.expect_unsupported and built.get("unsupported", False)
            elif case.expect_unsupported:
                actual, error, passed = None, "planner accepted an unsupported problem", False
            else:
                event = client.run(case, built["plan"])
                actual = event.get("returnValue")
                error = event.get("error") or (event.get("message") if event.get("event") == "error" else None)
                passed = error is None and actual == case.expected
            status = "PASS" if passed else ("KNOWN_GAP" if case.known_gap else "FAIL")
            elapsed_ms = (time.perf_counter() - case_started) * 1000
            results.append(
                {
                    "name": case.name,
                    "category": case.category,
                    "status": status,
                    "elapsed_ms": round(elapsed_ms, 2),
                    "expected": case.expected,
                    "actual": actual,
                    "error": error,
                    "known_gap": case.known_gap,
                }
            )
            detail = ""
            if not passed:
                detail = f" expected={case.expected!r} actual={actual!r} error={error!r}"
            print(f"[{status:9}] {case.name:30} {elapsed_ms:8.2f} ms{detail}")
    finally:
        client.close()

    passed_count = sum(result["status"] == "PASS" for result in results)
    known_gaps = sum(result["status"] == "KNOWN_GAP" for result in results)
    failed_count = sum(result["status"] == "FAIL" for result in results)
    elapsed_ms = (time.perf_counter() - started) * 1000
    summary = {
        "runtime": "python-daemon",
        "total": len(results),
        "passed": passed_count,
        "known_gaps": known_gaps,
        "failed": failed_count,
        "pass_rate": round(passed_count / len(results), 4),
        "elapsed_ms": round(elapsed_ms, 2),
        "results": results,
    }
    print("SUMMARY_JSON=" + json.dumps(summary, separators=(",", ":")))
    return 1 if failed_count else 0


if __name__ == "__main__":
    raise SystemExit(main())
