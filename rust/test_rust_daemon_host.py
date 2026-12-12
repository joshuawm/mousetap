#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Host-side end-to-end test of the Rust gdb_daemon (no unkernel).

Speaks the Unified JSON Debug Protocol to gdb_daemon.py --lang rust over a
pipe, compiling with the host rustc.  Exercises: breakpoints, stepping,
eval, locals shapes, compile-error line remapping, panic user line,
infinite-loop time limit, start-while-running, quit-while-running.

Run:  python3 test_rust_daemon_host.py    (needs gdb + host rustc)
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
CPP_DIR = os.path.abspath(os.path.join(SCRIPT_DIR, "..", "cpp-clang"))
sys.path.insert(0, CPP_DIR)

GDB_OK = subprocess.run(["which", "gdb"], capture_output=True).returncode == 0
RUSTC_OK = subprocess.run(["which", "rustc"], capture_output=True).returncode == 0

FAILURES: list = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok  {name}")
    else:
        print(f" FAIL {name}: {detail}")
        FAILURES.append((name, detail))


class Client:
    def __init__(self, proc):
        self.proc = proc
        self.buf = b""

    def send(self, obj):
        self.proc.stdin.write((json.dumps(obj) + "\n").encode())
        self.proc.stdin.flush()

    def recv(self, timeout=120):
        deadline = time.time() + timeout
        while b"\n" not in self.buf:
            if time.time() > deadline:
                raise TimeoutError("daemon response timeout")
            fd = self.proc.stdout.fileno()
            import select

            r, _, _ = select.select([fd], [], [], 0.5)
            if not r:
                continue
            chunk = os.read(fd, 65536)
            if not chunk:
                raise EOFError("daemon died")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line.decode())


def start_daemon(env_extra=None):
    env = dict(os.environ, LC_DEBUG_LANG="rust", LC_CPP_TIME_LIMIT="8")
    if env_extra:
        env.update(env_extra)
    return subprocess.Popen(
        [sys.executable, "-u", os.path.join(CPP_DIR, "gdb_daemon.py"), "--lang", "rust"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
    )


TWO_SUM_META = {"name": "twoSum",
                "params": [{"name": "nums", "type": "integer[]"}, {"name": "target", "type": "integer"}],
                "return": {"type": "integer[]"}}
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

INVERT_META = {"name": "invertTree", "params": [{"name": "root", "type": "TreeNode"}],
               "return": {"type": "TreeNode"}}
INVERT_CODE = """impl Solution {
    pub fn invert_tree(root: Option<Rc<RefCell<TreeNode>>>) -> Option<Rc<RefCell<TreeNode>>> {
        match root {
            None => None,
            Some(rc) => {
                let left = rc.borrow().left.clone();
                let right = rc.borrow().right.clone();
                {
                    let mut n = rc.borrow_mut();
                    n.left = Self::invert_tree(right.clone());
                    n.right = Self::invert_tree(left.clone());
                }
                Some(rc)
            }
        }
    }
}
"""

PANIC_META = {"name": "panicIndex", "params": [{"name": "nums", "type": "integer[]"}],
              "return": {"type": "integer[]"}}
PANIC_CODE = """impl Solution {
    pub fn panic_index(nums: Vec<i32>) -> Vec<i32> {
        let x = nums[10];
        vec![x]
    }
}
"""

LOOP_META = {"name": "spin", "params": [], "return": {"type": "void"}}
LOOP_CODE = """impl Solution {
    pub fn spin() -> () {
        let mut i: u64 = 0;
        loop {
            i += 1;
        }
    }
}
"""


def main():
    if not (GDB_OK and RUSTC_OK):
        print("SKIPPED: gdb and host rustc are required")
        return
    daemon = start_daemon()
    client = Client(daemon)
    try:
        ready = client.recv(60)
        check("ready", ready.get("event") == "ready", str(ready))

        # --- Test 1: twoSum breakpoint + locals + eval + step + continue ---
        # BP on line 8 (`map.insert(...)`) hits on every loop iteration.
        print("\n== twoSum: BP + locals + eval + stepOver + continue ==")
        t0 = time.time()
        client.send({"cmd": "start", "metaData": TWO_SUM_META, "code": TWO_SUM_CODE,
                     "testCase": "[2,7,11,15]\n9", "breakpoints": [8]})
        ev = client.recv(180)
        dt = time.time() - t0
        print(f"  ({dt:.1f}s) {json.dumps(ev)[:200]}")
        check("stop1 event", ev.get("event") == "stopped", str(ev)[:300])
        if ev.get("event") == "stopped":
            check("stop1 line 9 (BP@8 resolves to next code line)", ev.get("line") == 9, str(ev))
            check("stop1 func", ev.get("function") == "two_sum", str(ev.get("function")))
            check("stop1 locals nums", ev["locals"].get("nums") == [2, 7, 11, 15], str(ev["locals"])[:200])
            check("stop1 locals map i=0", ev["locals"].get("map") == {}, str(ev["locals"])[:200])
            check("stop1 locals i=0", ev["locals"].get("i") == 0, str(ev["locals"])[:120])
            check("stop1 locals target", ev["locals"].get("target") == 9, str(ev["locals"])[:120])

            client.send({"cmd": "eval", "expr": "target - num"})
            ev2 = client.recv(60)
            check("eval", ev2.get("event") == "evalResult" and ev2.get("result") == 7, str(ev2)[:200])

            client.send({"cmd": "stepOver"})
            ev3 = client.recv(120)
            check("stepOver stops", ev3.get("event") == "stopped", str(ev3)[:200])
            if ev3.get("event") == "stopped":
                check("stepOver line 5 (loop head, i=1)", ev3.get("line") == 5 and ev3["locals"].get("i") == 1,
                      str(ev3)[:200])

            # i=1 finds the answer and returns: no further BP hits.
            client.send({"cmd": "continue"})
            ev5 = client.recv(120)
            check("exited [0,1]", ev5.get("event") == "exited" and ev5.get("returnValue") == [0, 1],
                  str(ev5)[:250])

        # --- Test 2: invertTree TreeNode locals + eval ---
        print("\n== invertTree: TreeNode locals + eval ==")
        client.send({"cmd": "start", "metaData": INVERT_META, "code": INVERT_CODE,
                     "testCase": "[4,2,7,1,3,6,9]", "breakpoints": [7]})
        ev = client.recv(180)
        print(f"  {json.dumps(ev)[:220]}")
        check("invert stop", ev.get("event") == "stopped" and ev.get("line") == 7, str(ev)[:250])
        if ev.get("event") == "stopped":
            check("invert root shape",
                  ev["locals"].get("root") == {"$type": "TreeNode", "val": 4, "tree": [4, 2, 7, 1, 3, 6, 9]},
                  json.dumps(ev["locals"])[:300])
            client.send({"cmd": "eval", "expr": "rc"})
            ev2 = client.recv(60)
            check("eval rc tree", ev2.get("event") == "evalResult" and
                  ev2.get("result", {}).get("$type") == "TreeNode", str(ev2)[:250])
            # step into recursion, then finish
            for _ in range(40):
                client.send({"cmd": "continue"})
                evn = client.recv(180)
                if evn.get("event") == "exited":
                    break
            check("invert exited [4,7,2,9,6,3,1]",
                  evn.get("event") == "exited" and evn.get("returnValue") == [4, 7, 2, 9, 6, 3, 1],
                  str(evn)[:250])

        # --- Test 3: compile error with user line ---
        print("\n== compile error remap ==")
        client.send({"cmd": "start", "metaData": TWO_SUM_META, "code": """impl Solution {
    pub fn two_sum(nums: Vec<i32>, target: i32) -> Vec<i32> {
        let x: i32 = "hi";
        vec![]
    }
}
""", "testCase": "", "breakpoints": []})
        ev = client.recv(180)
        print(f"  {json.dumps(ev)[:300]}")
        check("compile error event", ev.get("event") == "exited" and "CompileError" in (ev.get("error") or ""),
              str(ev)[:300])
        check("compile error user line", ev.get("line") == 3, f"line={ev.get('line')}")
        check("no internal filename leak", "sol_" not in (ev.get("error") or ""), str(ev.get("error"))[:200])

        # --- Test 4: borrow-check error is a compile error ---
        client.send({"cmd": "start", "metaData": {"name": "b", "params": [], "return": {"type": "integer"}},
                     "code": """impl Solution {
    pub fn b() -> i32 {
        let mut s = String::from("hi");
        let r1 = &s;
        let r2 = &mut s;
        (r1.len() + r2.len()) as i32
    }
}
""", "testCase": "", "breakpoints": []})
        ev = client.recv(180)
        check("borrow error", ev.get("event") == "exited" and "CompileError" in (ev.get("error") or "")
              and "E0502" in (ev.get("error") or ""), str(ev)[:300])
        check("borrow error user line", ev.get("line") == 5, f"line={ev.get('line')}")

        # --- Test 5: panic reports user line ---
        print("\n== panic user line ==")
        client.send({"cmd": "start", "metaData": PANIC_META, "code": PANIC_CODE,
                     "testCase": "[1,2,3]", "breakpoints": []})
        ev = client.recv(180)
        print(f"  {json.dumps(ev)[:250]}")
        check("panic exited", ev.get("event") == "exited", str(ev)[:250])
        check("panic user line 3", ev.get("line") == 3, f"line={ev.get('line')}")
        check("panic message", "panicked" in (ev.get("error") or "") and "index out of bounds" in (ev.get("error") or ""),
              str(ev.get("error"))[:200])

        # --- Test 6: infinite loop + quit ---
        print("\n== infinite loop + quit ==")
        client.send({"cmd": "start", "metaData": LOOP_META, "code": LOOP_CODE,
                     "testCase": "", "breakpoints": []})
        time.sleep(2.0)
        client.send({"cmd": "quit"})
        t0 = time.time()
        daemon.stdin.close()
        rc = daemon.wait(timeout=60)
        check("quit ends daemon", rc == 0, f"rc={rc} stderr={daemon.stderr.read()[:300] if daemon.poll() is not None else ''}")
        print(f"  quit took {time.time() - t0:.1f}s")

        # --- Test 7: time limit turns infinite loop into TLE ---
        print("\n== running time limit ==")
        daemon2 = start_daemon()
        client2 = Client(daemon2)
        try:
            ready2 = client2.recv(60)
            check("ready2", ready2.get("event") == "ready", str(ready2))
            client2.send({"cmd": "start", "metaData": LOOP_META, "code": LOOP_CODE,
                          "testCase": "", "breakpoints": []})
            ev = client2.recv(120)
            check("TLE", ev.get("event") == "exited" and "Time limit" in (ev.get("error") or ""),
                  str(ev)[:250])
            # daemon still alive afterwards
            client2.send({"cmd": "start", "metaData": {"name": "f", "params": [], "return": {"type": "integer"}},
                          "code": "impl Solution {\n    pub fn f() -> i32 {\n        42\n    }\n}\n",
                          "testCase": "", "breakpoints": []})
            ev2 = client2.recv(120)
            check("daemon alive after TLE", ev2.get("event") == "exited" and ev2.get("returnValue") == 42,
                  str(ev2)[:200])
        finally:
            client2.send({"cmd": "quit"})
            try:
                daemon2.stdin.close()
                daemon2.wait(timeout=30)
            except Exception:
                daemon2.kill()

        # --- Test 8: start while running interrupts ---
        print("\n== start-while-running ==")
        daemon3 = start_daemon()
        client3 = Client(daemon3)
        try:
            client3.recv(60)
            client3.send({"cmd": "start", "metaData": LOOP_META, "code": LOOP_CODE,
                          "testCase": "", "breakpoints": []})
            time.sleep(1.5)
            client3.send({"cmd": "start", "metaData": {"name": "f", "params": [], "return": {"type": "integer"}},
                          "code": "impl Solution {\n    pub fn f() -> i32 {\n        7\n    }\n}\n",
                          "testCase": "", "breakpoints": []})
            ev = client3.recv(180)
            check("restart after interrupt", ev.get("event") == "exited" and ev.get("returnValue") == 7,
                  str(ev)[:250])
        finally:
            client3.send({"cmd": "quit"})
            try:
                daemon3.stdin.close()
                daemon3.wait(timeout=30)
            except Exception:
                daemon3.kill()
    finally:
        if daemon.poll() is None:
            try:
                client.send({"cmd": "quit"})
                daemon.stdin.close()
                daemon.wait(timeout=20)
            except Exception:
                daemon.kill()

    print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURES")
        for name, detail in FAILURES:
            print(f"  - {name}: {detail}")
        sys.exit(1)
    print("ALL RUST DAEMON HOST TESTS PASSED")


if __name__ == "__main__":
    main()
