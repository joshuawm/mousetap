#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Stdlib-only test driver for the resident Python debug daemon.

Spawns dbg_daemon.py via subprocess and exercises the line JSON protocol:
start/continue/stepOver/stepInto/stepOut/eval/quit and the
ready/stopped/evalResult/exited events across many scenarios.
"""

import json
import os
import select
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
DAEMON = os.path.join(HERE, "dbg_daemon.py")

TWO_SUM_META = {
    "name": "twoSum",
    "params": [{"name": "nums", "type": "integer[]"}, {"name": "target", "type": "integer"}],
    "return": {"type": "integer[]"},
}
TWO_SUM_CODE = '''class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        seen = {}
        for i, x in enumerate(nums):
            print(f"checking {i}:{x}")
            need = target - x
            if need in seen:
                return [seen[need], i]
            seen[x] = i
        return []
'''

INVERT_TREE_META = {
    "name": "invertTree",
    "params": [{"name": "root", "type": "TreeNode"}],
    "return": {"type": "TreeNode"},
}
INVERT_TREE_CODE = '''class Solution:
    def invertTree(self, root: Optional[TreeNode]) -> Optional[TreeNode]:
        if not root:
            return None
        left = self.invertTree(root.left)
        right = self.invertTree(root.right)
        root.left, root.right = right, left
        return root
'''

REVERSE_LIST_META = {
    "name": "reverseList",
    "params": [{"name": "head", "type": "ListNode"}],
    "return": {"type": "ListNode"},
}
REVERSE_LIST_CODE = '''class Solution:
    def reverseList(self, head: Optional[ListNode]) -> Optional[ListNode]:
        prev = None
        while head:
            nxt = head.next
            head.next = prev
            prev = head
            head = nxt
        return prev
'''

MATRIX_META = {
    "name": "spiralOrder",
    "params": [{"name": "matrix", "type": "integer[][]"}],
    "return": {"type": "integer[]"},
}
MATRIX_CODE = '''class Solution:
    def spiralOrder(self, matrix: List[List[int]]) -> List[int]:
        res = []
        while matrix:
            res += matrix.pop(0)
            matrix = [list(row) for row in zip(*matrix)][::-1]
        return res
'''

RECURSION_META = {
    "name": "fib",
    "params": [{"name": "n", "type": "integer"}],
    "return": {"type": "integer"},
}
RECURSION_CODE = '''class Solution:
    def fib(self, n: int) -> int:
        if n <= 1:
            return n
        return self.fib(n - 1) + self.fib(n - 2)
'''

GEN_META = {
    "name": "genSum",
    "params": [{"name": "n", "type": "integer"}],
    "return": {"type": "integer"},
}
GEN_CODE = '''class Solution:
    def genSum(self, n: int) -> int:
        def gen():
            for i in range(n):
                yield i
        total = 0
        for v in gen():
            total += v
        return total
'''

COMPREHENSION_META = {
    "name": "sq",
    "params": [{"name": "nums", "type": "integer[]"}],
    "return": {"type": "integer[]"},
}
COMPREHENSION_CODE = '''class Solution:
    def sq(self, nums: List[int]) -> List[int]:
        return [x * x for x in nums if x > 0]
'''


def int_dval(value):
    return {"k": "int", "v": str(value)}


def list_dval(items):
    return {"k": "seq", "t": "list", "len": len(items), "items": items}


class DaemonFixture(unittest.TestCase):
    """One resident daemon per test method."""

    def setUp(self, env=None):
        self.proc = subprocess.Popen(
            [sys.executable, "-u", DAEMON],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
            cwd=HERE,
            env=env,
        )
        ready = self.recv()
        self.assertEqual(ready.get("event"), "ready", f"expected ready: {ready}")

    def tearDown(self):
        try:
            _, err = self.proc.communicate(b'{"cmd":"quit"}\n', timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.communicate()
            self.fail("daemon did not quit within 10 seconds")
        self.assertEqual(err, b"", f"daemon stderr not empty: {err}")
        self.assertEqual(self.proc.returncode, 0, f"daemon rc={self.proc.returncode}")

    # -- helpers -------------------------------------------------------
    def send(self, *commands):
        data = "".join(json.dumps(command) + "\n" for command in commands).encode()
        self.assertEqual(self.proc.stdin.write(data), len(data))

    def recv(self, timeout=15):
        if not select.select([self.proc.stdout], [], [], timeout)[0]:
            self.fail(f"no daemon event within {timeout} seconds")
        line = self.proc.stdout.readline()
        if not line:
            raise AssertionError("daemon closed stdout unexpectedly")
        return json.loads(line)

    def start(self, code, meta, test_case, breakpoints=None):
        self.send(
            {
                "cmd": "start",
                "metaData": meta,
                "code": code,
                "testCase": test_case,
                "breakpoints": breakpoints or [],
            }
        )

    def run_to_exit(self):
        # The daemon is paused when this is called: resume first, then pump.
        self.send({"cmd": "continue"})
        while True:
            ev = self.recv()
            if ev["event"] == "exited":
                return ev
            if ev["event"] == "stopped":
                self.send({"cmd": "continue"})


class TestBasicRuns(DaemonFixture):
    def test_pages_do_not_call_user_accessors(self):
        code = """class Items(list):
    def __getitem__(self, key):
        raise AssertionError("user subscript")
    def __len__(self):
        raise AssertionError("user length")

class Fields:
    __slots__ = ("items",)
    def __getattribute__(self, key):
        raise AssertionError("user attribute")

class Solution:
    def answer(self, n):
        obj = Fields()
        obj.items = Items(range(n))
        return n
"""
        meta = {"name": "answer", "params": [{"type": "integer"}], "return": {"type": "integer"}}
        self.start(code, meta, "65", breakpoints=[16])
        pause = self.recv()
        self.assertEqual(pause["event"], "stopped", pause)
        preview = dict(pause["locals"]["obj"]["fields"])["items"]
        self.assertEqual(preview["len"], 65)
        self.send({"cmd": "expand", "ref": preview["ref"], "start": 64, "count": 32, "reqId": 5})
        self.assertEqual(self.recv()["value"]["items"], [int_dval(64)])
        self.assertEqual(self.run_to_exit()["returnValue"], 65)

    def test_node_previews_use_stored_fields(self):
        code = """class Link(ListNode):
    def __getattribute__(self, name):
        raise AssertionError("list getter")

class Branch(TreeNode):
    def __getattribute__(self, name):
        raise AssertionError("tree getter")

class Solution:
    def answer(self, n):
        head = Link(n, Link(9))
        root = Branch(n, Branch(7))
        return n
"""
        meta = {"name": "answer", "params": [{"type": "integer"}], "return": {"type": "integer"}}
        self.start(code, meta, "4", breakpoints=[13])
        pause = self.recv()
        self.assertEqual(pause["event"], "stopped", pause)
        self.assertEqual(pause["locals"]["head"]["nodes"], [int_dval(4), int_dval(9)])
        self.assertEqual(pause["locals"]["root"]["nodes"], [int_dval(4), int_dval(7)])
        self.assertEqual(self.run_to_exit()["returnValue"], 4)

    def test_list_at_preview_boundary_and_long_result(self):
        code = """class Solution:
    def reverseList(self, head):
        return head
"""
        for count in (64, 65, 2001):
            values = list(range(count))
            self.start(code, REVERSE_LIST_META, json.dumps(values), breakpoints=[3])
            head = self.recv()["locals"]["head"]
            self.assertEqual(len(head["nodes"]), 64)
            self.assertEqual(head.get("trunc", False), count > 64)
            self.assertEqual(self.run_to_exit()["returnValue"], values)

    def test_two_sum_breakpoints_eval_stdout(self):
        self.start(TWO_SUM_CODE, TWO_SUM_META, "[2,7,11,15]\n9", breakpoints=[6])
        s1 = self.recv()
        self.assertEqual(s1["event"], "stopped")
        self.assertEqual(s1["line"], 6)
        self.assertEqual(s1["function"], "twoSum")
        self.assertEqual(s1["locals"]["i"], int_dval(0))
        self.assertEqual(s1["locals"]["x"], int_dval(2))
        self.assertEqual(s1["stdout"], "checking 0:2\n")

        self.send({"cmd": "eval", "expr": "target - x"})
        ev = self.recv()
        self.assertEqual(ev["event"], "evalResult")
        self.assertEqual(ev["result"], int_dval(7))

        self.send({"cmd": "continue"})
        s2 = self.recv()
        self.assertEqual(s2["event"], "stopped")
        self.assertEqual(s2["line"], 6)
        self.assertEqual(s2["locals"]["i"], int_dval(1))
        self.assertEqual(s2["stdout"], "checking 1:7\n")

        self.send({"cmd": "continue"})
        ex = self.recv()
        self.assertEqual(ex["event"], "exited")
        self.assertIsNone(ex["error"])
        self.assertEqual(ex["returnValue"], [0, 1])
        self.assertEqual(ex["stdout"], "checking 0:2\nchecking 1:7\n")

    def test_invert_tree_step_over(self):
        self.start(INVERT_TREE_CODE, INVERT_TREE_META, "[4,2,7,1,3,6,9]", breakpoints=[7])
        s1 = self.recv()
        self.assertEqual(s1["line"], 7)
        self.assertEqual(s1["locals"]["root"]["k"], "tree")
        self.assertEqual(s1["locals"]["root"]["val"], int_dval(1))

        self.send({"cmd": "stepOver"})
        s2 = self.recv()
        self.assertEqual(s2["line"], 8)

        while True:
            self.send({"cmd": "continue"})
            ev = self.recv()
            if ev["event"] == "exited":
                break
        self.assertEqual(ev["returnValue"], [4, 7, 2, 9, 6, 3, 1])
        self.assertIsNone(ev["error"])

    def test_reverse_list(self):
        self.start(REVERSE_LIST_CODE, REVERSE_LIST_META, "[1,2,3,4]", breakpoints=[6])
        s1 = self.recv()
        self.assertEqual(s1["line"], 6)
        self.assertEqual(s1["locals"]["head"]["k"], "list")
        self.assertEqual(s1["locals"]["head"]["val"], int_dval(1))
        ev = self.run_to_exit()
        self.assertEqual(ev["returnValue"], [4, 3, 2, 1])

    def test_matrix_list_list_int(self):
        self.start(MATRIX_CODE, MATRIX_META, "[[1,2,3],[4,5,6],[7,8,9]]", breakpoints=[3])
        s1 = self.recv()
        rows = [[1, 2, 3], [4, 5, 6], [7, 8, 9]]
        expected = list_dval([list_dval([int_dval(value) for value in row]) for row in rows])
        self.assertEqual(s1["locals"]["matrix"], expected)
        ev = self.run_to_exit()
        self.assertEqual(ev["returnValue"], [1, 2, 3, 6, 9, 8, 7, 4, 5])

    def test_comprehension(self):
        self.start(COMPREHENSION_CODE, COMPREHENSION_META, "[-2,-1,0,1,2]", breakpoints=[3])
        self.recv()
        ev = self.run_to_exit()
        self.assertEqual(ev["returnValue"], [1, 4])

    def test_generators(self):
        self.start(GEN_CODE, GEN_META, "5", breakpoints=[3])
        self.recv()
        ev = self.run_to_exit()
        self.assertEqual(ev["returnValue"], 10)

    def test_no_breakpoints_fast_exit(self):
        self.start(TWO_SUM_CODE, TWO_SUM_META, "[2,7,11,15]\n9")
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertEqual(ev["returnValue"], [0, 1])

    def test_state_isolation_between_runs(self):
        # Run 1 leaves globals behind; run 2 with different code must not see them.
        self.start(TWO_SUM_CODE, TWO_SUM_META, "[2,7]\n9")
        ev = self.recv()
        self.assertEqual(ev["returnValue"], [0, 1])

        leak_code = '''class Solution:
    def probe(self, n: int) -> int:
        try:
            return seen  # leaked global from run 1?
        except NameError:
            return -1
'''
        leak_meta = {"name": "probe", "params": [{"name": "n", "type": "integer"}], "return": {"type": "integer"}}
        self.start(leak_code, leak_meta, "0")
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertEqual(ev["returnValue"], -1)
        self.assertIsNone(ev["error"])


class TestStepping(DaemonFixture):
    def test_step_into_user_function(self):
        code = '''class Solution:
    def helper(self, x: int) -> int:
        y = x * 2
        return y

    def twoSum(self, nums: List[int], target: int) -> List[int]:
        a = self.helper(nums[0])
        return [a, target]
'''
        meta = {
            "name": "twoSum",
            "params": [{"name": "nums", "type": "integer[]"}, {"name": "target", "type": "integer"}],
            "return": {"type": "integer[]"},
        }
        self.start(code, meta, "[3]\n7", breakpoints=[7])
        s1 = self.recv()
        self.assertEqual(s1["line"], 7)
        self.send({"cmd": "stepInto"})
        s2 = self.recv()
        self.assertEqual(s2["event"], "stopped")
        self.assertEqual(s2["function"], "helper")
        self.assertEqual(s2["line"], 3)
        self.assertEqual(s2["locals"]["x"], int_dval(3))

    def test_step_into_over_stdlib(self):
        """stepInto over random.shuffle must come back to the next user line."""
        code = '''import random

class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        random.shuffle(nums)
        x = nums[0]
        return [x, target]
'''
        meta = {
            "name": "twoSum",
            "params": [{"name": "nums", "type": "integer[]"}, {"name": "target", "type": "integer"}],
            "return": {"type": "integer[]"},
        }
        self.start(code, meta, "[1,2,3]\n9", breakpoints=[5])
        s1 = self.recv()
        self.assertEqual(s1["line"], 5)
        self.send({"cmd": "stepInto"})
        s2 = self.recv(timeout=30)
        self.assertEqual(s2["event"], "stopped", f"got {s2}")
        self.assertEqual(s2["function"], "twoSum")
        self.assertEqual(s2["line"], 6, "stepInto over stdlib must stop at next user line")
        self.send({"cmd": "continue"})
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertIsNone(ev["error"])

    def test_step_out(self):
        # bp on the recursive return line: first two stops are fib(3) then fib(2).
        self.start(RECURSION_CODE, RECURSION_META, "3", breakpoints=[5])
        s1 = self.recv()
        self.assertEqual(s1["line"], 5)
        self.assertEqual(s1["locals"]["n"], int_dval(3))
        self.send({"cmd": "continue"})
        s2 = self.recv()
        self.assertEqual(s2["line"], 5)
        self.assertEqual(s2["locals"]["n"], int_dval(2))

        # Clear breakpoints, then stepOut from fib(2): the caller fib(3) is
        # mid-expression on its return line; the next line event is after fib(3)
        # returns, so the run completes.
        self.send({"cmd": "setBreakpoints", "breakpoints": []})
        self.send({"cmd": "stepOut"})
        ev = self.recv()
        self.assertEqual(ev["event"], "exited", f"got {ev}")
        self.assertEqual(ev["returnValue"], 2)
        self.assertIsNone(ev["error"])

    def test_step_out_from_top_frame_ends_run(self):
        self.start(RECURSION_CODE, RECURSION_META, "3", breakpoints=[5])
        s1 = self.recv()
        self.assertEqual(s1["locals"]["n"], int_dval(3))
        self.send({"cmd": "setBreakpoints", "breakpoints": []})
        self.send({"cmd": "stepOut"})
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertEqual(ev["returnValue"], 2)
        self.assertIsNone(ev["error"])

    def test_step_over_single_line_loop(self):
        """stepOver on a single-line loop body must stop each iteration, not run away."""
        code = '''class Solution:
    def total(self, n: int) -> int:
        total = 0
        for i in range(3): total += i
        return total
'''
        meta = {"name": "total", "params": [{"name": "n", "type": "integer"}], "return": {"type": "integer"}}
        self.start(code, meta, "0", breakpoints=[4])
        s1 = self.recv()
        self.assertEqual(s1["line"], 4)
        self.send({"cmd": "stepOver"})
        s2 = self.recv()
        self.assertEqual(s2["line"], 4, "single-line loop must re-stop on the loop line")
        self.assertEqual(s2["locals"]["total"], int_dval(0))
        self.send({"cmd": "stepOver"})
        s3 = self.recv()
        self.assertEqual(s3["line"], 4)
        self.assertEqual(s3["locals"]["total"], int_dval(1))
        self.send({"cmd": "stepOver"})
        s4 = self.recv()
        self.assertEqual(s4["line"], 4)
        self.assertEqual(s4["locals"]["total"], int_dval(3))
        self.send({"cmd": "stepOver"})
        s5 = self.recv()
        self.assertEqual(s5["line"], 5)
        self.send({"cmd": "continue"})
        ev = self.recv()
        self.assertEqual(ev["returnValue"], 3)

    def test_step_over_does_not_enter_function(self):
        code = '''class Solution:
    def helper(self, x: int) -> int:
        return x + 1

    def twoSum(self, nums: List[int], target: int) -> List[int]:
        a = self.helper(nums[0])
        b = a + 1
        return [b, target]
'''
        meta = {
            "name": "twoSum",
            "params": [{"name": "nums", "type": "integer[]"}, {"name": "target", "type": "integer"}],
            "return": {"type": "integer[]"},
        }
        self.start(code, meta, "[1]\n2", breakpoints=[6])
        s1 = self.recv()
        self.assertEqual(s1["line"], 6)
        self.send({"cmd": "stepOver"})
        s2 = self.recv()
        self.assertEqual(s2["function"], "twoSum")
        self.assertEqual(s2["line"], 7)


class TestErrors(DaemonFixture):
    def test_sys_exit_caught(self):
        code = '''import sys

class Solution:
    def boom(self) -> int:
        sys.exit(3)
        return 0
'''
        meta = {"name": "boom", "params": [], "return": {"type": "integer"}}
        self.start(code, meta, "")
        ev = self.recv()
        self.assertEqual(ev["event"], "exited", f"sys.exit must not kill daemon: {ev}")
        self.assertIn("SystemExit", ev["error"] or "")
        # daemon must survive
        self.start(TWO_SUM_CODE, TWO_SUM_META, "[2,7]\n9")
        ev2 = self.recv()
        self.assertEqual(ev2["event"], "exited")
        self.assertEqual(ev2["returnValue"], [0, 1])

    def test_keyboard_interrupt_caught(self):
        code = '''class Solution:
    def boom(self) -> int:
        raise KeyboardInterrupt()
        return 0
'''
        meta = {"name": "boom", "params": [], "return": {"type": "integer"}}
        self.start(code, meta, "")
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertIn("KeyboardInterrupt", ev["error"] or "")
        self.start(TWO_SUM_CODE, TWO_SUM_META, "[2,7]\n9")
        ev2 = self.recv()
        self.assertEqual(ev2["returnValue"], [0, 1])

    def test_base_exception_subclass_caught(self):
        code = '''class MyBoom(BaseException):
    pass

class Solution:
    def boom(self) -> int:
        raise MyBoom("custom base")
        return 0
'''
        meta = {"name": "boom", "params": [], "return": {"type": "integer"}}
        self.start(code, meta, "")
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertIn("MyBoom", ev["error"] or "")
        self.start(TWO_SUM_CODE, TWO_SUM_META, "[2,7]\n9")
        ev2 = self.recv()
        self.assertEqual(ev2["returnValue"], [0, 1])

    def test_value_error_reported(self):
        code = '''class Solution:
    def boom(self) -> int:
        raise ValueError("nope")
        return 0
'''
        meta = {"name": "boom", "params": [], "return": {"type": "integer"}}
        self.start(code, meta, "")
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertIn("ValueError: nope", ev["error"] or "")
        # user-relative line number in traceback
        self.assertIn('line 3, in boom', ev["error"])

    def test_syntax_error_line_number(self):
        code = '''class Solution:
    def boom(self) -> int:
        return 1 +
        return 0
'''
        meta = {"name": "boom", "params": [], "return": {"type": "integer"}}
        self.start(code, meta, "")
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertIn("SyntaxError (line 3)", ev["error"])

    def test_recursion_error_reported(self):
        code = '''class Solution:
    def boom(self) -> int:
        return self.boom()
'''
        meta = {"name": "boom", "params": [], "return": {"type": "integer"}}
        self.start(code, meta, "")
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertIn("RecursionError", ev["error"] or "")


class TestAbort(DaemonFixture):
    def test_infinite_loop_quit_then_start(self):
        code = '''class Solution:
    def spin(self) -> int:
        i = 0
        while True:
            i += 1
        return i
'''
        meta = {"name": "spin", "params": [], "return": {"type": "integer"}}
        self.start(code, meta, "")
        time.sleep(0.5)  # let it enter the loop (uninterruptible spin)
        t0 = time.monotonic()
        self.send({"cmd": "quit"})
        # Daemon must terminate promptly (abort tracer breaks the loop).
        rc = None
        try:
            rc = self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.fail("daemon did not quit within 10s of quit during infinite loop")
        self.assertEqual(rc, 0)

    def test_start_while_running_aborts_and_starts(self):
        code = '''class Solution:
    def spin(self) -> int:
        i = 0
        while True:
            i += 1
        return i
'''
        spin_meta = {"name": "spin", "params": [], "return": {"type": "integer"}}
        self.start(code, spin_meta, "")
        time.sleep(0.5)
        # New start while the spin is running: old run aborted, new run works.
        self.start(TWO_SUM_CODE, TWO_SUM_META, "[2,7]\n9")
        ev = self.recv(timeout=30)
        self.assertEqual(ev["event"], "exited", f"got {ev}")
        self.assertEqual(ev["returnValue"], [0, 1])
        # And the daemon is still usable.
        self.start(TWO_SUM_CODE, TWO_SUM_META, "[3,4]\n7")
        ev2 = self.recv()
        self.assertEqual(ev2["returnValue"], [0, 1])

    def test_time_limit_exceeded(self):
        code = '''class Solution:
    def spin(self) -> int:
        i = 0
        while True:
            i += 1
        return i
'''
        meta = {"name": "spin", "params": [], "return": {"type": "integer"}}
        env = dict(os.environ, LC_TIME_LIMIT="1", LC_STEP_LIMIT="0")
        # Restart the daemon with LC_TIME_LIMIT=1.
        self.tearDown()
        self.setUp(env)
        self.start(code, meta, "")
        ev = self.recv(timeout=30)
        self.assertEqual(ev["event"], "exited")
        self.assertEqual(ev["error"], "Time limit exceeded")


class TestBreakpointPlacement(DaemonFixture):
    def test_queued_inspection_and_resume_survive_multiple_polls(self):
        command = {
            "cmd": "start",
            "metaData": {"name": "answer", "params": [], "return": {"type": "integer"}},
            "code": """class Solution:
    def answer(self):
        total = 0
        for index in range(1500):
            total += 1
        return total
""",
        }
        self.send(command, {"cmd": "setBreakpoints", "breakpoints": [6]},
                  {"cmd": "eval", "expr": "total"}, {"cmd": "continue"})
        self.assertEqual(self.recv()["line"], 6)
        self.assertEqual(self.recv(timeout=3)["result"], int_dval(1500))
        self.assertEqual(self.recv(timeout=3)["returnValue"], 1500)

    def test_queued_continue_does_not_block_stop_or_leak_into_next_run(self):
        command = {
            "cmd": "start", "code": TWO_SUM_CODE, "metaData": TWO_SUM_META,
            "testCase": "[2,7]\n9", "breakpoints": [6],
        }
        self.send(command, {"cmd": "continue"}, {"cmd": "stop"}, command)
        self.assertEqual(self.recv()["event"], "cancelled")
        self.assertEqual(self.recv()["line"], 6)
        self.send({"cmd": "eval", "expr": "x"})
        self.assertEqual(self.recv()["result"], int_dval(2))
        self.send({"cmd": "stop"})
        self.assertEqual(self.recv()["event"], "cancelled")

    def test_edit_breakpoints_while_running(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = os.path.join(directory, "running")
            code = f'''class Solution:
    def answer(self):
        open({marker!r}, "w").close()
        for index in range(500000):
            value = index
        return value
'''
            meta = {"name": "answer", "params": [], "return": {"type": "integer"}}
            self.start(code, meta, "")
            deadline = time.monotonic() + 3
            while not os.path.exists(marker) and time.monotonic() < deadline:
                time.sleep(0.001)
            self.assertTrue(os.path.exists(marker))
            self.send({"cmd": "setBreakpoints", "breakpoints": [5]})
            self.assertEqual(self.recv().get("line"), 5)
            self.send({"cmd": "setBreakpoints", "breakpoints": []})
            self.send({"cmd": "continue"})
            self.assertEqual(self.recv().get("returnValue"), 499999)

    def test_breakpoint_on_blank_and_comment_lines(self):
        code = '''class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        # a comment on line 3

        seen = {}
        for i, x in enumerate(nums):
            if nums[i] + (nums[i + 1] if i + 1 < len(nums) else 0) == target:
                return [i, i + 1]
        return []
'''
        meta = {
            "name": "twoSum",
            "params": [{"name": "nums", "type": "integer[]"}, {"name": "target", "type": "integer"}],
            "return": {"type": "integer[]"},
        }
        # bp on comment line 3 and blank line 4 -> must behave like gdb: stop at
        # the next executable line (5).
        for bp in (3, 4):
            self.start(code, meta, "[2,7]\n9", breakpoints=[bp])
            s = self.recv()
            self.assertEqual(s["event"], "stopped", f"bp {bp}: {s}")
            self.assertEqual(s["line"], 5, f"bp on line {bp} should move to line 5")
            self.send({"cmd": "quit"})
            # restart the daemon for the next iteration
            self.tearDown()
            self.setUp()

    def test_breakpoint_on_def_line(self):
        self.start(TWO_SUM_CODE, TWO_SUM_META, "[2,7]\n9", breakpoints=[2])
        s = self.recv()
        self.assertEqual(s["event"], "stopped")
        self.assertEqual(s["line"], 3)  # first executable line of twoSum


class TestLargeOutput(DaemonFixture):
    def test_large_print_stdout_delta_and_cap(self):
        code = '''class Solution:
    def noisy(self, n: int) -> int:
        for i in range(n):
            print("x" * 100)
        return n
'''
        meta = {"name": "noisy", "params": [{"name": "n", "type": "integer"}], "return": {"type": "integer"}}
        # 20 lines x ~101 bytes = ~2 KB total: deltas sum to full output.
        self.start(code, meta, "20", breakpoints=[4])
        s1 = self.recv()
        self.assertEqual(s1["line"], 4)
        self.assertEqual(s1["stdout"], "")
        total = s1["stdout"]
        while True:
            self.send({"cmd": "continue"})
            ev = self.recv()
            if ev["event"] == "exited":
                break
            self.assertEqual(len(ev["stdout"]), 101)  # one line per stop
            total += ev["stdout"]
        self.assertEqual(ev["returnValue"], 20)
        # Deltas so far cover prints 0..18; exited carries the full output (20 lines).
        self.assertEqual(len(total), 19 * 101)
        self.assertEqual(len(ev["stdout"]), 20 * 101)
        self.assertEqual(ev["stdout"], ("x" * 100 + "\n") * 20)

    def test_huge_output_capped_in_exited(self):
        code = '''class Solution:
    def noisy(self, n: int) -> int:
        for i in range(n):
            print("y" * 99)
        return n
'''
        meta = {"name": "noisy", "params": [{"name": "n", "type": "integer"}], "return": {"type": "integer"}}
        self.start(code, meta, "30000")
        ev = self.recv(timeout=60)
        self.assertEqual(ev["event"], "exited")
        self.assertEqual(ev["returnValue"], 30000)
        # exited stdout is capped at 64 KB (with a truncation marker)
        self.assertLessEqual(len(ev["stdout"]), 64 * 1024 + 100)
        self.assertIn("truncated", ev["stdout"])



# -- call-plan path (src/protocol/problem_spec.js -> dbg_daemon run_plan) -------
PLAN_CLI = os.path.join(os.path.dirname(HERE), "compat", "plan_cli.mjs")


def build_plan(meta, test_case):
    """Build a plan with the production planner, as the extension does."""
    res = subprocess.run(
        ["node", PLAN_CLI],
        input=json.dumps([{"metaData": meta, "testCase": test_case}]),
        capture_output=True,
        text=True,
        check=True,
    )
    out = json.loads(res.stdout)[0]
    if "plan" not in out:
        raise AssertionError(f"planner rejected case: {out}")
    return out["plan"]


MIN_STACK_META = {
    "classname": "MinStack",
    "constructor": {"params": []},
    "methods": [
        {"name": "push", "params": [{"name": "value", "type": "integer"}], "return": {"type": "void"}},
        {"name": "pop", "params": [], "return": {"type": "void"}},
        {"name": "top", "params": [], "return": {"type": "integer"}},
        {"name": "getMin", "params": [], "return": {"type": "integer"}},
    ],
    "return": {"type": "boolean"},
    "systemdesign": True,
}
MIN_STACK_CODE = '''class MinStack:
    def __init__(self):
        self.s = []
        self.m = []

    def push(self, value: int) -> None:
        self.s.append(value)
        self.m.append(min(value, self.m[-1]) if self.m else value)

    def pop(self) -> None:
        self.s.pop()
        self.m.pop()

    def top(self) -> int:
        return self.s[-1]

    def getMin(self) -> int:
        return self.m[-1]
'''
MIN_STACK_TC = '["MinStack","push","push","getMin","pop","top"]\n[[],[5],[2],[],[],[]]'

def _shared_case(name):
    path = os.path.join(os.path.dirname(HERE), "compat", "plan_cases.json")
    with open(path, encoding="utf-8") as f:
        return next(c for c in json.load(f)["cases"] if c["name"] == name)


# Real LeetCode metaData: the Node shape is only visible in typescriptCustomType.
NARY_META = _shared_case("nary_max_depth")["metaData"]
NARY_CODE = '''class Solution:
    def maxDepth(self, root: 'Node') -> int:
        if not root:
            return 0
        return 1 + max([self.maxDepth(c) for c in root.children] or [0])
'''


@unittest.skipUnless(shutil.which("node"), "node is required to build call plans")
class TestCallPlan(DaemonFixture):
    def start_plan(self, code, meta, test_case, breakpoints=None):
        self.send(
            {
                "cmd": "start",
                "metaData": meta,
                "code": code,
                "testCase": test_case,
                "breakpoints": breakpoints or [],
                "plan": build_plan(meta, test_case),
            }
        )

    def test_design_no_breakpoints(self):
        self.start_plan(MIN_STACK_CODE, MIN_STACK_META, MIN_STACK_TC)
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertIsNone(ev["error"])
        self.assertEqual(ev["returnValue"], [None, None, None, 2, None, 5])

    def test_design_breakpoint_hits_every_method_call(self):
        # Line 7 is in push(): two push calls -> two stops, with the call's args.
        self.start_plan(MIN_STACK_CODE, MIN_STACK_META, MIN_STACK_TC, breakpoints=[7])
        s1 = self.recv()
        self.assertEqual(s1["event"], "stopped")
        self.assertEqual((s1["line"], s1["function"]), (7, "push"))
        self.assertEqual(s1["locals"]["value"], int_dval(5))
        self.send({"cmd": "continue"})
        s2 = self.recv()
        self.assertEqual(s2["event"], "stopped")
        self.assertEqual(s2["locals"]["value"], int_dval(2))
        self.send({"cmd": "continue"})
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertEqual(ev["returnValue"], [None, None, None, 2, None, 5])

    def test_design_step_off_end_enters_next_call(self):
        # Stepping past the last line of push() lands in the next user call.
        self.start_plan(MIN_STACK_CODE, MIN_STACK_META, MIN_STACK_TC, breakpoints=[8])
        s1 = self.recv()
        self.assertEqual((s1["line"], s1["locals"]["value"]), (8, int_dval(5)))
        seen = []
        for _ in range(10):
            self.send({"cmd": "stepOver"})
            ev = self.recv()
            if ev["event"] != "stopped":
                break
            seen.append((ev["function"], ev["line"]))
            if ev["function"] == "push" and ev["locals"].get("value") == int_dval(2):
                break
        self.assertIn(("push", 7), seen, f"never reached the second push: {seen}")
        ev = self.run_to_exit()
        self.assertEqual(ev["returnValue"], [None, None, None, 2, None, 5])

    def test_nary_node_breakpoint_and_result(self):
        tc = "[1,null,3,2,4,null,5,6]"
        self.start_plan(NARY_CODE, NARY_META, tc, breakpoints=[5])
        s1 = self.recv()
        self.assertEqual(s1["event"], "stopped")
        self.assertEqual(s1["line"], 5)
        ev = self.run_to_exit()
        self.assertIsNone(ev["error"])
        self.assertEqual(ev["returnValue"], 3)

    def test_function_plan_output_paramindex(self):
        meta = {
            "name": "rotate",
            "params": [{"name": "nums", "type": "integer[]"}, {"name": "k", "type": "integer"}],
            "return": {"type": "void"},
            "output": {"paramindex": 0},
        }
        code = '''class Solution:
    def rotate(self, nums: List[int], k: int) -> None:
        k %= len(nums)
        nums[:] = nums[-k:] + nums[:-k]
'''
        self.start_plan(code, meta, "[1,2,3,4,5]\n2")
        ev = self.recv()
        self.assertIsNone(ev["error"])
        self.assertEqual(ev["returnValue"], [4, 5, 1, 2, 3])

    def test_design_missing_class_reports_error(self):
        self.start_plan("class Other:\n    pass\n", MIN_STACK_META, MIN_STACK_TC)
        ev = self.recv()
        self.assertEqual(ev["event"], "exited")
        self.assertIn("MinStack", ev["error"] or "")

    def test_design_infinite_loop_aborted_by_new_start(self):
        code = MIN_STACK_CODE.replace(
            "        self.s.append(value)", "        while True:\n            pass"
        )
        self.start_plan(code, MIN_STACK_META, MIN_STACK_TC)
        time.sleep(0.5)
        self.start_plan(MIN_STACK_CODE, MIN_STACK_META, MIN_STACK_TC)
        while True:
            ev = self.recv()
            if ev["event"] == "exited" and ev.get("error") is None:
                break
        self.assertEqual(ev["returnValue"], [None, None, None, 2, None, 5])


if __name__ == "__main__":
    unittest.main(verbosity=2)
