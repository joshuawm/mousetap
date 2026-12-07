#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Host-side unit tests for the Rust LeetCode debug backend.

Covers what runs without gdb/unkernel:
  - harness generation + native rustc compile + execution (testCase parsing
    and return serialization for every supported type, TreeNode/ListNode,
    &mut params, void+paramindex output, panic abort + LC_PANIC_FILE);
  - the rustc diagnostic remapper (-->) and camel->snake naming;
  - harness line-offset structure.

Run:  python3 test_rust_host.py        (needs a host rustc on PATH)
"""
import json
import os
import re
import subprocess
import sys
import tempfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)
CPP_DIR = os.path.abspath(os.path.join(SCRIPT_DIR, "..", "cpp-clang"))
sys.path.insert(0, CPP_DIR)

import gdb_daemon  # noqa: E402
from gdb_daemon import _remap_rust_diagnostics  # noqa: E402
from harness_rust import (  # noqa: E402
    LINE_OFFSET,
    camel_to_snake,
    generate_harness,
    parse_test_case_lines,
)

RUSTC = os.environ.get("RUSTC") or "rustc"
HOST_RUSTC = subprocess.run(["which", RUSTC], capture_output=True, text=True).returncode == 0

FAILURES: list = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok  {name}")
    else:
        print(f" FAIL {name}: {detail}")
        FAILURES.append((name, detail))


# ---------------------------------------------------------------------------
# 1. Naming + line offsets
# ---------------------------------------------------------------------------

def test_naming_and_offsets():
    print("\n== naming & line offsets ==")
    check("twoSum -> two_sum", camel_to_snake("twoSum") == "two_sum", camel_to_snake("twoSum"))
    check("maxProfit -> max_profit", camel_to_snake("maxProfit") == "max_profit")
    check("getKthMagicNumber", camel_to_snake("getKthMagicNumber") == "get_kth_magic_number",
          camel_to_snake("getKthMagicNumber"))
    check("isPalindrome", camel_to_snake("isPalindrome") == "is_palindrome")
    check("sortedSquaresToTheMax", camel_to_snake("sortedSquaresToTheMax") == "sorted_squares_to_the_max",
          camel_to_snake("sortedSquaresToTheMax"))

    code = "impl Solution {\n    pub fn f() -> i32 {\n        1\n    }\n}\n"
    gen = generate_harness({"name": "f", "params": [], "return": {"type": "integer"}}, code, "")
    src_lines = gen["source"].split("\n")
    check("line_offset == LINE_OFFSET", gen["line_offset"] == LINE_OFFSET)
    check("user line 1 lands at offset", src_lines[LINE_OFFSET].strip() == "impl Solution {",
          repr(src_lines[LINE_OFFSET:LINE_OFFSET + 2]))
    check("user line 3 lands at offset",
          src_lines[LINE_OFFSET + 2].strip() == "1" or "1" in src_lines[LINE_OFFSET + 2],
          repr(src_lines[LINE_OFFSET:LINE_OFFSET + 4]))
    check("user_line_count", gen["user_line_count"] == 5, str(gen["user_line_count"]))
    # CRLF normalization
    gen2 = generate_harness({"name": "f", "params": [], "return": {"type": "integer"}},
                            code.replace("\n", "\r\n"), "")
    check("CRLF normalized", gen2["user_line_count"] == 5, str(gen2["user_line_count"]))
    # System design rejected with a clear error
    try:
        generate_harness({"name": "X", "classname": "Leaderboard", "params": [], "return": {}}, code, "")
        check("system design rejected", False, "no error raised")
    except ValueError as e:
        check("system design rejected", "classname" in str(e) or "System-design" in str(e), str(e))


# ---------------------------------------------------------------------------
# 2. rustc diagnostic remapper
# ---------------------------------------------------------------------------

def test_rust_diagnostic_remap():
    print("\n== rustc diagnostic remapper ==")
    src = "sol_abcdef0123456789.rs"
    off = LINE_OFFSET  # user line N -> file line N+off
    user_count = 9

    raw = (
        f"error[E0308]: mismatched types\n"
        f" --> {src}:{off + 4}:25\n"
        f"  |\n"
        f"{off + 4} |         let x: i32 = \"hi\";\n"
        f"  |                      ^^^ expected `i32`, found `&str`\n"
        f"\n"
        f"error[E0425]: cannot find value `qq` in this scope\n"
        f" --> {src}:{off + 30}:5\n"
        f"  |\n"
        f"{off + 30} |     qq()\n"
        f"  |     ^^ not found\n"
        f"\n"
        f"error: could not compile `sol` (bin \"sol\") due to 2 previous errors\n"
    )
    remapped = _remap_rust_diagnostics(raw, src, off, user_count)
    check("user error remapped", "--> sol.rs:4:25" in remapped, remapped)
    check("user echo line rewritten", re.search(r"^4 \|", remapped, re.M) is not None, remapped)
    check("harness error relabeled", "--> [harness]" in remapped, remapped)
    check("no harness absolute lines", f"{src}:{off + 30}" not in remapped, remapped)
    check("harness echo dropped", "qq()" not in remapped, remapped)
    check("summary kept", "could not compile" in remapped, remapped)

    # error cap
    many = "".join(
        f"error[E0001]: e{i}\n --> {src}:{off + 1}:1\n" for i in range(1, 21)
    )
    remapped2 = _remap_rust_diagnostics(many, src, off, user_count)
    check("error cap applied", remapped2.count("error[E0001]") == 8 and "showing first 8" in remapped2,
          remapped2)

    # plain file:line notes (linker / panic style)
    plain = f"note: rustc may link here\n{src}:{off + 6}: something broke\n"
    remapped3 = _remap_rust_diagnostics(plain, src, off, user_count)
    check("plain note remapped", "sol.rs:6: something broke" in remapped3, remapped3)

    # WASI/runtime failure with no rustc diagnostics must not be swallowed
    wasi_only = "kwwasi: connect vsock: Connection refused\n"
    remapped4 = _remap_rust_diagnostics(wasi_only, src, off, user_count)
    check("wasi-only error preserved", "kwwasi: connect vsock" in remapped4, repr(remapped4))

    # WASI noise after real rustc diagnostics is still stripped
    with_noise = raw + "kwwasi: wasm trap: unreachable\n"
    remapped5 = _remap_rust_diagnostics(with_noise, src, off, user_count)
    check("wasi noise stripped after real diag", "kwwasi:" not in remapped5 and "--> sol.rs:4:25" in remapped5, remapped5)


# ---------------------------------------------------------------------------
# 3. Harness: host compile + run per type
# ---------------------------------------------------------------------------

def run_harness(meta, code, test_case, tmp, expect_compile_fail=False):
    gen = generate_harness(meta, code, test_case)
    src = os.path.join(tmp, "h.rs")
    with open(src, "w") as f:
        f.write(gen["source"])
    binp = os.path.join(tmp, "h.bin")
    r = subprocess.run(
        [RUSTC, "--edition", "2021", "--crate-name", "solution", "-g",
         "-C", "opt-level=0", "-C", "panic=abort", src, "-o", binp],
        capture_output=True, text=True,
    )
    if expect_compile_fail or r.returncode != 0:
        return None, r.stderr or r.stdout
    ret_file = os.path.join(tmp, "ret.json")
    out_file = os.path.join(tmp, "out.txt")
    tc = os.path.join(tmp, "tc.txt")
    with open(tc, "w") as f:
        f.write("\n".join(parse_test_case_lines(test_case)) + "\n")
    env = dict(os.environ)
    env["LC_RET_FILE"] = ret_file
    env["LC_STDOUT_FILE"] = out_file
    env["LC_TESTCASE_FILE"] = tc
    env["LC_PANIC_FILE"] = os.path.join(tmp, "panic.txt")
    for p in (ret_file, out_file, env["LC_PANIC_FILE"]):
        if os.path.isfile(p):
            os.remove(p)
    p = subprocess.run([binp], capture_output=True, text=True, env=env, timeout=30)
    ret = None
    if os.path.isfile(ret_file):
        with open(ret_file) as f:
            raw = f.read().strip()
        ret = json.loads(raw) if raw else None
    out = ""
    if os.path.isfile(out_file):
        with open(out_file) as f:
            out = f.read()
    panic = ""
    if os.path.isfile(env["LC_PANIC_FILE"]):
        with open(env["LC_PANIC_FILE"]) as f:
            panic = f.read().strip()
    return (p.returncode, ret, out, panic), None


TWO_SUM_CODE = """impl Solution {
    pub fn two_sum(nums: Vec<i32>, target: i32) -> Vec<i32> {
        let mut map: HashMap<i32, i32> = HashMap::new();
        for (i, &num) in nums.iter().enumerate() {
            let complement = target - num;
            if let Some(&j) = map.get(&complement) {
                return vec![j, i as i32];
            }
            map.insert(num, i as i32);
        }
        vec![]
    }
}
"""


def test_harness_types():
    if not HOST_RUSTC:
        print("\n== harness types == SKIPPED (no host rustc)")
        return
    print("\n== harness types (host rustc compile + run) ==")
    with tempfile.TemporaryDirectory() as tmp:
        # twoSum: integer[] + integer -> integer[]
        rc, err = run_harness(
            {"name": "twoSum", "params": [{"name": "nums", "type": "integer[]"},
                                          {"name": "target", "type": "integer"}],
             "return": {"type": "integer[]"}},
            TWO_SUM_CODE, "[2,7,11,15]\n9", tmp)
        check("twoSum runs", rc and rc[0] == 0, str(err))
        if rc:
            check("twoSum ret [0,1]", rc[1] == [0, 1], str(rc))

        # LeetCode's Rust template ships `use std::rc::Rc; use std::cell::RefCell;`
        # inside the user code: must not clash with the harness prelude (E0252).
        rc, err = run_harness(
            {"name": "invertTree", "params": [{"name": "root", "type": "TreeNode"}],
             "return": {"type": "TreeNode"}},
            """use std::rc::Rc;
use std::cell::RefCell;
use std::collections::HashMap;
impl Solution {
    pub fn invert_tree(root: Option<Rc<RefCell<TreeNode>>>) -> Option<Rc<RefCell<TreeNode>>> {
        if let Some(node) = root.clone() {
            let left = Self::invert_tree(node.borrow_mut().left.take());
            let right = Self::invert_tree(node.borrow_mut().right.take());
            let mut n = node.borrow_mut();
            n.left = right;
            n.right = left;
        }
        root
    }
}
""", "[4,2,7,1,3,6,9]", tmp)
        check("user use-lines compile", rc and rc[0] == 0, str(err))
        if rc:
            check("invertTree ret", rc[1] == [4, 7, 2, 9, 6, 3, 1], str(rc))

        # integer[][] with stdout
        rc, err = run_harness(
            {"name": "g", "params": [{"name": "m", "type": "integer[][]"}],
             "return": {"type": "integer"}},
            """impl Solution {
    pub fn g(m: Vec<Vec<i32>>) -> i32 {
        println!("row0={:?}", m[0]);
        m[1][1]
    }
}
""", "[[1,2],[3,4]]", tmp)
        if rc:
            check("grid ret 4", rc[1] == 4, str(rc))
            check("grid stdout", rc[2] == "row0=[1, 2]\n", repr(rc[2]))

        # string + string[] + escapes
        rc, err = run_harness(
            {"name": "s", "params": [{"name": "v", "type": "string[]"}],
             "return": {"type": "string"}},
            """impl Solution {
    pub fn s(v: Vec<String>) -> String {
        format!("{}|{}", v[0], v[1])
    }
}
""", '["a\\"b\\nline","c\\\\d"]', tmp)
        if rc:
            check("string escapes", rc[1] == 'a"b\nline|c\\d', repr(rc[1]))

        # TreeNode: invertTree
        rc, err = run_harness(
            {"name": "invertTree", "params": [{"name": "root", "type": "TreeNode"}],
             "return": {"type": "TreeNode"}},
            """impl Solution {
    pub fn invert_tree(root: Option<Rc<RefCell<TreeNode>>>) -> Option<Rc<RefCell<TreeNode>>> {
        match root {
            None => None,
            Some(rc) => {
                let left = rc.borrow().left.clone();
                let right = rc.borrow().right.clone();
                { let mut n = rc.borrow_mut();
                  n.left = Self::invert_tree(right.clone());
                  n.right = Self::invert_tree(left.clone()); }
                Some(rc)
            }
        }
    }
}
""", "[4,2,7,1,3,6,9]", tmp)
        if rc:
            check("invertTree ret", rc[1] == [4, 7, 2, 9, 6, 3, 1], str(rc))

        # ListNode: reverseList
        rc, err = run_harness(
            {"name": "reverseList", "params": [{"name": "head", "type": "ListNode"}],
             "return": {"type": "ListNode"}},
            """impl Solution {
    pub fn reverse_list(head: Option<Box<ListNode>>) -> Option<Box<ListNode>> {
        let mut prev = None;
        let mut curr = head;
        while let Some(mut node) = curr {
            let next = node.next.take();
            node.next = prev.take();
            prev = Some(node);
            curr = next;
        }
        prev
    }
}
""", "[1,2,3,4,5]", tmp)
        if rc:
            check("reverseList ret", rc[1] == [5, 4, 3, 2, 1], str(rc))

        # double round-trip + nan/inf -> null
        for val, expect in [("0.1", 0.1), ("1e-7", 1e-7), ("0.30000000000000004", 0.30000000000000004)]:
            rc, err = run_harness(
                {"name": "d", "params": [{"name": "x", "type": "double"}],
                 "return": {"type": "double"}},
                "impl Solution {\n    pub fn d(x: f64) -> f64 {\n        x\n    }\n}\n",
                val, tmp)
            check(f"double {val} round-trip", rc and rc[1] == expect, str(rc))
        rc, err = run_harness(
            {"name": "d", "params": [{"name": "x", "type": "double"}], "return": {"type": "double"}},
            "impl Solution {\n    pub fn d(x: f64) -> f64 {\n        1.0 / x\n    }\n}\n",
            "0", tmp)
        check("double inf -> null", rc and rc[1] is None, str(rc))

        # long
        rc, err = run_harness(
            {"name": "l", "params": [{"name": "x", "type": "long"}], "return": {"type": "long"}},
            "impl Solution {\n    pub fn l(x: i64) -> i64 {\n        x * 2\n    }\n}\n",
            "9007199254740993", tmp)
        check("long exact", rc and rc[1] == 18014398509481986, str(rc))

        # bool + char + character[][]
        rc, err = run_harness(
            {"name": "b", "params": [{"name": "x", "type": "boolean"}, {"name": "c", "type": "character"}],
             "return": {"type": "boolean"}},
            "impl Solution {\n    pub fn b(x: bool, c: char) -> bool {\n        x && c == 'x'\n    }\n}\n",
            "true\n\"x\"", tmp)
        check("bool+char", rc and rc[1] is True, str(rc))

        # &mut Vec<i32> + void + paramindex output
        rc, err = run_harness(
            {"name": "moveZeroes", "params": [{"name": "nums", "type": "integer[]"}],
             "return": {"type": "void"}, "output": {"paramindex": 0}},
            """impl Solution {
    pub fn move_zeroes(nums: &mut Vec<i32>) {
        let mut w = 0;
        for i in 0..nums.len() {
            if nums[i] != 0 { nums[w] = nums[i]; w += 1; }
        }
        for i in w..nums.len() { nums[i] = 0; }
    }
}
""", "[0,1,0,3,12]", tmp)
        check("void + &mut + paramindex", rc and rc[1] == [1, 3, 12, 0, 0], str(rc))

        # list<string> return
        rc, err = run_harness(
            {"name": "names", "params": [], "return": {"type": "list<string>"}},
            """impl Solution {
    pub fn names() -> Vec<String> {
        vec![String::from("a b"), String::from("c\\"d")]
    }
}
""", "", tmp)
        check("list<string> return", rc and rc[1] == ["a b", 'c"d'], str(rc))

        # panic: index out of bounds -> SIGABRT (abort), LC_PANIC_FILE written
        rc, err = run_harness(
            {"name": "p", "params": [{"name": "nums", "type": "integer[]"}],
             "return": {"type": "integer[]"}},
            """impl Solution {
    pub fn p(nums: Vec<i32>) -> Vec<i32> {
        let x = nums[10];
        vec![x]
    }
}
""", "[1,2,3]", tmp)
        check("panic aborts (SIGABRT/rc 134)", rc is not None and rc[0] in (-6, 134), str(rc))
        if rc:
            check("panic file written",
                  re.match(r".*h\.rs:(\d+):.*", rc[3]) is not None and "index out of bounds" in rc[3],
                  repr(rc[3]))
            m = re.match(r".*h\.rs:(\d+):", rc[3])
            if m:
                file_line = int(m.group(1))
                check("panic line in user range", LINE_OFFSET < file_line <= LINE_OFFSET + 7,
                      f"file_line={file_line}, offset={LINE_OFFSET}")

        # compile error surfaces with user-relative line
        rc, err = run_harness(
            {"name": "bad", "params": [], "return": {"type": "integer"}},
            """impl Solution {
    pub fn bad() -> i32 {
        let x: i32 = "hi";
        x
    }
}
""", "", tmp, expect_compile_fail=True)
        check("compile error returned", rc is None and "E0308" in (err or ""), (err or "")[:200])
        remapped = _remap_rust_diagnostics(err, "h.rs", LINE_OFFSET, 6)
        check("compile error user line", "--> sol.rs:3" in remapped or "sol.rs:3" in remapped, remapped)

        # borrow checker error is a compile error too
        rc, err = run_harness(
            {"name": "borrow", "params": [], "return": {"type": "integer"}},
            """impl Solution {
    pub fn borrow() -> i32 {
        let mut s = String::from("hi");
        let r1 = &s;
        let r2 = &mut s;
        (r1.len() + r2.len()) as i32
    }
}
""", "", tmp, expect_compile_fail=True)
        check("borrow error is compile error", rc is None and "E0502" in (err or ""), (err or "")[:200])


def main():
    test_naming_and_offsets()
    test_rust_diagnostic_remap()
    test_harness_types()
    print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURES")
        for name, detail in FAILURES:
            print(f"  - {name}: {detail}")
        sys.exit(1)
    print("ALL RUST HOST TESTS PASSED")


if __name__ == "__main__":
    main()
