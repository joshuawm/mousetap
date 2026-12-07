#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Resident GDB/MI debug daemon for LeetCode C++ problems.

Speaks the Unified JSON Debug Protocol over stdin/stdout (matching python/dbg_daemon.py):
  Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
  Events:   ready, stopped, evalResult, exited, error.

Keeps ONE `gdb -i=mi` process alive across multiple sessions, reloading binaries
via `-file-exec-and-symbols` and extracting clean JSON locals/evals via stl_inspect.py.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from harness_cpp import PREAMBLE, generate_harness, parse_test_case_lines


def _is_wasm_file(path: Optional[str]) -> bool:
    if not path or not os.path.isfile(path):
        return False
    try:
        with open(path, "rb") as f:
            return f.read(4) == b"\x00asm"
    except OSError:
        return False


def _find_wasi_llvm() -> Optional[Tuple[str, str]]:
    """Return (clangxx_path, ldlld_path) if WASI llvm.wasm toolchain is available."""
    env_wasm = os.environ.get("LC_LLVM_WASM")
    candidates = [
        ("/usr/local/bin/clang++", "/usr/local/bin/ld.lld"),
        ("/opt/lc-debug/clang++", "/opt/lc-debug/ld.lld"),
    ]
    for cxx, lld in candidates:
        if _is_wasm_file(cxx) and _is_wasm_file(lld):
            return cxx, lld
    if env_wasm and _is_wasm_file(env_wasm):
        # Create symlinks in /tmp for multicall argv[0] dispatch
        cxx = "/tmp/_lc_clang++"
        lld = "/tmp/_lc_ld.lld"
        for link in (cxx, lld):
            if not os.path.exists(link):
                os.symlink(env_wasm, link)
        return cxx, lld
    return None


def _detect_alpine_cxx_paths() -> Tuple[str, str, str]:
    """Return (gcc_ver, gcc_lib_dir, clang_res_dir)."""
    cxx_root = "/usr/include/c++"
    gcc_ver = ""
    if os.path.isdir(cxx_root):
        vers = sorted(os.listdir(cxx_root))
        if vers:
            gcc_ver = vers[-1]
    gcc_lib = f"/usr/lib/gcc/aarch64-alpine-linux-musl/{gcc_ver}" if gcc_ver else ""
    clang_res = ""
    for base in ("/usr/local/lib/clang", "/usr/lib/clang", "/opt/lc-debug/clang-res"):
        if os.path.isdir(base):
            if os.path.isdir(os.path.join(base, "include")):
                clang_res = base
                break
            vers = sorted(os.listdir(base))
            if vers and os.path.isdir(os.path.join(base, vers[-1], "include")):
                clang_res = os.path.join(base, vers[-1])
                break
    return gcc_ver, gcc_lib, clang_res


def _unescape_mi_cstring(raw: str) -> str:
    """Decode a GDB/MI c-string body (without surrounding quotes)."""
    out: List[str] = []
    i = 0
    n = len(raw)
    while i < n:
        c = raw[i]
        if c == "\\" and i + 1 < n:
            nxt = raw[i + 1]
            if nxt == "n":
                out.append("\n")
                i += 2
            elif nxt == "r":
                out.append("\r")
                i += 2
            elif nxt == "t":
                out.append("\t")
                i += 2
            elif nxt == '"':
                out.append('"')
                i += 2
            elif nxt == "\\":
                out.append("\\")
                i += 2
            else:
                out.append(nxt)
                i += 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def _escape_mi_arg(s: str) -> str:
    return s.replace("\\", "\\\\").replace('"', '\\"')


def _clean_func_name(raw_name: Optional[str]) -> str:
    if not raw_name:
        return ""
    name = raw_name.strip()
    paren = name.find("(")
    if paren != -1:
        name = name[:paren]
    if name.startswith("Solution::"):
        name = name[len("Solution::"):]
    return name.strip()


def _parse_stop_reason(stop_line: str) -> Tuple[str, str]:
    m_reason = re.search(r'reason="([^"]*)"', stop_line)
    reason = m_reason.group(1) if m_reason else ""
    m_sig = re.search(r'signal-name="([^"]*)"', stop_line)
    sig = m_sig.group(1) if m_sig else ""
    return reason, sig


class GdbMiSession:
    def __init__(self, init_script: str):
        self.proc = subprocess.Popen(
            [
                "gdb",
                "-q",
                "-nx",
                "-i=mi",
                "-ex", "set pagination off",
                "-ex", "set confirm off",
                "-ex", "set startup-with-shell off",
                "-ex", "set auto-solib-add off",
                "-ex", "set auto-load safe-path /",
                "-x", init_script,
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        self._drain_until_prompt()
        self.token = 1

    def _drain_until_prompt(self) -> List[str]:
        lines: List[str] = []
        assert self.proc.stdout is not None
        while True:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError("GDB exited unexpectedly during startup")
            line = line.rstrip("\r\n")
            if line.strip() == "(gdb)":
                return lines
            lines.append(line)

    def cmd(self, mi_cmd: str) -> Tuple[str, List[str]]:
        assert self.proc.stdin is not None and self.proc.stdout is not None
        tok = self.token
        self.token += 1
        self.proc.stdin.write(f"{tok}{mi_cmd}\n")
        self.proc.stdin.flush()
        out: List[str] = []
        result: Optional[str] = None
        prefix = f"{tok}^"
        while True:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError(f"GDB exited during {mi_cmd}")
            line = line.rstrip("\r\n")
            if line.strip() == "(gdb)":
                if result is not None:
                    return result, out
            elif line.startswith(prefix):
                result = line[len(str(tok)):]
            else:
                out.append(line)

    def wait_stopped(self) -> Tuple[str, List[str]]:
        assert self.proc.stdout is not None
        out: List[str] = []
        while True:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError("GDB exited while waiting for *stopped")
            line = line.rstrip("\r\n")
            out.append(line)
            if line.startswith("*stopped,"):
                return line, out

    def _extract_tagged_console_payload(self, lines: List[str], tag: str) -> Optional[str]:
        # GDB/MI console stream records look like: ~"TAG:payload\n"
        buf: List[str] = []
        for l in lines:
            if l.startswith('~"'):
                body = l[2:-1] if l.endswith('"') else l[2:]
                buf.append(_unescape_mi_cstring(body))
        full = "".join(buf)
        for ln in full.splitlines():
            if ln.startswith(tag):
                return ln[len(tag):]
        return None

    def inspect_locals(self) -> Dict[str, Any]:
        res, lines = self.cmd('-interpreter-exec console "lc-locals"')
        payload = self._extract_tagged_console_payload(lines, "LC_JSON:")
        if payload is not None:
            return json.loads(payload)
        return {"error": "LC_JSON not found", "res": res, "raw": lines}

    def eval_expr(self, expr: str) -> Tuple[bool, Any]:
        escaped = _escape_mi_arg(f"lc-eval {expr}")
        res, lines = self.cmd(f'-interpreter-exec console "{escaped}"')
        ok_payload = self._extract_tagged_console_payload(lines, "LC_EVAL:")
        if ok_payload is not None:
            return True, json.loads(ok_payload)
        err_payload = self._extract_tagged_console_payload(lines, "LC_EVAL_ERR:")
        if err_payload is not None:
            return False, json.loads(err_payload)
        return False, f"GDB eval failed: {res}"

    def kill_inferior(self) -> None:
        try:
            self.cmd('-interpreter-exec console "kill"')
        except Exception:
            pass

    def close(self) -> None:
        try:
            if self.proc.stdin is not None:
                self.proc.stdin.write("-gdb-exit\n")
                self.proc.stdin.flush()
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()


class CppDebugDaemon:
    def __init__(self, init_script: str, proto_in=sys.stdin, proto_out=sys.stdout):
        self.proto_in = proto_in
        self.proto_out = proto_out
        self.gdb = GdbMiSession(init_script)
        self.work_dir = tempfile.mkdtemp(prefix="lc_cpp_dbg_")
        self.stdout_file = os.path.join(self.work_dir, "stdout.txt")
        self.ret_file = os.path.join(self.work_dir, "ret.json")
        self.tc_file = os.path.join(self.work_dir, "testcase.txt")
        self.bin_cache: Dict[str, Tuple[str, str, int, int]] = {}
        self.daemon_quitting = False
        self.pending_start: Optional[Dict[str, Any]] = None

    def emit(self, payload: Dict[str, Any]) -> None:
        self.proto_out.write(json.dumps(payload, separators=(",", ":")) + "\n")
        self.proto_out.flush()

    def _read_stdout(self) -> str:
        try:
            with open(self.stdout_file, "r", encoding="utf-8", errors="replace") as f:
                return f.read()
        except FileNotFoundError:
            return ""

    def _read_return_value(self) -> Any:
        try:
            with open(self.ret_file, "r", encoding="utf-8") as f:
                raw = f.read().strip()
            if not raw:
                return None
            return json.loads(raw)
        except Exception:
            return None

    def _compile_source(
        self, meta: Dict[str, Any], code: str, test_case: Any
    ) -> Tuple[Optional[str], Optional[str], int, int, Optional[str]]:
        gen = generate_harness(meta, code, test_case)
        source = gen["source"]
        line_offset = gen["line_offset"]
        user_line_count = gen["user_line_count"]

        cache_key = hashlib.sha256(
            (json.dumps(meta, sort_keys=True) + "\0" + code).encode("utf-8")
        ).hexdigest()[:16]
        if cache_key in self.bin_cache:
            bin_path, src_name, lo, ulc = self.bin_cache[cache_key]
            if os.path.isfile(bin_path):
                return bin_path, src_name, lo, ulc, None

        src_name = f"sol_{cache_key}.cpp"
        src_path = os.path.join(self.work_dir, src_name)
        obj_path = os.path.join(self.work_dir, f"sol_{cache_key}.o")
        bin_path = os.path.join(self.work_dir, f"sol_{cache_key}")

        wasi_llvm = _find_wasi_llvm()
        if wasi_llvm is not None:
            clangxx, ldlld = wasi_llvm
            gcc_ver, gcc_lib, clang_res = _detect_alpine_cxx_paths()
            pch_path = os.environ.get("LC_CPP_PCH", "/opt/lc-debug/lc_preamble.hpp.pch")
            use_pch = os.path.isfile(pch_path) and source.startswith(PREAMBLE)

            if use_pch:
                with open(src_path, "w", encoding="utf-8") as f:
                    f.write(source[len(PREAMBLE):])
                line_offset = 0
            else:
                with open(src_path, "w", encoding="utf-8") as f:
                    f.write(source)

            compile_cmd = [
                clangxx, "-std=c++17", "-g", "-O0", "-c", "-fintegrated-cc1",
                "-target", "aarch64-alpine-linux-musl",
                "-fPIE",
            ]
            if clang_res:
                compile_cmd += ["-resource-dir", clang_res]
            if gcc_ver:
                compile_cmd += [
                    "-isystem", f"/usr/include/c++/{gcc_ver}",
                    "-isystem", f"/usr/include/c++/{gcc_ver}/aarch64-alpine-linux-musl",
                    "-isystem", f"/usr/include/c++/{gcc_ver}/backward",
                ]
            if clang_res:
                compile_cmd += ["-isystem", os.path.join(clang_res, "include")]
            compile_cmd += ["-isystem", "/usr/include"]
            if use_pch:
                compile_cmd += ["-include-pch", pch_path]
            compile_cmd += [src_path, "-o", obj_path]

            p1 = subprocess.run(compile_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            if p1.returncode != 0:
                err_msg = (p1.stderr or p1.stdout or "Compilation failed").strip()
                return None, None, 0, 0, f"CompileError:\n{err_msg}"

            link_cmd = [
                ldlld, "-flavor", "gnu",
                "-dynamic-linker", "/lib/ld-musl-aarch64.so.1",
                "-pie", "--eh-frame-hdr",
                "-L/usr/lib", "-L/lib",
            ]
            if gcc_lib:
                link_cmd.append(f"-L{gcc_lib}")
            link_cmd += ["/usr/lib/Scrt1.o", "/usr/lib/crti.o"]
            if gcc_lib and os.path.isfile(os.path.join(gcc_lib, "crtbeginS.o")):
                link_cmd.append(os.path.join(gcc_lib, "crtbeginS.o"))
            link_cmd += [
                obj_path,
                "-lstdc++", "-lm", "-lgcc_s", "-lgcc", "-lc", "-lgcc_s", "-lgcc",
            ]
            if gcc_lib and os.path.isfile(os.path.join(gcc_lib, "crtendS.o")):
                link_cmd.append(os.path.join(gcc_lib, "crtendS.o"))
            link_cmd += ["/usr/lib/crtn.o", "-o", bin_path]

            p2 = subprocess.run(link_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            if p2.returncode != 0:
                err_msg = (p2.stderr or p2.stdout or "Link failed").strip()
                return None, None, 0, 0, f"LinkError:\n{err_msg}"

            os.chmod(bin_path, 0o755)
            try:
                os.remove(obj_path)
            except OSError:
                pass
            self.bin_cache[cache_key] = (bin_path, src_name, line_offset, user_line_count)
            return bin_path, src_name, line_offset, user_line_count, None

        # Fallback: native g++ / clang++
        with open(src_path, "w", encoding="utf-8") as f:
            f.write(source)

        compiler = shutil.which("g++") or shutil.which("clang++")
        if not compiler:
            return None, None, 0, 0, "No C++ compiler (llvm.wasm, g++, or clang++) found"

        cmd = [compiler, "-std=c++17", "-g", "-O0", src_path, "-o", bin_path]
        if shutil.which("ld.lld"):
            cmd.insert(4, "-fuse-ld=lld")

        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if proc.returncode != 0:
            err_msg = (proc.stderr or proc.stdout or "Compilation failed").strip()
            return None, None, 0, 0, f"CompileError:\n{err_msg}"

        self.bin_cache[cache_key] = (bin_path, src_name, line_offset, user_line_count)
        return bin_path, src_name, line_offset, user_line_count, None

    def _is_user_loc(
        self,
        snap: Dict[str, Any],
        source_basename: str,
        line_offset: int,
        user_line_count: int,
    ) -> bool:
        fname = snap.get("file") or ""
        line = snap.get("line") or 0
        if not fname or not line:
            return False
        if os.path.basename(fname) != source_basename:
            return False
        return line_offset < line <= (line_offset + user_line_count)

    def run_session(self, req: Dict[str, Any]) -> None:
        meta_data = req.get("metaData")
        if isinstance(meta_data, str):
            meta = json.loads(meta_data)
        elif isinstance(meta_data, dict):
            meta = meta_data
        else:
            meta = {}

        code = req.get("code", "")
        test_case = req.get("testCase", "")
        breakpoints = req.get("breakpoints") or []

        # Fast path: allow precompiled binary + sourceFile + lineOffset
        pre_bin = req.get("binary")
        if pre_bin and os.path.isfile(pre_bin):
            bin_path = pre_bin
            src_name = os.path.basename(req.get("sourceFile") or "solution.cpp")
            if "lineOffset" in req:
                line_offset = int(req["lineOffset"])
            else:
                gen = generate_harness(meta, code, test_case) if meta else None
                line_offset = gen["line_offset"] if gen else 0
            if "userLineCount" in req:
                user_line_count = int(req["userLineCount"])
            else:
                norm = code.replace("\r\n", "\n").replace("\r", "\n")
                user_line_count = (
                    len(norm.split("\n")) - 1 if norm.endswith("\n") else len(norm.split("\n"))
                ) or 10000
        else:
            bin_path, src_name, line_offset, user_line_count, comp_err = self._compile_source(
                meta, code, test_case
            )
            if comp_err is not None or bin_path is None or src_name is None:
                self.emit(
                    {
                        "event": "exited",
                        "returnValue": None,
                        "stdout": "",
                        "error": comp_err or "Compilation failed",
                    }
                )
                return

        # Reset per-run temp files
        for p in (self.stdout_file, self.ret_file):
            try:
                os.remove(p)
            except FileNotFoundError:
                pass

        raw_tc_lines = parse_test_case_lines(test_case) if test_case else []
        if raw_tc_lines:
            with open(self.tc_file, "w", encoding="utf-8") as f:
                f.write("\n".join(raw_tc_lines) + "\n")
            self.gdb.cmd(f"-gdb-set environment LC_TESTCASE_FILE {self.tc_file}")
        else:
            self.gdb.cmd('-interpreter-exec console "unset environment LC_TESTCASE_FILE"')

        self.gdb.cmd(f"-gdb-set environment LC_STDOUT_FILE {self.stdout_file}")
        self.gdb.cmd(f"-gdb-set environment LC_RET_FILE {self.ret_file}")

        self.gdb.cmd("-break-delete")
        res, _ = self.gdb.cmd(f"-file-exec-and-symbols {bin_path}")
        if not res.startswith("^done"):
            self.emit(
                {
                    "event": "exited",
                    "returnValue": None,
                    "stdout": "",
                    "error": f"Failed to load binary: {res}",
                }
            )
            return

        for bp in breakpoints:
            if isinstance(bp, int) and 1 <= bp <= user_line_count:
                target_line = bp + line_offset
                self.gdb.cmd(f"-break-insert {src_name}:{target_line}")

        res, _ = self.gdb.cmd("-exec-run")
        if res.startswith("^error"):
            self.emit(
                {
                    "event": "exited",
                    "returnValue": None,
                    "stdout": self._read_stdout(),
                    "error": f"Failed to start program: {res}",
                }
            )
            return

        last_action = "continue"
        auto_finish_budget = 0

        while True:
            stop_line, _ = self.gdb.wait_stopped()
            reason, sig = _parse_stop_reason(stop_line)

            if reason in ("exited-normally", "exited"):
                self.emit(
                    {
                        "event": "exited",
                        "returnValue": self._read_return_value(),
                        "stdout": self._read_stdout(),
                        "error": None,
                    }
                )
                return

            if reason == "exited-signalled" or reason == "signal-received":
                self.gdb.kill_inferior()
                self.emit(
                    {
                        "event": "exited",
                        "returnValue": None,
                        "stdout": self._read_stdout(),
                        "error": f"Signal {sig or reason}",
                    }
                )
                return

            snap = self.gdb.inspect_locals()
            if not self._is_user_loc(snap, src_name, line_offset, user_line_count):
                fname = snap.get("file") or ""
                # If we stepped into a system/STL header, finish back out to user code.
                if (
                    last_action in ("stepInto", "stepOver", "stepOut")
                    and os.path.basename(fname) != src_name
                    and auto_finish_budget > 0
                ):
                    auto_finish_budget -= 1
                    res, _ = self.gdb.cmd("-exec-finish")
                    if res.startswith("^error"):
                        self.gdb.cmd("-exec-continue")
                    continue
                # Otherwise we left user code (e.g. returned to main/epilogue): run to exit.
                last_action = "continue"
                self.gdb.cmd("-exec-continue")
                continue

            user_line = int(snap["line"]) - line_offset
            self.emit(
                {
                    "event": "stopped",
                    "line": user_line,
                    "function": _clean_func_name(snap.get("func")),
                    "locals": snap.get("locals") or {},
                    "stdout": self._read_stdout(),
                }
            )

            # Wait for next debugger command while paused
            while True:
                raw = self.proto_in.readline()
                if not raw:
                    self.daemon_quitting = True
                    self.gdb.kill_inferior()
                    return
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    msg = json.loads(raw)
                except Exception as e:
                    self.emit({"event": "error", "message": f"Invalid JSON: {e}"})
                    continue

                cmd = msg.get("cmd")
                if cmd == "continue":
                    last_action = "continue"
                    auto_finish_budget = 0
                    self.gdb.cmd("-exec-continue")
                    break
                elif cmd == "setBreakpoints":
                    bps = msg.get("breakpoints") or []
                    self.gdb.cmd("-break-delete")
                    for bp in bps:
                        if isinstance(bp, int) and 1 <= bp <= user_line_count:
                            self.gdb.cmd(f"-break-insert {src_name}:{bp + line_offset}")
                elif cmd == "stepOver":
                    last_action = "stepOver"
                    auto_finish_budget = 4
                    self.gdb.cmd("-exec-next")
                    break
                elif cmd == "stepInto":
                    last_action = "stepInto"
                    auto_finish_budget = 8
                    self.gdb.cmd("-exec-step")
                    break
                elif cmd == "stepOut":
                    last_action = "stepOut"
                    auto_finish_budget = 4
                    self.gdb.cmd("-exec-finish")
                    break
                elif cmd == "eval":
                    expr = msg.get("expr", "")
                    ok, val = self.gdb.eval_expr(expr)
                    if ok:
                        self.emit({"event": "evalResult", "result": val})
                    else:
                        self.emit({"event": "evalResult", "error": str(val)})
                elif cmd == "quit":
                    self.daemon_quitting = True
                    self.gdb.kill_inferior()
                    return
                elif cmd == "start":
                    self.pending_start = msg
                    self.gdb.kill_inferior()
                    return
                else:
                    self.emit({"event": "error", "message": f"Unknown command while paused: {cmd}"})

    def serve(self) -> None:
        self.emit({"event": "ready"})
        while not self.daemon_quitting:
            if self.pending_start is not None:
                msg = self.pending_start
                self.pending_start = None
            else:
                raw = self.proto_in.readline()
                if not raw:
                    break
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    msg = json.loads(raw)
                except Exception as e:
                    self.emit({"event": "error", "message": f"Invalid JSON: {e}"})
                    continue

            cmd = msg.get("cmd")
            if cmd == "start":
                try:
                    self.run_session(msg)
                except Exception as e:
                    self.emit(
                        {
                            "event": "exited",
                            "returnValue": None,
                            "stdout": self._read_stdout(),
                            "error": f"{type(e).__name__}: {e}",
                        }
                    )
            elif cmd == "quit":
                break
            else:
                self.emit({"event": "error", "message": f"Unknown command: {cmd}"})

    def close(self) -> None:
        self.gdb.close()
        shutil.rmtree(self.work_dir, ignore_errors=True)


def main() -> None:
    init_script = os.path.join(SCRIPT_DIR, "stl_inspect.py")
    if len(sys.argv) >= 2 and sys.argv[1] != "--init-script":
        init_script = sys.argv[1]
    elif len(sys.argv) >= 3 and sys.argv[1] == "--init-script":
        init_script = sys.argv[2]

    daemon = CppDebugDaemon(init_script)
    try:
        daemon.serve()
    finally:
        daemon.close()


if __name__ == "__main__":
    main()
