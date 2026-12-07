#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Resident GDB/MI debug daemon for LeetCode C++ problems.

Speaks the Unified JSON Debug Protocol over stdin/stdout (matching python/dbg_daemon.py):
  Commands: start, continue, stepOver, stepInto, stepOut, eval, quit,
            setBreakpoints (while paused or running).
  Events:   ready, stopped, evalResult, exited, error.

Keeps ONE `gdb -i=mi` process alive across multiple sessions, reloading binaries
via `-file-exec-and-symbols` and extracting clean JSON locals/evals via stl_inspect.py.

The daemon runs each debug session on a worker thread so the stdin command
stream keeps being served while the inferior runs: `quit`/`start` interrupt and
kill the running program, `setBreakpoints` is queued for the next stop, and a
wall-clock running-time limit (LC_CPP_TIME_LIMIT, default 60 s) turns infinite
loops into a "Time limit exceeded" exit.
"""

import hashlib
import json
import os
import queue
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from harness_cpp import PREAMBLE, generate_harness, parse_test_case_lines

DEFAULT_TIME_LIMIT = float(os.environ.get("LC_CPP_TIME_LIMIT") or 60)
COMPILE_TIMEOUT = 300.0      # hard cap for one clang/g++ invocation
STOP_WAIT_TIMEOUT = 45.0     # cap on waiting for *stopped after an -exec-* command
FINISH_OUT_TIMEOUT = 90.0   # wall-clock budget for unwinding out of non-user frames
MAX_DIAG_ERRORS = 8          # first N compile errors shown to the user
MAX_FINISH_OUT = 1000        # safety cap on -exec-finish unwinding out of non-user frames
KILL_TIMEOUT = 5.0


class _TimeLimitExceeded(Exception):
    """Raised when the inferior exceeded its running-time budget."""


# ---------------------------------------------------------------------------
# Compiler diagnostic remapping
# ---------------------------------------------------------------------------

_SOL_LOC_RE = re.compile(
    r"^(?P<path>(?:[^\s:]*[\\/])?sol_[0-9a-f]{16}\.cpp):(?P<line>\d+)(?::(?P<col>\d+))?(?P<rest>.*)$"
)
_SEV_RE = re.compile(r"\b(fatal error|error|warning|note)\b:")


def _remap_compile_diagnostics(
    raw: str,
    src_name: str,
    line_offset: int,
    user_line_count: int,
    max_errors: int = MAX_DIAG_ERRORS,
) -> str:
    """Rewrite compiler diagnostics from harness-absolute to user-relative lines.

    Locations in the generated sol_<hash>.cpp are rewritten to sol.cpp:<user
    line>:<col>.  Diagnostics that point into the generated preamble/epilogue
    (harness code) are relabeled as "[harness] ..." and their caret/code-echo
    lines are dropped.  At most `max_errors` errors are shown.
    """
    out: List[str] = []
    dropping = False  # currently skipping the body of a harness-internal diagnostic
    errors_shown = 0
    truncated = False

    for ln in raw.splitlines():
        m = _SOL_LOC_RE.match(ln)
        if m and m.group("path").endswith(src_name):
            fline = int(m.group("line"))
            col = m.group("col")
            rest = m.group("rest")  # like ": error: expected ';' ..." (or "")
            uline = fline - line_offset
            m_sev = _SEV_RE.search(rest)
            severity = m_sev.group(1) if m_sev else ""

            if 1 <= uline <= user_line_count:
                if severity == "error" and errors_shown >= max_errors:
                    truncated = True
                    break
                if severity == "error":
                    errors_shown += 1
                dropping = False
                loc = f"sol.cpp:{uline}" + (f":{col}" if col else "")
                out.append(loc + rest)
            else:
                if severity == "error" and errors_shown >= max_errors:
                    truncated = True
                    break
                if severity == "error":
                    errors_shown += 1
                dropping = True
                msg = rest.lstrip(": ").strip() or "diagnostic in generated code"
                out.append(f"[harness] {msg}")
            continue

        if dropping:
            # Skip caret/visualisation and code-echo lines belonging to the
            # dropped harness-internal diagnostic; resume at a blank line, a
            # new location line, or an include-trace line.
            if (
                ln.strip() == ""
                or _SOL_LOC_RE.match(ln)
                or ln.startswith("In file included from")
                or _SEV_RE.search(ln)
            ):
                dropping = False
            else:
                continue
        out.append(ln)

    if truncated:
        out.append(f"... (showing first {max_errors} errors)")
    return "\n".join(out).strip()


# ---------------------------------------------------------------------------
# MI helpers
# ---------------------------------------------------------------------------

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
    """Escape a string for use inside a quoted GDB/MI / CLI command argument."""
    out: List[str] = []
    for ch in s:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif ord(ch) < 0x20 or ord(ch) == 0x7F:
            out.append("\\%03o" % ord(ch))
        else:
            out.append(ch)
    return "".join(out)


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


def _extract_stopped(lines: List[str]) -> Optional[str]:
    """Return the first *stopped record from a command's auxiliary output
    (present when MI async mode is off and an -exec-* command blocked until
    the inferior stopped), if any."""
    for l in lines:
        if l.startswith("*stopped"):
            return l
    return None


def _is_user_func_name(func: str) -> bool:
    """True when a frame's function is user code (Solution method or harness
    main), not an inlined STL/libc helper.  gdb reports inlined frames with
    the *inlinee's* name, e.g. 'std::vector<int, std::allocator<int>
    >::vector()', even though the address sits inside the caller."""
    if not func:
        return False
    # User Solution methods (possibly with namespace qualifiers).
    if "Solution::" in func:
        return True
    # Harness main (strip lambdas/blocks: 'main' but not 'operator::main'-like).
    return func == "main" or func.startswith("main(")


class GdbMiSession:
    """A `gdb -i=mi` process with manual (select-based) line buffering.

    Manual buffering is required so that wait_stopped() can poll an abort flag
    and running-time limit while the inferior runs (select() cannot be mixed
    with a buffered reader).  MI async mode is enabled when supported, so
    -exec-continue/-exec-next return immediately and *stopped records arrive
    asynchronously.
    """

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
        )
        self.mi_async = False
        self._buf = b""
        self._limit_check = None  # callable → bool, set per session by the daemon
        self._drain_until_prompt()
        self.token = 1
        try:
            res, _ = self.cmd("-gdb-set mi-async on")
            self.mi_async = res.startswith("^done")
        except Exception:
            self.mi_async = False
        # Do not step into system/STL code (stepInto must stay in user code).
        # -gfi (file globs) covers out-of-line header code; -rfu (function
        # regex) covers *inlined* STL functions, which gdb attributes to the
        # includer's file (sol.cpp) and which -gfi alone does not skip.
        for skip_cmd in (
            "skip -gfi /usr/include/*",
            "skip -gfi /usr/local/lib/clang/*/include/*",
            "skip -rfu ^std::",
            "skip -rfu ^__gnu_cxx::",
            "skip -rfu ^__cxxabiv1::",
        ):
            try:
                self.cmd(f'-interpreter-exec console "{skip_cmd}"')
            except Exception:
                pass

    # -- low-level reading ---------------------------------------------------

    def _readline(self, timeout: float, abort_check=None, deadline: Optional[float] = None):
        """Read one MI line.

        Returns "abort" if abort_check() fires, or "limit" if the session's
        running-time budget is exhausted (the inferior keeps running — the
        caller decides whether to interrupt).  With `deadline` (monotonic
        time), returns None once it passes.  Raises on EOF/GDB death.
        """
        assert self.proc.stdout is not None
        fd = self.proc.stdout.fileno()
        while b"\n" not in self._buf:
            if abort_check is not None and abort_check():
                return "abort"
            if self._limit_check is not None and self._limit_check():
                return "limit"
            if deadline is not None and time.monotonic() >= deadline:
                return None
            try:
                r, _, _ = select.select([fd], [], [], timeout)
            except (OSError, ValueError):
                raise RuntimeError("GDB stdout closed")
            if not r:
                continue
            chunk = os.read(fd, 65536)
            if not chunk:
                raise RuntimeError("GDB exited unexpectedly")
            self._buf += chunk
        raw, self._buf = self._buf.split(b"\n", 1)
        return raw.decode("utf-8", "replace").rstrip("\r")

    def _drain_until_prompt(self, tolerant: bool = False, deadline: Optional[float] = None) -> List[str]:
        lines: List[str] = []
        while True:
            try:
                line = self._readline(5.0, deadline=deadline)
            except RuntimeError:
                if tolerant:
                    return lines
                raise
            if line is None or line == "abort" or line == "limit":
                return lines
            if line.strip() == "(gdb)":
                return lines
            lines.append(line)

    # -- MI commands ----------------------------------------------------------

    def cmd(self, mi_cmd: str, timeout: float = 120.0) -> Tuple[str, List[str]]:
        assert self.proc.stdin is not None
        tok = self.token
        self.token += 1
        try:
            self.proc.stdin.write(f"{tok}{mi_cmd}\n".encode("utf-8"))
            self.proc.stdin.flush()
        except (BrokenPipeError, ValueError):
            raise RuntimeError(f"GDB stdin closed during {mi_cmd}")
        prefix = f"{tok}^"
        out: List[str] = []
        result: Optional[str] = None
        deadline = time.monotonic() + timeout
        while True:
            line = self._readline(30.0, deadline=deadline)
            if line == "limit":
                # Sync MI: a blocking -exec-* command must be unblocked by
                # interrupting the inferior; GDB then emits *stopped plus the
                # token result.  Abort is handled via SIGINT from the serve
                # thread (see CppDebugDaemon._request_abort).
                try:
                    os.kill(self.proc.pid, signal.SIGINT)
                except OSError:
                    pass
                continue
            if line is None:
                if result is not None:
                    return result, out
                raise RuntimeError(f"GDB timed out after {timeout:g}s during {mi_cmd}")
            if line.strip() == "(gdb)":
                if result is not None:
                    return result, out
            elif line.startswith(prefix):
                result = line[len(str(tok)):]
            else:
                out.append(line)

    def wait_stopped(self, timeout: float = 0.25, abort_check=None, deadline: Optional[float] = None):
        """Wait for the next *stopped record.

        Returns the record line, or a status string while the inferior is
        still running:
          - "abort": abort_check() reported a daemon-level abort (quit/start);
          - "limit": the session's running-time budget is exhausted;
          - "timeout": `deadline` (monotonic time) passed with no stop record.
        In all three cases the inferior is still running and the caller
        decides whether to interrupt/kill it (the caller thread owns GDB).
        """
        while True:
            line = self._readline(timeout, abort_check=abort_check, deadline=deadline)
            if isinstance(line, str) and line == "abort":
                return "abort"
            if isinstance(line, str) and line == "limit":
                return "limit"
            if line is None:
                if deadline is not None and time.monotonic() >= deadline:
                    return "timeout"
                return "abort"
            if line.startswith("*stopped"):
                return line

    # -- inspection -----------------------------------------------------------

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
        res, lines = self.cmd('-interpreter-exec console "lc-locals"', timeout=60.0)
        payload = self._extract_tagged_console_payload(lines, "LC_JSON:")
        if payload is not None:
            try:
                return json.loads(payload)
            except Exception as e:
                return {"error": f"LC_JSON parse failed: {e}", "raw": payload[:2000]}
        return {"error": "LC_JSON not found", "res": res, "raw": lines}

    def stack_frame_loc(self) -> Dict[str, Any]:
        """Cheap current-frame location via MI (no python pretty-printing).

        Returns {"file": ..., "line": ..., "func": ...} with whatever gdb
        reports; empty strings when unavailable.  Used to route non-user
        frames BEFORE running the (potentially slow) lc-locals inspection.
        """
        try:
            res, _ = self.cmd("-stack-info-frame", timeout=30.0)
        except Exception as e:
            return {"file": "", "line": 0, "func": "", "error": str(e)}
        if not res.startswith("^done"):
            return {"file": "", "line": 0, "func": "", "error": res}

        def _field(name: str) -> str:
            m = re.search(rf'{name}="((?:[^"\\]|\\.)*)"', res)
            return _unescape_mi_cstring(m.group(1)) if m else ""

        try:
            line = int(_field("line"))
        except ValueError:
            line = 0
        return {"file": _field("file"), "line": line, "func": _field("func")}

    def mi_locals_basic(self, loc: Dict[str, Any]) -> Dict[str, Any]:
        """Plain-MI locals (no gdb python): -stack-list-variables --simple-values.

        Scalars come back as values; aggregates as name={...} type only.  A
        fallback used when the lc-locals python helper wedges.
        """
        res, _ = self.cmd("-stack-list-variables --simple-values", timeout=30.0)
        if not res.startswith("^done"):
            raise RuntimeError(f"-stack-list-variables failed: {res}")
        locals_out: Dict[str, Any] = {}
        # tuples like: {name="i",value="0"}, {name="v",type="std::vector<...>"}
        for m in re.finditer(r'\{name="((?:[^"\\]|\\.)*)"([^}]*)\}', res):
            name = _unescape_mi_cstring(m.group(1))
            rest = m.group(2)
            mv = re.search(r'value="((?:[^"\\]|\\.)*)"', rest)
            if mv:
                locals_out[name] = _unescape_mi_cstring(mv.group(1))
            else:
                mt = re.search(r'type="((?:[^"\\]|\\.)*)"', rest)
                locals_out[name] = f"<{mt.group(1)}>" if mt else "<unavailable>"
        return {
            "func": loc.get("func"),
            "file": loc.get("file"),
            "line": loc.get("line"),
            "printers": False,
            "locals": locals_out,
        }

    def eval_expr(self, expr: str) -> Tuple[bool, Any]:
        escaped = _escape_mi_arg(f"lc-eval {expr}")
        res, lines = self.cmd(f'-interpreter-exec console "{escaped}"', timeout=60.0)
        ok_payload = self._extract_tagged_console_payload(lines, "LC_EVAL:")
        if ok_payload is not None:
            try:
                return True, json.loads(ok_payload)
            except Exception as e:
                return False, f"LC_EVAL parse failed: {e}"
        err_payload = self._extract_tagged_console_payload(lines, "LC_EVAL_ERR:")
        if err_payload is not None:
            try:
                return False, json.loads(err_payload)
            except Exception:
                return False, err_payload
        return False, f"GDB eval failed: {res}"

    # -- inferior lifecycle ----------------------------------------------------

    def interrupt(self) -> Optional[str]:
        """Stop a running inferior.  Returns the *stopped record if it was
        captured from -exec-interrupt's output (async MI), else None (the
        caller must then wait for it)."""
        if self.mi_async:
            try:
                res, aux = self.cmd("-exec-interrupt")
                if res.startswith("^error"):
                    return None
                return _extract_stopped(aux)
            except Exception:
                return None
        try:
            os.kill(self.proc.pid, signal.SIGINT)
        except OSError:
            pass
        return None

    def kill_inferior(self) -> None:
        """Interrupt (if running) and kill the inferior, draining async records."""
        try:
            stopped = self.interrupt()
            if stopped is None:
                # Consume the *stopped produced by the interrupt (if any).
                self._readline(3.0, deadline=time.monotonic() + 3.0)
        except Exception:
            pass
        for kill_cmd in ("-target-kill", '-interpreter-exec console "kill"'):
            try:
                res, _ = self.cmd(kill_cmd, timeout=10.0)
                if not res.startswith("^error"):
                    break
            except Exception:
                pass
        try:
            self._drain_until_prompt(tolerant=True, deadline=time.monotonic() + 10.0)
        except Exception:
            pass

    def close(self) -> None:
        try:
            if self.proc.stdin is not None:
                self.proc.stdin.write(b"-gdb-exit\n")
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
        self.emit_lock = threading.Lock()

        # Session state shared between serve() (stdin reader) and the worker
        # thread that owns GDB while a session is active.
        self._run_thread: Optional[threading.Thread] = None
        self._abort_event = threading.Event()      # stop/kill current session quietly
        self._resume_queue: "queue.SimpleQueue" = queue.SimpleQueue()  # paused commands
        self._compile_proc_lock = threading.Lock()
        self._paused = False
        self._inferior_running = False
        self._compile_proc: Optional[subprocess.Popen] = None
        self._queued_breakpoints: Optional[List[int]] = None
        self._pending_stop: Optional[str] = None   # sync-MI stop captured from cmd aux output
        self._time_limit = DEFAULT_TIME_LIMIT
        self._t_running_since: Optional[float] = None
        self._t_running_total = 0.0

    # -- protocol output -------------------------------------------------------

    def emit(self, payload: Dict[str, Any]) -> None:
        with self.emit_lock:
            self.proto_out.write(json.dumps(payload, separators=(",", ":")) + "\n")
            self.proto_out.flush()

    # -- run-time accounting ----------------------------------------------------

    def _mark_running(self) -> None:
        self._t_running_since = time.monotonic()
        self._inferior_running = True
        # Arm the running-time check for MI reads.  This measures the wall
        # clock of the current unbounded run/continue — bounded step commands
        # run far below the limit, and per-command re-arming keeps gdb's own
        # processing time (large on an emulated guest) from accumulating into
        # a false "Time limit exceeded".
        self.gdb._limit_check = self._limit_exceeded

    def _mark_stopped(self) -> None:
        if self._t_running_since is not None:
            self._t_running_total += time.monotonic() - self._t_running_since
            self._t_running_since = None
        self._inferior_running = False
        self.gdb._limit_check = None

    def _running_time(self) -> float:
        # Wall clock of the current unbounded run/continue segment only (each
        # -exec-* command re-arms _t_running_since), so slow gdb step
        # processing between stops cannot accumulate into a false limit.
        if self._t_running_since is not None:
            return time.monotonic() - self._t_running_since
        return 0.0

    def _limit_exceeded(self) -> bool:
        return self._running_time() >= self._time_limit

    def _abort_requested(self) -> bool:
        return self._abort_event.is_set() or self.daemon_quitting

    # -- temp files --------------------------------------------------------------

    def _read_stdout(self) -> str:
        try:
            with open(self.stdout_file, "r", encoding="utf-8", errors="replace") as f:
                return f.read()
        except FileNotFoundError:
            return ""

    def _read_return_value(self) -> Tuple[Any, Optional[str]]:
        """Returns (value, error).  Parse failures surface as errors, not None."""
        try:
            with open(self.ret_file, "r", encoding="utf-8") as f:
                raw = f.read().strip()
        except FileNotFoundError:
            return None, "Return value file was not written by the harness"
        except OSError as e:
            return None, f"Cannot read return value file: {e}"
        if not raw:
            return None, "Return value file is empty"
        try:
            return json.loads(raw), None
        except Exception as e:
            return None, f"Invalid return value JSON ({e}): {raw[:200]!r}"

    # -- compilation ---------------------------------------------------------------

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
                # The preamble comes from the PCH, so the compiled file holds
                # user code at line 1 (line_offset 0) followed by the harness
                # epilogue/main.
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

            try:
                p1 = subprocess.Popen(compile_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                with self._compile_proc_lock:
                    self._compile_proc = p1
                try:
                    c_out, c_err = p1.communicate(timeout=COMPILE_TIMEOUT)
                except subprocess.TimeoutExpired:
                    p1.kill()
                    c_out, c_err = p1.communicate()
                    return None, None, 0, 0, f"CompileError:\nclang timed out after {COMPILE_TIMEOUT}s"
            finally:
                with self._compile_proc_lock:
                    self._compile_proc = None
            if self._abort_requested():
                return None, None, 0, 0, None  # aborted mid-compile: no event
            if p1.returncode != 0:
                err_msg = (c_err or c_out or "Compilation failed").strip()
                err_msg = _remap_compile_diagnostics(err_msg, src_name, line_offset, user_line_count)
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

        try:
            p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            with self._compile_proc_lock:
                self._compile_proc = p
            try:
                n_out, n_err = p.communicate(timeout=COMPILE_TIMEOUT)
            except subprocess.TimeoutExpired:
                p.kill()
                n_out, n_err = p.communicate()
                return None, None, 0, 0, f"CompileError:\n{compiler} timed out after {COMPILE_TIMEOUT}s"
        finally:
            with self._compile_proc_lock:
                self._compile_proc = None
        if self._abort_requested():
            return None, None, 0, 0, None  # aborted mid-compile: no event
        if p.returncode != 0:
            err_msg = (n_err or n_out or "Compilation failed").strip()
            err_msg = _remap_compile_diagnostics(err_msg, src_name, line_offset, user_line_count)
            return None, None, 0, 0, f"CompileError:\n{err_msg}"

        self.bin_cache[cache_key] = (bin_path, src_name, line_offset, user_line_count)
        return bin_path, src_name, line_offset, user_line_count, None

    # -- locations & breakpoints ---------------------------------------------------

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

    def _insert_breakpoint(self, src_name: str, target_line: int, max_line: int) -> bool:
        """Insert a breakpoint; if the line has no code, walk forward within the
        user range to the next line that does.  Returns True if placed."""
        res, _ = self.gdb.cmd(f"-break-insert {src_name}:{target_line}")
        if res.startswith("^done"):
            return True
        for line in range(target_line + 1, max_line + 1):
            res, _ = self.gdb.cmd(f"-break-insert {src_name}:{line}")
            if res.startswith("^done"):
                return True
        return False

    def _apply_breakpoints(self, bps: List[int], src_name: str, line_offset: int, user_line_count: int) -> None:
        self.gdb.cmd("-break-delete")
        max_line = line_offset + user_line_count
        for bp in bps:
            if isinstance(bp, int) and 1 <= bp <= user_line_count:
                self._insert_breakpoint(src_name, bp + line_offset, max_line)

    # -- session worker ---------------------------------------------------------

    def _quiet_kill(self) -> None:
        """Abort cleanup: kill the inferior and drain async output. No events."""
        try:
            self.gdb.kill_inferior()
        except Exception:
            pass
        self._mark_stopped()

    def _wait_resume(self) -> Optional[Tuple[str, Dict[str, Any]]]:
        """Wait (paused) for the next user command.  None → abort requested."""
        self._paused = True
        try:
            while True:
                if self._abort_requested():
                    return None
                try:
                    return self._resume_queue.get(timeout=0.2)
                except queue.Empty:
                    continue
        finally:
            self._paused = False

    def _interrupt_for_limit(self) -> None:
        """Time limit fired: interrupt+kill inferior and drain GDB output."""
        try:
            stopped = self.gdb.interrupt()
            if stopped is None:
                # Consume the *stopped produced by the interrupt (if any).
                self._readline_drain(3.0)
        except Exception:
            pass
        try:
            self.gdb.kill_inferior()
        except Exception:
            pass

    def _readline_drain(self, timeout: float) -> None:
        try:
            self.gdb._readline(timeout)
        except Exception:
            pass

    def _run_session(self, req: Dict[str, Any]) -> None:
        try:
            self._run_session_inner(req)
        except _TimeLimitExceeded:
            self.emit(
                {
                    "event": "exited",
                    "returnValue": None,
                    "stdout": self._read_stdout(),
                    "error": f"Time limit exceeded ({self._time_limit:g}s running)",
                }
            )
        except Exception as e:
            self.emit(
                {
                    "event": "exited",
                    "returnValue": None,
                    "stdout": self._read_stdout(),
                    "error": f"{type(e).__name__}: {e}",
                }
            )
        finally:
            # Never leave an inferior running across sessions (a timed-out or
            # failed command may have lost track of it).
            if self._inferior_running:
                try:
                    self.gdb.kill_inferior()
                except Exception:
                    pass
            self._mark_stopped()
            self._paused = False
            self._inferior_running = False

    def _run_session_inner(self, req: Dict[str, Any]) -> None:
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
            if self._abort_requested():
                return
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

        self._t_running_total = 0.0
        self._t_running_since = None
        self._limit_fired = False
        self._pending_stop = None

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

        self._apply_breakpoints(breakpoints, src_name, line_offset, user_line_count)

        self._mark_running()
        res, aux = self.gdb.cmd("-exec-run")
        if res.startswith("^error"):
            self._mark_stopped()
            self.emit(
                {
                    "event": "exited",
                    "returnValue": None,
                    "stdout": self._read_stdout(),
                    "error": f"Failed to start program: {res}",
                }
            )
            return
        if not self.gdb.mi_async:
            # Sync MI: -exec-run blocked until the first stop (breakpoint hit or
            # exit); the record arrived in the aux output.
            st = _extract_stopped(aux)
            if st is not None:
                self._pending_stop = st

        finish_out_count = 0
        finish_deadline = 0.0
        stop_deadline = time.monotonic() + STOP_WAIT_TIMEOUT

        while True:
            # In sync-MI mode an -exec-* command may have captured the *stopped
            # record in its aux output already.
            if self._pending_stop is not None:
                stop_line, self._pending_stop = self._pending_stop, None
            else:
                wait_res = self.gdb.wait_stopped(
                    0.25, abort_check=self._abort_requested, deadline=stop_deadline
                )
                if wait_res == "timeout":
                    # A step/continue was accepted but no *stopped record ever
                    # arrived (lost stop): surface as an error, not a hang.
                    self._quiet_kill()
                    self.emit(
                        {
                            "event": "exited",
                            "returnValue": None,
                            "stdout": self._read_stdout(),
                            "error": (
                                f"Debugger stopped responding: no stop record within "
                                f"{STOP_WAIT_TIMEOUT:g}s (gdb wedge, likely deep STL code)"
                            ),
                        }
                    )
                    return
                if wait_res == "abort":
                    # start/quit requested while the program ran: clean up quietly.
                    self._quiet_kill()
                    return
                if wait_res == "limit":
                    # Running-time budget exhausted while the inferior ran on:
                    # interrupt it and treat the resulting stop as the limit.
                    self._interrupt_for_limit()
                    stop_line = self.gdb.wait_stopped(0.25, abort_check=self._abort_requested)
                    if isinstance(stop_line, str):
                        self._quiet_kill()
                        return
                    self._mark_stopped()
                    reason, sig = _parse_stop_reason(stop_line)
                    if reason in ("exited-normally", "exited"):
                        ret_val, ret_err = self._read_return_value()
                        self.emit(
                            {
                                "event": "exited",
                                "returnValue": ret_val,
                                "stdout": self._read_stdout(),
                                "error": ret_err,
                            }
                        )
                        return
                    raise _TimeLimitExceeded()
                stop_line = wait_res
            self._mark_stopped()
            # Reset the lost-stop watchdog: we are driving gdb again.
            stop_deadline = time.monotonic() + STOP_WAIT_TIMEOUT

            if self._limit_exceeded():
                self._interrupt_for_limit()
                raise _TimeLimitExceeded()

            reason, sig = _parse_stop_reason(stop_line)

            if reason in ("exited-normally", "exited"):
                ret_val, ret_err = self._read_return_value()
                self.emit(
                    {
                        "event": "exited",
                        "returnValue": ret_val,
                        "stdout": self._read_stdout(),
                        "error": ret_err,
                    }
                )
                return

            if reason in ("exited-signalled", "signal-received"):
                if sig == "SIGINT":
                    if self._abort_requested():
                        self._quiet_kill()
                        return
                    if self._limit_exceeded():
                        self._interrupt_for_limit()
                        raise _TimeLimitExceeded()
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

            # Route on a cheap MI frame-location probe first: lc-locals (gdb
            # python pretty-printing) can take minutes on deep STL frames in
            # an emulated guest, so only run it once we know we are in user
            # code.  The frame must BOTH map into the user's line range AND be
            # a user function: clang inlines STL constructors into sol.cpp, so
            # an inlined std::vector ctor stop still reports file=sol.cpp with
            # a user line — only the mangled/demangled function name tells it
            # apart ("std::vector<int, ...>::vector(...)" vs "Solution::twoSum").
            loc = self.gdb.stack_frame_loc()
            frame_func = loc.get("func") or ""
            user_func = _is_user_func_name(frame_func)
            user_loc = user_func and self._is_user_loc(
                {"file": loc.get("file"), "line": loc.get("line")},
                src_name,
                line_offset,
                user_line_count,
            )
            snap: Optional[Dict[str, Any]] = None
            if user_loc:
                try:
                    snap = self.gdb.inspect_locals()
                except RuntimeError as e:
                    # lc-locals wedged (deep/inlined STL frame): recover with a
                    # plain MI locals read; degrade to empty locals rather
                    # than tearing the session down.
                    try:
                        snap = self.gdb.mi_locals_basic(loc)
                    except Exception:
                        snap = {
                            "func": loc.get("func"),
                            "file": loc.get("file"),
                            "line": loc.get("line"),
                            "locals": {},
                            "note": f"locals unavailable ({e})",
                        }
                if "error" in snap:
                    # lc-locals failed in a user frame: surface and bail out.
                    self.gdb.kill_inferior()
                    self.emit(
                        {
                            "event": "exited",
                            "returnValue": None,
                            "stdout": self._read_stdout(),
                            "error": f"Frame inspection failed: {snap.get('error')}",
                        }
                    )
                    return
            if not user_loc:
                # Stop landed outside user code (STL header, libc, harness
                # epilogue): finish the current frame out and repeat until we
                # are back in a user frame or the program exits.  Bounded by
                # BOTH a unwind count and a wall-clock budget so a frame chain
                # gdb cannot finish out of becomes an error, not a hang.
                finish_out_count += 1
                if finish_out_count == 1:
                    finish_deadline = time.monotonic() + FINISH_OUT_TIMEOUT
                if (
                    finish_out_count > MAX_FINISH_OUT
                    or time.monotonic() > finish_deadline
                ):
                    self.gdb.kill_inferior()
                    self.emit(
                        {
                            "event": "exited",
                            "returnValue": None,
                            "stdout": self._read_stdout(),
                            "error": f"Lost user code after {MAX_FINISH_OUT} frame unwinds",
                        }
                    )
                    return
                self._mark_running()
                res, aux = self.gdb.cmd("-exec-finish")
                if res.startswith("^error"):
                    self.gdb.cmd("-exec-continue")
                elif not self.gdb.mi_async:
                    # Sync MI: -exec-finish blocked until the stop; the record
                    # is in the aux output and wait_stopped would hang.
                    st = _extract_stopped(aux)
                    if st is not None:
                        self._pending_stop = st
                continue

            finish_out_count = 0
            user_line = int(snap["line"]) - line_offset

            # Breakpoints changed while the program ran: apply them now.
            if self._queued_breakpoints is not None:
                queued = self._queued_breakpoints
                self._queued_breakpoints = None
                self._apply_breakpoints(queued, src_name, line_offset, user_line_count)

            # Mark paused BEFORE emitting so a client that reacts instantly to
            # the stopped event can immediately continue/step/eval.
            self._paused = True
            self.emit(
                {
                    "event": "stopped",
                    "line": user_line,
                    "function": _clean_func_name(snap.get("func")),
                    "locals": snap.get("locals") or {},
                    "stdout": self._read_stdout(),
                }
            )

            # Wait for the next debugger command while paused.
            while True:
                action = self._wait_resume()
                if action is None:
                    self._quiet_kill()
                    return
                kind, msg = action

                if kind == "eval":
                    expr = msg.get("expr", "")
                    ok, val = self.gdb.eval_expr(expr)
                    if ok:
                        self.emit({"event": "evalResult", "result": val})
                    else:
                        self.emit({"event": "evalResult", "error": str(val)})
                    continue

                if kind == "setBreakpoints":
                    bps = msg.get("breakpoints") or []
                    self._apply_breakpoints(bps, src_name, line_offset, user_line_count)
                    continue

                exec_mi = {
                    "continue": "-exec-continue",
                    "stepOver": "-exec-next",
                    "stepInto": "-exec-step",
                    "stepOut": "-exec-finish",
                }.get(kind)
                if exec_mi is None:
                    self.emit({"event": "error", "message": f"Unknown command while paused: {kind}"})
                    continue

                self._mark_running()
                self._inferior_running = True
                # gdb async mode can briefly report "thread is running" right
                # after a stop record; retry a few times before failing.
                for attempt in range(4):
                    res, aux = self.gdb.cmd(exec_mi, timeout=STOP_WAIT_TIMEOUT)
                    if not (
                        res.startswith("^error")
                        and "thread is running" in res
                    ):
                        break
                    time.sleep(0.3)
                if res.startswith("^error"):
                    self._mark_stopped()
                    self._inferior_running = False
                    self.emit(
                        {
                            "event": "error",
                            "message": f"{kind} failed: {res}",
                        }
                    )
                    continue
                if not self.gdb.mi_async:
                    # Sync MI: the command blocked until the stop; the record
                    # is in the aux output and wait_stopped would hang.
                    st = _extract_stopped(aux)
                    if st is not None:
                        self._pending_stop = st
                    else:
                        # No stop record (e.g. program exited without one in
                        # some sync flows): fall back to waiting.
                        pass
                break  # resume the stop-wait loop

    # -- stdin serving ------------------------------------------------------------

    def _dispatch_active(self, msg: Dict[str, Any]) -> None:
        """Handle a stdin command while a session is active on the worker thread."""
        cmd = msg.get("cmd")
        if cmd == "quit":
            self.daemon_quitting = True
            self._request_abort()
            return
        if cmd == "start":
            self.pending_start = msg
            self._request_abort()
            return
        if cmd == "eval":
            if self._paused:
                self._resume_queue.put(("eval", msg))
            else:
                self.emit({"event": "evalResult", "error": "Program is running; pause before evaluating."})
            return
        if cmd == "setBreakpoints":
            bps = msg.get("breakpoints") or []
            if self._paused:
                self._resume_queue.put(("setBreakpoints", msg))
            else:
                # Compiling or running: apply at the next stop.
                self._queued_breakpoints = bps
            return
        if cmd in ("continue", "stepOver", "stepInto", "stepOut"):
            if self._paused:
                self._resume_queue.put((cmd, msg))
            else:
                self.emit({"event": "error", "message": f"Cannot {cmd} while the program is running."})
            return
        self.emit({"event": "error", "message": f"Unknown command while session active: {cmd}"})

    def _request_abort(self) -> None:
        self._abort_event.set()
        # Kill an in-flight compile (worker is blocked in p1.communicate()).
        with self._compile_proc_lock:
            proc = self._compile_proc
        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass
        # In sync-MI mode the worker may be blocked inside a GDB command while
        # the inferior runs; SIGINT makes GDB stop it so the abort is noticed.
        # (A paused worker polls _abort_requested every 0.2 s.)
        if not self.gdb.mi_async and self._inferior_running:
            try:
                os.kill(self.gdb.proc.pid, signal.SIGINT)
            except OSError:
                pass

    def serve(self) -> None:
        self.emit({"event": "ready"})
        while not self.daemon_quitting:
            if self.pending_start is not None:
                if self._run_thread is not None:
                    self._run_thread.join(timeout=30)
                    self._run_thread = None
                if self.daemon_quitting:
                    break
                msg = self.pending_start
                self.pending_start = None
                self._begin_session(msg)
                continue

            raw = self.proto_in.readline()
            if not raw:
                # stdin closed: abort any active session and exit.
                if self._run_thread is not None and self._run_thread.is_alive():
                    self._request_abort()
                    self._run_thread.join(timeout=15)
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
            if self._run_thread is not None and self._run_thread.is_alive():
                self._dispatch_active(msg)
                if cmd in ("quit", "start"):
                    # Wait for the worker to release GDB before continuing.
                    self._run_thread.join(timeout=KILL_TIMEOUT + 20)
                    if self._run_thread.is_alive():
                        # Worker did not unwind in time; GDB state is uncertain.
                        # Kill the whole GDB process so the next start is clean.
                        try:
                            self.gdb.proc.kill()
                        except Exception:
                            pass
                    self._run_thread = None
                continue

            if cmd == "start":
                self._begin_session(msg)
            elif cmd == "quit":
                break
            else:
                self.emit({"event": "error", "message": f"Unknown command: {cmd}"})

        # Ensure the worker is gone before tearing down GDB.
        if self._run_thread is not None:
            self._request_abort()
            self._run_thread.join(timeout=15)

    def _begin_session(self, msg: Dict[str, Any]) -> None:
        self._abort_event.clear()
        self._queued_breakpoints = None
        self._pending_stop = None
        # Drain any stale resume commands from a previous session.
        while True:
            try:
                self._resume_queue.get_nowait()
            except queue.Empty:
                break
        self._run_thread = threading.Thread(
            target=self._run_session, args=(msg,), daemon=True
        )
        self._run_thread.start()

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
