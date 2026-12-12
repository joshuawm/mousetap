#!/usr/bin/env python3
"""Run compat/plan_cases.json through a resident debug daemon on the host.

Every case with code for --lang is sent as a `start` with its call plan
(built by src/protocol/problem_spec.js via compat/plan_cli.mjs); the exited
returnValue must equal expect.value. With --bp-design, the MinStack case is
also run with a breakpoint inside push() to check that design-class methods
are treated as user code (one stop per push call).

  python3 compat/daemon_plan_sweep.py --lang java -- java -cp /tmp/jbuild LcJavaDaemon
"""
import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def build_plans(cases):
    payload = json.dumps([{"metaData": c["metaData"], "testCase": c["testCase"]} for c in cases])
    res = subprocess.run(["node", str(ROOT / "compat" / "plan_cli.mjs")], input=payload,
                         capture_output=True, text=True, check=True)
    return json.loads(res.stdout)


class Daemon:
    def __init__(self, cmd, cwd):
        self.p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, cwd=cwd)

    def send(self, obj):
        self.p.stdin.write(json.dumps(obj) + "\n")
        self.p.stdin.flush()

    def recv(self):
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise RuntimeError("daemon closed stdout")
            if line.startswith("{"):
                return json.loads(line)

    def until(self, *events):
        while True:
            ev = self.recv()
            if ev.get("event") in events:
                return ev

    def close(self):
        try:
            self.send({"cmd": "quit"})
            self.p.wait(timeout=10)
        except Exception:
            self.p.kill()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lang", required=True, help="key under case.code (python, cpp, java ...)")
    ap.add_argument("--language", help="value for start.language (default: --lang)")
    ap.add_argument("--cwd", default=str(ROOT))
    ap.add_argument("--bp-line", type=int, default=0,
                    help="user line inside MinStack.push for the design breakpoint check")
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    a = ap.parse_args()
    cmd = a.cmd[1:] if a.cmd[:1] == ["--"] else a.cmd
    data = json.loads((ROOT / "compat" / "plan_cases.json").read_text(encoding="utf-8"))
    cases = [c for c in data["cases"] if (c.get("code") or {}).get(a.lang)]
    plans = build_plans(cases)
    d = Daemon(cmd, a.cwd)
    d.until("ready")
    failed = 0

    def start(c, plan, bps=()):
        d.send({"cmd": "start", "language": a.language or a.lang, "metaData": c["metaData"],
                "code": c["code"][a.lang], "testCase": c["testCase"], "breakpoints": list(bps), "plan": plan})

    try:
        for c, out in zip(cases, plans):
            t0 = time.monotonic()
            start(c, out["plan"])
            ev = d.until("exited", "stopped")
            ok = ev.get("event") == "exited" and not ev.get("error") and ev.get("returnValue") == c["expect"]["value"]
            failed += not ok
            detail = "" if ok else f"  got {json.dumps(ev)[:300]}"
            print(f"[{'PASS' if ok else 'FAIL'}] {c['name']:<26} {(time.monotonic() - t0) * 1000:7.0f} ms{detail}", flush=True)
        if a.bp_line:
            i = next(i for i, c in enumerate(cases) if c["name"] == "design_min_stack")
            start(cases[i], plans[i]["plan"], [a.bp_line])
            stops = []
            while True:
                ev = d.until("stopped", "exited")
                if ev["event"] == "exited":
                    break
                stops.append(ev.get("line"))
                d.send({"cmd": "continue"})
            ok = stops == [a.bp_line] * 3 and ev.get("returnValue") == cases[i]["expect"]["value"]
            failed += not ok
            print(f"[{'PASS' if ok else 'FAIL'}] design breakpoint in push()   stops={stops} ret={ev.get('returnValue')} err={ev.get('error')}")
    finally:
        d.close()
    total = len(cases) + (1 if a.bp_line else 0)
    print(f"{total - failed}/{total} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
