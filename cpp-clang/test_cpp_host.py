#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Host-side unit tests for the C++ LeetCode debug backend.

Covers what runs without gdb/unkernel:
  - harness generation + native g++ compile + execution (testCase parsing and
    return serialization for every supported type, incl. double round-trip and
    nan/inf -> null);
  - the compile-diagnostic remapper (g++/clang style outputs);
  - MI escaping / c-string unescaping / stop-record extraction helpers.

Run:  python3 test_cpp_host.py
"""
import json
import os
import subprocess
import sys
import tempfile
from unittest.mock import patch

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

import gdb_daemon  # noqa: E402
from gdb_daemon import (  # noqa: E402
    _escape_mi_arg,
    _extract_stopped,
    _format_signal_error,
    _parse_user_crash_frame,
    _remap_compile_diagnostics,
    _unescape_mi_cstring,
)
from harness_cpp import generate_harness, generate_plan_harness, LINE_OFFSET, PREAMBLE  # noqa: E402

ROOT = os.path.dirname(SCRIPT_DIR)
PLAN_CLI = os.path.join(ROOT, "compat", "plan_cli.mjs")
PLAN_CASES = os.path.join(ROOT, "compat", "plan_cases.json")
# When set, run_harness builds a call plan (src/protocol/problem_spec.js) and
# uses generate_plan_harness instead of the legacy metaData generator.
USE_PLAN = False


def build_plan(meta, test_case):
    r = subprocess.run(["node", PLAN_CLI], input=json.dumps([{"metaData": meta, "testCase": test_case}]),
                       capture_output=True, text=True, check=True)
    out = json.loads(r.stdout)[0]
    if "plan" not in out:
        raise AssertionError(f"planner rejected: {out}")
    return out["plan"]

GXX = next((c for c in ("/data/.memoh/deps/bin/g++", "/usr/bin/g++", "g++")
            if os.path.isfile(c) or c == "g++"), None)

FAILURES: list = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok  {name}")
    else:
        print(f" FAIL {name}: {detail}")
        FAILURES.append((name, detail))


# ---------------------------------------------------------------------------
# 1. Diagnostic remapper
# ---------------------------------------------------------------------------

def test_missing_return():
    meta = {"name": "longestPalindrome", "params": [{"name": "s", "type": "string"}],
            "return": {"type": "string"}}
    code = """class Solution {
public:
    string longestPalindrome(string s) {
        int aa = 12;
        int v=12;
    }
};"""
    with tempfile.TemporaryDirectory() as work_dir, \
            patch.object(gdb_daemon, "GdbMiSession"), \
            patch.object(gdb_daemon.tempfile, "mkdtemp", return_value=work_dir), \
            patch.object(gdb_daemon, "_find_wasi_llvm", return_value=None):
        daemon = gdb_daemon.CppDebugDaemon("")
        *_, error = daemon._compile_source_cpp(meta, code, '"aba"')
        check("missing return reported at closing brace",
              error and error.startswith("CompileError:") and ":6:" in error
              and "return-type" in error, error)


def test_diagnostic_remap():
    print("\n== diagnostic remapper ==")
    src = "sol_abcdef0123456789.cpp"
    # line_offset for the full-source (non-PCH) mode
    off = LINE_OFFSET  # 46 (preamble lines); user line N -> file line N+off
    user_count = 9

    gxx_out = (
        f"sol_abcdef0123456789.cpp: In member function 'int Solution::f()':\n"
        f"{src}:{off + 4}:17: error: expected ';' before 'return'\n"
        f"   {off + 4} |         int x = 1\n"
        f"      |                 ^\n"
        f"      |                 ;\n"
        f"{src}:{off + 6}:9: warning: unused variable 'y' [-Wunused-variable]\n"
        f"   {off + 6} |         int y = 2;\n"
        f"      |         ^\n"
        f"{src}:{off + 200}:5: error: 'nosuchthing' was not declared in this scope\n"
        f"{src}:{off + 201}:1: error: expected '}}' at end of input\n"
    )
    remapped = _remap_compile_diagnostics(gxx_out, src, off, user_count)
    # user line 4 == file line off+4
    check("user error line remapped", "sol.cpp:4:17" in remapped, remapped)
    check("user warning line remapped", "sol.cpp:6:9: warning" in remapped, remapped)
    check("code-echo lines kept for user diag", "int x = 1" in remapped, remapped)
    check("harness error relabeled", "[harness]" in remapped, remapped)
    check("no harness absolute lines", f"{src}:{off + 200}" not in remapped, remapped)
    check("max 3 errors surfaced", remapped.count("error:") == 3, remapped)

    # error cap
    many = "".join(f"{src}:{off + 1}:{i}: error: e{i}\n" for i in range(1, 21))
    remapped2 = _remap_compile_diagnostics(many, src, off, user_count)
    check("error cap applied", remapped2.count("error:") == 8 and "showing first 8" in remapped2, remapped2)

    # PCH mode: line_offset == 0, file contains user code from line 1, then
    # harness epilogue.  An error in the epilogue must be relabeled.
    pch_out = (
        f"{src}:2:12: error: expected ';' before 'return'\n"
        f"    2 |         int x = 1\n"
        f"      |            ^\n"
        f"{src}:60:22: error: 'foo' was not declared in this scope\n"
    )
    remapped3 = _remap_compile_diagnostics(pch_out, src, 0, 9)
    check("PCH: user line preserved", "sol.cpp:2:12" in remapped3, remapped3)
    check("PCH: epilogue relabeled", "[harness]" in remapped3, remapped3)
    check("PCH: caret dropped for harness", "foo' was not" in remapped3 and "'foo' was not declared" in remapped3, remapped3)

    # clang-style output with include traces and notes
    clang_out = (
        f"In file included from {src}:{off + 1}:\n"
        f"/usr/include/c++/13/bits/stl_vector.h:1990:24: error: no match for 'operator=='\n"
        f"{src}:{off + 3}:30: note: in expansion of macro 'X'\n"
        f"{src}:{off + 4}:5: error: use of undeclared identifier 'q'\n"
    )
    remapped4 = _remap_compile_diagnostics(clang_out, src, off, user_count)
    check("clang error remapped", "sol.cpp:4:5: error: use of undeclared identifier 'q'" in remapped4, remapped4)
    check("foreign file line kept", "/usr/include/c++/13/bits/stl_vector.h" in remapped4, remapped4)
    check("note in user code kept", "sol.cpp:3:30: note: in expansion of macro 'X'" in remapped4, remapped4)


# ---------------------------------------------------------------------------
# 2. MI helpers
# ---------------------------------------------------------------------------

def test_mi_helpers():
    print("\n== MI helpers ==")
    check("escape basic", _escape_mi_arg('a"b\\c') == 'a\\"b\\\\c', _escape_mi_arg('a"b\\c'))
    check("escape newline", _escape_mi_arg("x\ny\tz") == "x\\ny\\tz", _escape_mi_arg("x\ny\tz"))
    check("escape ctrl chars", _escape_mi_arg("a\x01b") == "a\\001b", _escape_mi_arg("a\x01b"))
    check(
        "roundtrip escape/unescape",
        _unescape_mi_cstring(_escape_mi_arg('he said "hi"\nnew\ttab \\ end')) == 'he said "hi"\nnew\ttab \\ end',
    )
    check(
        "unescape nested tuple line",
        _unescape_mi_cstring('st={x="1",y=\"a\\\\\"b\"},arr=[1,2]') == 'st={x="1",y="a\\"b"},arr=[1,2]',
        _unescape_mi_cstring('st={x="1",y=\"a\\\\\"b\"},arr=[1,2]'),
    )
    check(
        "extract stopped from aux",
        _extract_stopped(['~"run\\n"', '*stopped,reason="breakpoint-hit"', '(gdb)'])
        == '*stopped,reason="breakpoint-hit"',
    )
    check("extract stopped none", _extract_stopped(['^done']) is None)


# ---------------------------------------------------------------------------
# 3. Harness: host compile + run per type
# ---------------------------------------------------------------------------

def run_harness(meta, code, test_case, tmp, plan=None):
    if plan is None and USE_PLAN:
        plan = build_plan(meta, test_case)
    gen = generate_plan_harness(plan, code) if plan else generate_harness(meta, code, test_case)
    lines = plan["inputLines"] if plan else gdb_daemon.parse_test_case_lines(test_case)
    src = os.path.join(tmp, "h.cpp")
    with open(src, "w") as f:
        f.write(gen["source"])
    binp = os.path.join(tmp, "h.bin")
    r = subprocess.run([GXX, "-std=c++17", "-g", "-O0", src, "-o", binp],
                       capture_output=True, text=True)
    if r.returncode != 0:
        return None, r.stderr
    ret_file = os.path.join(tmp, "ret.json")
    out_file = os.path.join(tmp, "out.txt")
    env = dict(os.environ)
    env["LC_RET_FILE"] = ret_file
    env["LC_STDOUT_FILE"] = out_file
    tc = os.path.join(tmp, "tc.txt")
    with open(tc, "w") as f:
        f.write("\n".join(lines) + "\n")
    env["LC_TESTCASE_FILE"] = tc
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
    return (p.returncode, ret, out), None


def test_harness_types():
    if GXX is None:
        print("\n== harness types == SKIPPED (no g++)")
        return
    print("\n== harness types (g++ compile + run) ==")
    with tempfile.TemporaryDirectory() as tmp:
        # vector<vector<int>> + int
        rc, err = run_harness(
            {"name": "f", "params": [{"name": "m", "type": "integer[][]"},
                                     {"name": "t", "type": "integer"}],
             "return": {"type": "integer"}},
            "class Solution {\npublic:\n    int f(vector<vector<int>>& m, int t) {\n"
            "        cout << m[1][1] << endl;\n        return m[0][0] + t;\n    }\n};\n",
            "[[1,2],[3,4]]\n10", tmp)
        check("vector<vector<int>> runs", rc and rc[0] == 0, str(err))
        if rc:
            check("vector<vector<int>> parsed", rc[1] == 11, str(rc))
            check("stdout captured", rc[2] == "4\n", repr(rc[2]))

        # vector<string> with escapes
        rc, err = run_harness(
            {"name": "f", "params": [{"name": "v", "type": "string[]"}],
             "return": {"type": "string"}},
            'class Solution {\npublic:\n    string f(vector<string>& v) {\n'
            '        return v[0] + "|" + v[1];\n    }\n};\n',
            '["a\\"b\\nline","c\\\\d"]', tmp)
        check("vector<string> runs", rc and rc[0] == 0, str(err))
        if rc:
            check("string escapes parsed", rc[1] == 'a"b\nline|c\\d', repr(rc[1]))

        # plain string with escapes
        rc, err = run_harness(
            {"name": "f", "params": [{"name": "s", "type": "string"}],
             "return": {"type": "integer"}},
            "class Solution {\npublic:\n    int f(string s) {\n        return s.size();\n    }\n};\n",
            '"tab\\there\\nand more"', tmp)
        if rc:
            check("string \\t \\n escapes", rc[1] == 17, str(rc))

        # TreeNode*
        rc, err = run_harness(
            {"name": "f", "params": [{"name": "r", "type": "TreeNode"}],
             "return": {"type": "integer"}},
            "class Solution {\npublic:\n    int f(TreeNode* r) {\n        return r->left->val;\n    }\n};\n",
            "[1,2,3,null,5]", tmp)
        check("TreeNode* runs", rc and rc[0] == 0, str(err))
        if rc:
            check("TreeNode* parsed", rc[1] == 2, str(rc))

        # ListNode*
        rc, err = run_harness(
            {"name": "f", "params": [{"name": "h", "type": "ListNode"}],
             "return": {"type": "integer"}},
            "class Solution {\npublic:\n    int f(ListNode* h) {\n        int s = 0;\n"
            "        for (auto* p = h; p; p = p->next) s += p->val;\n        return s;\n    }\n};\n",
            "[1,2,3]", tmp)
        if rc:
            check("ListNode* parsed", rc[1] == 6, str(rc))

        # double: shortest round-trip + nan/inf -> null
        for val, expect in [
            ("0.1", 0.1),
            ("1e-7", 1e-7),
            ("3.141592653589793", 3.141592653589793),
            ("0.30000000000000004", 0.30000000000000004),
        ]:
            rc, err = run_harness(
                {"name": "f", "params": [{"name": "x", "type": "double"}],
                 "return": {"type": "double"}},
                "class Solution {\npublic:\n    double f(double x) {\n        return x;\n    }\n};\n",
                val, tmp)
            check(f"double {val} round-trip", rc and rc[1] == expect, str(rc))

        rc, err = run_harness(
            {"name": "f", "params": [{"name": "x", "type": "double"}],
             "return": {"type": "double"}},
            "class Solution {\npublic:\n    double f(double x) {\n"
            "        return 0.0 / x * x;  // 0/0 = nan\n    }\n};\n",
            "0", tmp)
        check("double nan -> null", rc and rc[1] is None, str(rc))

        rc, err = run_harness(
            {"name": "f", "params": [{"name": "x", "type": "double"}],
             "return": {"type": "double"}},
            "class Solution {\npublic:\n    double f(double x) {\n        return 1.0 / x;\n    }\n};\n",
            "0", tmp)
        check("double inf -> null", rc and rc[1] is None, str(rc))

        # long long
        rc, err = run_harness(
            {"name": "f", "params": [{"name": "x", "type": "long"}],
             "return": {"type": "long"}},
            "class Solution {\npublic:\n    long long f(long long x) {\n        return x * 2;\n    }\n};\n",
            "9007199254740993", tmp)
        check("long long exact", rc and rc[1] == 18014398509481986, str(rc))

        # bool + char
        rc, err = run_harness(
            {"name": "f", "params": [{"name": "b", "type": "boolean"},
                                     {"name": "c", "type": "character"}],
             "return": {"type": "boolean"}},
            "class Solution {\npublic:\n    bool f(bool b, char c) {\n        return b && c == 'x';\n    }\n};\n",
            "true\n\"x\"", tmp)
        check("bool+char", rc and rc[1] is True, str(rc))

        # void return with paramindex output
        rc, err = run_harness(
            {"name": "f", "params": [{"name": "v", "type": "integer[]"}],
             "return": {"type": "void"},
             "output": {"paramindex": 0}},
            "class Solution {\npublic:\n    void f(vector<int>& v) {\n"
            "        for (auto& x : v) x *= 2;\n    }\n};\n",
            "[1,2,3]", tmp)
        check("void + paramindex output", rc and rc[1] == [2, 4, 6], str(rc))

        # return vector<string>
        rc, err = run_harness(
            {"name": "f", "params": [], "return": {"type": "string[]"}},
            'class Solution {\npublic:\n    vector<string> f() {\n'
            '        return {"a b", "c\\"d"};\n    }\n};\n',
            "", tmp)
        check("return vector<string>", rc and rc[1] == ["a b", 'c"d'], str(rc))

        # stdout before return
        rc, err = run_harness(
            {"name": "f", "params": [], "return": {"type": "integer"}},
            "class Solution {\npublic:\n    int f() {\n        cout << \"hi\" << endl;\n        return 7;\n    }\n};\n",
            "", tmp)
        check("stdout via LC_STDOUT_FILE", rc and rc[2] == "hi\n", str(rc))

        # cout of a char pointer-ish value: m[1][1] is 4 in [[1,2],[3,4]]
        rc, err = run_harness(
            {"name": "f", "params": [{"name": "m", "type": "integer[][]"},
                                     {"name": "t", "type": "integer"}],
             "return": {"type": "integer"}},
            "class Solution {\npublic:\n    int f(vector<vector<int>>& m, int t) {\n"
            "        cout << m[1][0] << endl;\n        return m[0][0] + t;\n    }\n};\n",
            "[[1,2],[3,4]]\n10", tmp)
        check("stdout content", rc and rc[2] == "3\n" and rc[1] == 11, str(rc))


# ---------------------------------------------------------------------------
# 4. Harness structure: line offsets
# ---------------------------------------------------------------------------

def test_line_offsets():
    print("\n== line offsets ==")
    code = "class Solution {\npublic:\n    int f() {\n        return 1;\n    }\n};\n"
    gen = generate_harness({"name": "f", "params": [], "return": {"type": "integer"}},
                           code, "")
    src_lines = gen["source"].split("\n")
    # user line 1 lands at file index LINE_OFFSET (file line LINE_OFFSET+1);
    # user line 4 ("return 1;") at file line LINE_OFFSET+4
    check("preamble count matches LINE_OFFSET", PREAMBLE.count("\n") == LINE_OFFSET)
    check("user line 1 lands at offset",
          src_lines[LINE_OFFSET].strip() == "class Solution {",
          repr(src_lines[LINE_OFFSET:LINE_OFFSET + 2]))
    check("user line 4 lands at offset",
          src_lines[LINE_OFFSET + 3].strip() == "return 1;",
          repr(src_lines[LINE_OFFSET:LINE_OFFSET + 5]))
    check("user_line_count", gen["user_line_count"] == 6, str(gen["user_line_count"]))
    # CRLF normalization
    gen2 = generate_harness({"name": "f", "params": [], "return": {"type": "integer"}},
                            code.replace("\n", "\r\n"), "")
    check("CRLF normalized", gen2["user_line_count"] == 6 and
          src_lines[LINE_OFFSET] in gen2["source"], "")


def test_shared_plan_cases():
    """compat/plan_cases.json cases with C++ code (design problems, Node shapes)."""
    if GXX is None:
        print("\n== shared plan cases == SKIPPED (no g++)")
        return
    print("\n== shared plan cases (call plan, g++ compile + run) ==")
    with open(PLAN_CASES, encoding="utf-8") as f:
        cases = [c for c in json.load(f)["cases"] if (c.get("code") or {}).get("cpp")]
    with tempfile.TemporaryDirectory() as tmp:
        for c in cases:
            plan = build_plan(c["metaData"], c["testCase"])
            rc, err = run_harness(c["metaData"], c["code"]["cpp"], c["testCase"], tmp, plan=plan)
            check(f"{c['name']} compiles", rc is not None, str(err)[:400])
            if rc:
                check(f"{c['name']} result", rc[0] == 0 and rc[1] == c["expect"]["value"], str(rc))


def test_plan_line_numbers():
    """A Node definition inserted before user code must not shift user lines."""
    print("\n== plan line numbers ==")
    with open(PLAN_CASES, encoding="utf-8") as f:
        c = next(x for x in json.load(f)["cases"] if x["name"] == "nary_max_depth")
    gen = generate_plan_harness(build_plan(c["metaData"], c["testCase"]), c["code"]["cpp"])
    lines = gen["source"].split("\n")
    idx = lines.index("class Solution {")
    check("#line directive precedes user code", lines[idx - 1] == f"#line {LINE_OFFSET + 1}", lines[idx - 1])
    pch = gen["source_with_pch"].split("\n")
    check("pch source #line 1", pch[pch.index("class Solution {") - 1] == "#line 1", "")


def test_crash_diagnostics():
    print("\n== crash diagnostics ==")
    src = "sol_abcdef0123456789.cpp"
    frames_pch = (
        '^done,stack=['
        'frame={level="0",addr="0x1",func="__restore_sigs",file="./arch/aarch64/syscall_arch.h",line="48"},'
        'frame={level="1",addr="0x2",func="raise",file="src/signal/raise.c",line="11"},'
        'frame={level="2",addr="0x3",func="abort",file="src/exit/abort.c",line="11"},'
        'frame={level="3",addr="0x4",func="std::__glibcxx_assert_fail"},'
        'frame={level="4",addr="0x5",func="std::vector<int, std::allocator<int> >::operator[]",file="/usr/include/c++/15.2.0/bits/stl_vector.h",line="1282"},'
        f'frame={{level="5",addr="0x6",func="Solution::solve(std::vector<int, std::allocator<int> > const&, int)",file="/tmp/d/{src}",line="10"}},'
        f'frame={{level="6",addr="0x7",func="Solution::canPartition(std::vector<int>&)",file="/tmp/d/{src}",line="20"}},'
        f'frame={{level="7",addr="0x8",func="main",file="/tmp/d/{src}",line="34"}}'
        ']'
    )
    ul, fn = _parse_user_crash_frame(frames_pch, src, 0, 22)
    check("PCH crash frame line", ul == 10, str(ul))
    check("PCH crash frame func", fn == "Solution::solve", repr(fn))

    frames_full = (
        '^done,stack=['
        'frame={level="0",addr="0x1",func="abort"},'
        'frame={level="1",addr="0x2",func="std::vector<int>::at",file="/usr/include/c++/15.2.0/bits/stl_vector.h",line="1194"},'
        f'frame={{level="2",addr="0x3",func="Solution::solve(int)",fullname="/tmp/d/{src}",line="{LINE_OFFSET + 10}"}},'
        f'frame={{level="3",addr="0x4",func="main",file="/tmp/d/{src}",line="{LINE_OFFSET + 40}"}}'
        ']'
    )
    ul2, fn2 = _parse_user_crash_frame(frames_full, src, LINE_OFFSET, 22)
    check("non-PCH crash frame line", ul2 == 10, str(ul2))
    check("non-PCH crash frame func", fn2 == "Solution::solve", repr(fn2))

    # Skipping main when only main is present
    frames_main_only = f'^done,stack=[frame={{level="0",func="main",file="{src}",line="5"}}]'
    ul3, fn3 = _parse_user_crash_frame(frames_main_only, src, 0, 22)
    check("main skipped", ul3 is None and fn3 == "", repr((ul3, fn3)))

    # Formatting cases
    assert_stderr = (
        "/usr/include/c++/15.2.0/bits/stl_vector.h:1282: "
        "const_reference std::vector<int>::operator[](size_type) const "
        "[_Tp = int, _Alloc = std::allocator<int>]: "
        "Assertion '__n < this->size()' failed.\n"
    )
    msg_assert = _format_signal_error("SIGABRT", "signal-received", 10, "Solution::solve", assert_stderr)
    check(
        "libstdc++ assertion formatted",
        "Signal SIGABRT at line 10 (Solution::solve)" in msg_assert
        and "Assertion '__n < this->size()' failed." in msg_assert
        and "/usr/include/c++" not in msg_assert,
        repr(msg_assert),
    )

    exc_stderr = (
        "terminate called after throwing an instance of 'std::out_of_range'\n"
        "  what():  vector::_M_range_check: __n (which is 100) >= this->size() (which is 4)\n"
    )
    msg_exc = _format_signal_error("SIGABRT", "signal-received", 4, "Solution::canPartition", exc_stderr)
    check(
        "uncaught exception formatted",
        msg_exc.startswith("Signal SIGABRT at line 4 (Solution::canPartition)\n")
        and "std::out_of_range" in msg_exc
        and "what():" in msg_exc,
        repr(msg_exc),
    )

    msg_line_only = _format_signal_error("SIGSEGV", "signal-received", 7, "Solution::f", "")
    check("empty stderr + user line", msg_line_only == "Signal SIGSEGV at line 7 (Solution::f)", repr(msg_line_only))

    msg_plain = _format_signal_error("SIGABRT", "signal-received", None, "", "")
    check("empty stderr + no user line", msg_plain == "Signal SIGABRT", repr(msg_plain))

    if GXX is not None:
        meta = {"name": "f", "params": [{"name": "x", "type": "integer"}], "return": {"type": "integer"}}
        code = (
            "class Solution {\npublic:\n    int f(int x) {\n"
            '        cout << "out:" << x << endl;\n'
            '        cerr << "err:" << x << endl;\n'
            "        return x + 1;\n    }\n};\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            tc_p = os.path.join(tmp, "tc.txt")
            with open(tc_p, "w", encoding="utf-8") as f:
                f.write("41\n")
            for label, plan in [("legacy", None), ("plan", build_plan(meta, "41"))]:
                gen = generate_plan_harness(plan, code) if plan else generate_harness(meta, code, "41")
                src_p = os.path.join(tmp, f"{label}.cpp")
                bin_p = os.path.join(tmp, f"{label}.bin")
                out_p = os.path.join(tmp, f"{label}.out")
                err_p = os.path.join(tmp, f"{label}.err")
                with open(src_p, "w", encoding="utf-8") as f:
                    f.write(gen["source"])
                cr = subprocess.run([GXX, "-std=c++17", "-g", "-O0", src_p, "-o", bin_p], capture_output=True, text=True)
                check(f"{label} LC_STDERR_FILE compiles", cr.returncode == 0, cr.stderr)
                if cr.returncode == 0:
                    env = dict(
                        os.environ,
                        LC_STDOUT_FILE=out_p,
                        LC_STDERR_FILE=err_p,
                        LC_RET_FILE=os.path.join(tmp, f"{label}.ret"),
                        LC_TESTCASE_FILE=tc_p,
                    )
                    rr = subprocess.run([bin_p], capture_output=True, text=True, env=env, timeout=15)
                    check(f"{label} exits 0", rr.returncode == 0, str(rr.returncode))
                    out_txt = open(out_p, encoding="utf-8").read() if os.path.isfile(out_p) else ""
                    err_txt = open(err_p, encoding="utf-8").read() if os.path.isfile(err_p) else ""
                    check(f"{label} stdout isolated", out_txt == "out:41\n", repr(out_txt))
                    check(f"{label} stderr captured", err_txt == "err:41\n", repr(err_txt))


def main():
    global USE_PLAN
    test_diagnostic_remap()
    test_missing_return()
    test_mi_helpers()
    test_line_offsets()
    test_crash_diagnostics()
    test_harness_types()
    # Same function-problem cases through the call-plan generator.
    USE_PLAN = True
    print("\n(call-plan generator)", end="")
    test_harness_types()
    USE_PLAN = False
    test_plan_line_numbers()
    test_shared_plan_cases()
    print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURES")
        for name, detail in FAILURES:
            print(f"  - {name}: {detail}")
        sys.exit(1)
    print("ALL HOST TESTS PASSED")


if __name__ == "__main__":
    main()
