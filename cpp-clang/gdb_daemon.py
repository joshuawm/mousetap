#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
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

# Language dispatch: the same daemon binary serves C++ (default), C, and Rust.
# Selected via argv ("--lang c|rust") or LC_DEBUG_LANG; language branches
# swaps the harness generator, the compile driver, the gdb init script and
# the user-frame detection.  Kept in cpp-clang/ so the extension can boot
# one daemon script for both languages.
LANGUAGE = "cpp"


def _detect_language(argv: List[str]) -> str:
    global LANGUAGE
    args = list(argv)
    if "--lang" in args:
        i = args.index("--lang")
        if i + 1 < len(args):
            LANGUAGE = args[i + 1].strip().lower()
            return LANGUAGE
    env_lang = (os.environ.get("LC_DEBUG_LANG") or "").strip().lower()
    if env_lang:
        LANGUAGE = env_lang
    return LANGUAGE


_detect_language(sys.argv)

_harness_c = None
_harness_cpp = None
if LANGUAGE == "rust":
    # harness_rust.py lives in rust/ (this daemon is shared from cpp-clang/).
    for _p in (
        os.path.join(os.path.dirname(SCRIPT_DIR), "rust"),
        "/opt/lc-debug",
    ):
        if os.path.isfile(os.path.join(_p, "harness_rust.py")) and _p not in sys.path:
            sys.path.insert(0, _p)
            break
    import harness_rust as _harness_lang
elif LANGUAGE == "swift":
    for _p in (
        os.path.join(os.path.dirname(SCRIPT_DIR), "swift"),
        "/opt/lc-debug/swift",
        "/opt/lc-debug",
    ):
        if os.path.isfile(os.path.join(_p, "harness_swift.py")) and _p not in sys.path:
            sys.path.insert(0, _p)
            break
    import harness_swift as _harness_lang
else:
    import harness_cpp as _harness_cpp
    try:
        import harness_c as _harness_c
    except ImportError:
        _harness_c = None
    _harness_lang = None
    if LANGUAGE == "c" and _harness_c is not None:
        PREAMBLE = _harness_c.PREAMBLE
        generate_harness = _harness_c.generate_harness
        parse_test_case_lines = _harness_c.parse_test_case_lines
    else:
        PREAMBLE = _harness_cpp.PREAMBLE
        generate_harness = _harness_cpp.generate_harness
        parse_test_case_lines = _harness_cpp.parse_test_case_lines

if LANGUAGE == "rust":
    from harness_rust import generate_harness as _rust_generate
    from harness_rust import parse_test_case_lines as _rust_parse_lines2

    generate_harness = _rust_generate
    parse_test_case_lines = _rust_parse_lines2
    GDB_INIT_SCRIPT = ""
    for _p in (
        os.path.join(os.path.dirname(SCRIPT_DIR), "rust", "rust_inspect.py"),
        os.path.join(SCRIPT_DIR, "rust_inspect.py"),
        "/opt/lc-debug/rust_inspect.py",
    ):
        if os.path.isfile(_p):
            GDB_INIT_SCRIPT = _p
            break
    if not GDB_INIT_SCRIPT:
        # Shipped image default; gdb reports a clear error if it is missing.
        GDB_INIT_SCRIPT = "/opt/lc-debug/rust_inspect.py"
elif LANGUAGE == "swift":
    from harness_swift import generate_harness as _swift_generate
    from harness_swift import parse_test_case_lines as _swift_parse_lines

    generate_harness = _swift_generate
    parse_test_case_lines = _swift_parse_lines
    GDB_INIT_SCRIPT = ""
    for _p in (
        os.path.join(os.path.dirname(SCRIPT_DIR), "swift", "swift_inspect.py"),
        os.path.join(SCRIPT_DIR, "swift_inspect.py"),
        "/opt/lc-debug/swift/swift_inspect.py",
        "/opt/lc-debug/swift_inspect.py",
    ):
        if os.path.isfile(_p):
            GDB_INIT_SCRIPT = _p
            break
    if not GDB_INIT_SCRIPT:
        GDB_INIT_SCRIPT = "/opt/lc-debug/swift/swift_inspect.py"
else:
    GDB_INIT_SCRIPT = os.path.join(SCRIPT_DIR, "stl_inspect.py")

DEFAULT_TIME_LIMIT = float(os.environ.get("LC_CPP_TIME_LIMIT") or 60)
RUST_TIME_LIMIT = float(os.environ.get("LC_RUST_TIME_LIMIT") or 60)
COMPILE_TIMEOUT = 300.0      # hard cap for one clang/g++/rustc invocation
STOP_WAIT_TIMEOUT = 45.0     # cap on waiting for *stopped after an -exec-* command
FINISH_OUT_TIMEOUT = 90.0   # wall-clock budget for unwinding out of non-user frames
MAX_DIAG_ERRORS = 8          # first N compile errors shown to the user
MAX_FINISH_OUT = 1000        # safety cap on -exec-finish unwinding out of non-user frames
KILL_TIMEOUT = 5.0
KILL_DRAIN_WINDOW = 0.3      # seconds to collect async records after kill


class _TimeLimitExceeded(Exception):
    """Raised when the inferior exceeded its running-time budget."""


class _GdbDisconnected(RuntimeError):
    """The MI transport can no longer be used."""


# ---------------------------------------------------------------------------
# Compiler diagnostic remapping
# ---------------------------------------------------------------------------

_SOL_LOC_RE = re.compile(
    r"^(?P<path>(?:[^\s:]*[\\/])?sol_[0-9a-f]{16}\.(?:c|cpp)):"
    r"(?P<line>\d+)(?::(?P<col>\d+))?(?P<rest>.*)$"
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

    Locations in the generated sol_<hash>.c/.cpp are rewritten to sol.c/.cpp:<user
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
                display_name = "sol.c" if src_name.endswith(".c") else "sol.cpp"
                loc = f"{display_name}:{uline}" + (f":{col}" if col else "")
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
    res = "\n".join(out).strip()
    if not res and raw.strip():
        # Do not swallow WASI/runtime failures (e.g. kwwasi vsock errors)
        # when the compiler itself emitted no diagnostics.
        return raw.strip()
    return res


# ---------------------------------------------------------------------------
# Rust: rustc diagnostic remapping
# ---------------------------------------------------------------------------

_RUST_LOC_RE = re.compile(r"^\s*-->\s+(?P<path>[^\s:]+):(?P<line>\d+):(?P<col>\d+)\s*$")
_RUST_SRC_RE = re.compile(r"^(?P<path>(?:[^\s:]*/)?sol_[0-9a-f]{16}\.rs):(?P<line>\d+)(?::(?P<col>\d+))?(?P<rest>.*)$")


def _remap_rust_diagnostics(
    raw: str,
    src_name: str,
    line_offset: int,
    user_line_count: int,
    max_errors: int = MAX_DIAG_ERRORS,
) -> str:
    """Rewrite rustc diagnostics from harness-absolute to user-relative lines.

    rustc emits blocks like:

        error[E0308]: mismatched types
          --> sol_abc.rs:6:9
           |
        6 |         let x: i32 = "hi";
           |            ^   ^^^ expected `i32`, found `&str`
           |            |
           |            expected due to this

    `-->` lines pointing into the user range become `sol.cpp`-style
    user-relative locations (`--> sol.rs:6:9`); the numbered source-echo
    lines under them are rewritten to user line numbers too.  Diagnostics
    in the harness runtime are relabeled "[harness] ..." with their echo
    lines dropped.  stderr may also contain plain `file:line:col:` notes
    (link errors, panics) which are remapped the same way.
    """
    out: List[str] = []
    errors_shown = 0
    truncated = False
    last_user_loc: Optional[int] = None  # user line of the last remapped -->
    in_harness_diag = False  # echo lines of a harness diag are dropped

    def _user_of(line_no: int) -> Optional[int]:
        ul = line_no - line_offset
        if 1 <= ul <= user_line_count:
            return ul
        return None

    for ln in raw.splitlines():
        m = _RUST_LOC_RE.match(ln)
        plain = None
        if m is None:
            plain = _RUST_SRC_RE.match(ln)
        if m is not None and (m.group("path").endswith(src_name) or src_name in m.group("path")):
            ul = _user_of(int(m.group("line")))
            if ul is not None:
                out.append(f"  --> sol.rs:{ul}:{m.group('col')}")
                last_user_loc = ul
                in_harness_diag = False
            else:
                out.append("  --> [harness]")
                last_user_loc = None
                in_harness_diag = True
            continue
        if plain is not None and plain.group("path").endswith(src_name):
            ul = _user_of(int(plain.group("line")))
            if ul is not None:
                out.append(f"sol.rs:{ul}" + (f":{plain.group('col')}" if plain.group("col") else "") + plain.group("rest"))
                last_user_loc = ul
                in_harness_diag = False
            else:
                msg = plain.group("rest").lstrip(": ").strip() or "diagnostic in generated code"
                out.append(f"[harness] {msg}")
                last_user_loc = None
                in_harness_diag = True
            continue
        # Source-echo lines of a diagnostic look like " 6 |  code",
        # " 6 |-->" or "   |      ^^^^".  The numbered echo line is rewritten
        # to the user numbering while it matches the diag we just remapped
        # (multi-line spans echo several harness lines).
        echo = re.match(r"^(\s*)(\d+)\s*(\|)", ln)
        if echo and not in_harness_diag and last_user_loc is not None:
            hline = int(echo.group(2))
            ul = _user_of(hline)
            out.append(f"{echo.group(1)}{ul if ul is not None else hline} |{ln[echo.end(3):]}")
            continue
        if echo and in_harness_diag:
            continue
        # Blank line ends a diagnostic block (echo context reset).
        if ln.strip() == "":
            last_user_loc = None
            in_harness_diag = False
        # WASI runtime noise after the rustc panic=abort trap on error exits.
        if ln.startswith("kwwasi:") or ln.startswith("wasm trap:"):
            continue
        m_sev = re.match(r"^error(\[E\d+\])?:", ln)
        if m_sev:
            errors_shown += 1
            if errors_shown > max_errors:
                truncated = True
                continue
        out.append(ln)

    if truncated:
        out.append(f"... (showing first {max_errors} errors)")
    res = "\n".join(out).strip()
    if not res and raw.strip():
        # Do not swallow WASI/runtime failures (e.g. kwwasi vsock errors)
        # when the compiler itself emitted no diagnostics.
        return raw.strip()
    return res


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


_MI_FRAME_RE = re.compile(r'frame=\{((?:[^"\\}]|"[^"\\]*(?:\\.[^"\\]*)*")*)\}')
_LIBSTDCXX_PREFIX_RE = re.compile(r"^/usr/include/c\+\+/[^:]+:\d+:\s*")


def _short_crash_func(func: str) -> str:
    s = func.strip()
    paren = s.find("(")
    if paren > 0 and not s[:paren].endswith("operator"):
        s = s[:paren].strip()
    return s


def _parse_user_crash_frame_with_level(
    frames_mi: str, src_name: str, line_offset: int, user_line_count: int
) -> Tuple[Optional[int], str, Optional[int]]:
    """Return (user_line, short_func, frame_level) for the innermost user frame in -stack-list-frames."""
    for fm in _MI_FRAME_RE.finditer(frames_mi):
        body = fm.group(1)
        m_func = re.search(r'\bfunc="((?:[^"\\]|\\.)*)"', body)
        func = _unescape_mi_cstring(m_func.group(1)) if m_func else ""
        if not _is_user_func_name(func):
            continue
        if func == "main" or func.startswith("main("):
            continue
        m_file = re.search(r'\bfile="((?:[^"\\]|\\.)*)"', body)
        if not m_file:
            m_file = re.search(r'\bfullname="((?:[^"\\]|\\.)*)"', body)
        if not m_file:
            continue
        frame_file = _unescape_mi_cstring(m_file.group(1))
        if os.path.basename(frame_file) != src_name:
            continue
        m_line = re.search(r'\bline="(\d+)"', body)
        if not m_line:
            continue
        raw_line = int(m_line.group(1))
        if line_offset < raw_line <= (line_offset + user_line_count):
            m_level = re.search(r'\blevel="(\d+)"', body)
            level = int(m_level.group(1)) if m_level else None
            return raw_line - line_offset, _short_crash_func(func), level
    return None, "", None


def _parse_user_crash_frame(
    frames_mi: str, src_name: str, line_offset: int, user_line_count: int
) -> Tuple[Optional[int], str]:
    """Return (user_line, short_func) for the innermost user frame in -stack-list-frames."""
    user_line, user_func, _ = _parse_user_crash_frame_with_level(
        frames_mi, src_name, line_offset, user_line_count
    )
    return user_line, user_func


def _clean_crash_stderr(stderr_text: str, max_lines: int = 4, max_chars: int = 400) -> str:
    """Summarize inferior stderr (assertions, uncaught exceptions) for crash banners."""
    lines: List[str] = []
    for raw in stderr_text.splitlines():
        s = raw.strip()
        if not s:
            continue
        s = _LIBSTDCXX_PREFIX_RE.sub("", s)
        s = re.sub(r"\s*\[[^\[\]]*\](?=:\s*Assertion\b)", "", s)
        lines.append(s)
        if len(lines) >= max_lines:
            break
    if not lines:
        return ""
    out = "\n".join(lines)
    if len(out) > max_chars:
        out = out[: max_chars - 3].rstrip() + "..."
    return out


def _format_signal_error(
    sig: str,
    reason: str,
    user_line: Optional[int],
    user_func: str,
    stderr_text: str,
) -> str:
    base = f"Signal {sig or reason}"
    if user_line is not None:
        loc = f"line {user_line} ({user_func})" if user_func else f"line {user_line}"
        header = f"{base} at {loc}"
    else:
        header = base
    detail = _clean_crash_stderr(stderr_text)
    if detail:
        return f"{header}\n{detail}" if "\n" in detail else f"{header}: {detail}"
    return header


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
    if LANGUAGE == "c":
        # Source-range validation is performed separately. Any function whose
        # debug location is inside the submitted C source is user code.
        return True
    # User Solution methods (possibly with namespace qualifiers).
    if "Solution::" in func:
        return True
    # Harness main (strip lambdas/blocks: 'main' but not 'operator::main'-like).
    if func == "main" or func.startswith("main("):
        return True
    # Anything else that is not library/harness code: design-problem classes
    # (MinStack::push), user helper structs and free functions.  Callers also
    # require the location to be inside the user's line range.
    return not func.startswith(_CPP_LIB_PREFIXES)


_CPP_LIB_PREFIXES = ("std::", "__gnu_cxx::", "__cxxabiv1::", "__cxx", "_lc::", "__", "operator new", "operator delete")


_RUST_SKIP_FUNC_RE = re.compile(
    r"^(?:std|core|alloc|hashbrown|[a-z_][a-z0-9_]*::_lc)::"
)
_RUST_MAIN_RE = re.compile(r"^(?:[a-z_][a-z0-9_]*::)?main(?:\:\:\{closure#\d+\})?$")


def _is_user_func_name_rust(func: str, class_name: str = "Solution") -> bool:
    """Rust user-frame detection: Solution methods and the harness main.
    std/core/alloc internals (frequently inlined into sol.rs and attributed
    to the user's file) and the harness `mod _lc` helpers are skipped."""
    if not func:
        return False
    # User Solution methods: crate::Solution::two_sum, Solution::two_sum.
    if class_name + "::" in func:
        return True
    # Harness main / main::{closure#0}.
    if _RUST_MAIN_RE.match(func):
        return True
    return False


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
        self.last_panic_console = ""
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
        if LANGUAGE == "rust":
            skip_cmds = (
                # rustc's std sources live under /rustc/<hash>/library/...
                "skip -gfi /rustc/*",
                "skip -gfi /usr/share/rust/*",
                "skip -rfu ^(std|core|alloc|hashbrown)::",
                # The harness runtime module (mod _lc in the generated file).
                "skip -gfi *sol_*.rs",
            )
        elif LANGUAGE == "swift":
            skip_cmds = (
                "skip -rfu ^\\$s.*_lc",
            )
        else:
            skip_cmds = (
                "skip -gfi /usr/include/*",
                "skip -gfi /usr/local/lib/clang/*/include/*",
                "skip -rfu ^std::",
                "skip -rfu ^__gnu_cxx::",
                "skip -rfu ^__cxxabiv1::",
            )
        for skip_cmd in skip_cmds:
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
            wait = timeout
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                # Never sleep past the deadline (a 5 s poll used to overrun
                # a 3 s drain deadline by 2 s).
                wait = min(timeout, remaining)
            try:
                r, _, _ = select.select([fd], [], [], wait)
            except (OSError, ValueError):
                raise _GdbDisconnected("GDB stdout closed")
            if not r:
                continue
            try:
                chunk = os.read(fd, 65536)
            except OSError as exc:
                raise _GdbDisconnected("GDB stdout closed") from exc
            if not chunk:
                raise _GdbDisconnected("GDB exited unexpectedly")
            self._buf += chunk
        raw, self._buf = self._buf.split(b"\n", 1)
        line_str = raw.decode("utf-8", "replace").rstrip("\r")
        # Remember the panic location line the inferior prints to stderr
        # ("panicked at <file>:<line>: <msg>"); gdb relays it on the console
        # stream and it is the only panic record that survives a guest whose
        # panic-path memory corruption breaks the harness's own
        # LC_PANIC_FILE write.
        if "panicked at " in line_str:
            idx = line_str.find("panicked at ")
            self.last_panic_console = line_str[idx:]
        return line_str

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
        except (OSError, ValueError) as exc:
            raise _GdbDisconnected(f"GDB stdin closed during {mi_cmd}") from exc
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

    def expand_ref(self, ref: int, start: int = 0, count: int = 32) -> Tuple[bool, Any]:
        escaped = _escape_mi_arg(f"lc-expand {int(ref)} {int(start)} {int(count)}")
        res, lines = self.cmd(f'-interpreter-exec console "{escaped}"', timeout=60.0)
        ok_payload = self._extract_tagged_console_payload(lines, "LC_EXPAND:")
        if ok_payload is not None:
            try:
                return True, json.loads(ok_payload)
            except Exception as e:
                return False, f"LC_EXPAND parse failed: {e}"
        err_payload = self._extract_tagged_console_payload(lines, "LC_EXPAND_ERR:")
        if err_payload is not None:
            try:
                return False, json.loads(err_payload)
            except Exception:
                return False, err_payload
        return False, "Expand not supported or failed"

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

    def kill_inferior(self, skip_interrupt: bool = False) -> None:
        """Interrupt (if running) and kill the inferior, draining async records.

        With skip_interrupt, assume the inferior is already stopped/aborted
        and go straight to the kill commands (used after a limit-interrupt,
        where a second -exec-interrupt can wedge gdb)."""
        _t0 = time.monotonic()
        if not skip_interrupt:
            try:
                stopped = self.interrupt()
                if stopped is None:
                    # Consume the *stopped produced by the interrupt (if any).
                    self._readline(3.0, deadline=time.monotonic() + 3.0)
            except Exception:
                pass
        if os.environ.get("LC_DEBUG_KILL"):
            print(f"[kill] interrupt done at {time.monotonic()-_t0:.1f}s", file=sys.stderr, flush=True)
        for kill_cmd in ("-target-kill", '-interpreter-exec console "kill"'):
            try:
                res, _ = self.cmd(kill_cmd, timeout=10.0)
                if os.environ.get("LC_DEBUG_KILL"):
                    print(f"[kill] {kill_cmd} -> {res[:40]} at {time.monotonic()-_t0:.1f}s", file=sys.stderr, flush=True)
                if not res.startswith("^error"):
                    break
            except Exception:
                pass
        if skip_interrupt:
            return
        try:
            self._drain_until_prompt(tolerant=True, deadline=time.monotonic() + KILL_DRAIN_WINDOW)
        except Exception:
            pass
        if os.environ.get("LC_DEBUG_KILL"):
            print(f"[kill] drain done at {time.monotonic()-_t0:.1f}s", file=sys.stderr, flush=True)

    def close(self) -> None:
        try:
            if self.proc.poll() is None and self.proc.stdin is not None:
                self.proc.stdin.write(b"-gdb-exit\n")
                self.proc.stdin.flush()
            self.proc.wait(timeout=5)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            self.proc.kill()
            self.proc.wait()
        finally:
            for stream in (self.proc.stdin, self.proc.stdout):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass


class CppDebugDaemon:
    def __init__(self, init_script: str, proto_in=sys.stdin, proto_out=sys.stdout):
        self.proto_in = proto_in
        self.proto_out = proto_out
        self.init_script = init_script
        self.gdb = GdbMiSession(init_script)
        self.work_dir = tempfile.mkdtemp(prefix="lc_cpp_dbg_")
        self.stdout_file = os.path.join(self.work_dir, "stdout.txt")
        self.stderr_file = os.path.join(self.work_dir, "stderr.txt")
        self.ret_file = os.path.join(self.work_dir, "ret.json")
        self.tc_file = os.path.join(self.work_dir, "testcase.txt")
        self.panic_file = os.path.join(self.work_dir, "panic.txt")
        self.bin_cache: Dict[str, Tuple[str, str, int, int]] = {}
        self._cur_plan: Optional[Dict[str, Any]] = None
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
            if threading.current_thread() is self._run_thread and self._abort_requested():
                return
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

    def _read_stderr(self, max_chars: int = 4096) -> str:
        try:
            with open(self.stderr_file, "r", encoding="utf-8", errors="replace") as f:
                return f.read(max_chars)
        except OSError:
            return ""

    def _collect_crash_info(
        self, src_name: str, line_offset: int, user_line_count: int, reason: str
    ) -> Tuple[Optional[int], str, str, Optional[Dict[str, Any]]]:
        stderr_text = self._read_stderr()
        user_line: Optional[int] = None
        user_func = ""
        frame_level: Optional[int] = None
        crash_locals: Optional[Dict[str, Any]] = None
        if reason == "signal-received":
            self.gdb._limit_check = None
            try:
                res, _ = self.gdb.cmd("-stack-list-frames 0 64", timeout=10.0)
                if res.startswith("^done"):
                    user_line, user_func, frame_level = _parse_user_crash_frame_with_level(
                        res, src_name, line_offset, user_line_count
                    )
                if user_line is None or (frame_level is not None and frame_level > 0):
                    # With auto-solib-add off, unwinding across a shared-library
                    # trap/abort frame (e.g. libswiftCore.so, libc.so) can still
                    # locate the caller PC while computing a bogus CFA/SP, which
                    # corrupts DWARF local reads. Load solib unwind tables first.
                    self.gdb.cmd('-interpreter-exec console "sharedlibrary"', timeout=15.0)
                    res, _ = self.gdb.cmd("-stack-list-frames 0 64", timeout=10.0)
                    if res.startswith("^done"):
                        user_line, user_func, frame_level = _parse_user_crash_frame_with_level(
                            res, src_name, line_offset, user_line_count
                        )
                if frame_level is None and LANGUAGE == "rust" and res.startswith("^done"):
                    for fm in _MI_FRAME_RE.finditer(res):
                        body = fm.group(1)
                        m_func = re.search(r'\bfunc="((?:[^"\\]|\\.)*)"', body)
                        func = _unescape_mi_cstring(m_func.group(1)) if m_func else ""
                        if "Solution::" in func:
                            m_level = re.search(r'\blevel="(\d+)"', body)
                            m_line = re.search(r'\bline="(\d+)"', body)
                            if m_level:
                                frame_level = int(m_level.group(1))
                                user_func = _short_crash_func(func)
                                if m_line:
                                    ul = int(m_line.group(1)) - line_offset
                                    if 1 <= ul <= user_line_count:
                                        user_line = ul
                                break
                if frame_level is not None:
                    sel, _ = self.gdb.cmd(f"-stack-select-frame {frame_level}", timeout=10.0)
                    if sel.startswith("^done"):
                        info = self.gdb.inspect_locals()
                        if isinstance(info, dict):
                            inspected_func = info.get("func")
                            if isinstance(inspected_func, str) and inspected_func.strip():
                                user_func = _short_crash_func(inspected_func)
                        if isinstance(info, dict) and isinstance(info.get("locals"), dict):
                            crash_locals = info["locals"]
                        else:
                            loc = self.gdb.stack_frame_loc()
                            basic = self.gdb.mi_locals_basic(loc)
                            if isinstance(basic.get("locals"), dict):
                                crash_locals = basic["locals"]
            except Exception:
                pass
        return user_line, user_func, stderr_text, crash_locals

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
        if LANGUAGE == "rust":
            return self._compile_source_rust(meta, code, test_case)
        if LANGUAGE == "swift":
            return self._compile_source_swift(meta, code, test_case)
        if LANGUAGE == "c":
            return self._compile_source_c(meta, code, test_case)
        return self._compile_source_cpp(meta, code, test_case)

    # -- Swift compilation --------------------------------------------------

    def _swift_compile_cmd(self) -> Optional[str]:
        """The guest-side Swift driver: LC_SWIFTC, WASI swiftc-wasi, or native swiftc."""
        env_cmd = (os.environ.get("LC_SWIFTC") or "").strip()
        if env_cmd:
            return env_cmd
        for path in ("/opt/lc-debug/swiftc-wasi", "/usr/local/bin/swiftc-wasi"):
            if os.path.isfile(path) and os.access(path, os.X_OK):
                return path
        swiftc = shutil.which("swiftc")
        if swiftc:
            return swiftc
        if os.path.isfile("/usr/libexec/swift/bin/swiftc"):
            return "/usr/libexec/swift/bin/swiftc"
        return None

    @staticmethod
    def _remap_swift_diagnostics(
        raw: str, src_path: str, line_offset: int, user_line_count: int
    ) -> str:
        src_name = os.path.basename(src_path)
        pat = re.compile(
            rf"(?:{re.escape(src_path)}|(?:[^\s:]*[\\/])?{re.escape(src_name)}):(\d+)(:\d+)?"
        )

        def _repl(m: re.Match) -> str:
            fline = int(m.group(1))
            col = m.group(2) or ""
            uline = fline - line_offset
            if 1 <= uline <= user_line_count:
                return f"sol.swift:{uline}{col}"
            return f"[harness]:{fline}{col}"

        return pat.sub(_repl, raw).replace(src_path, "sol.swift")

    def _compile_source_swift(
        self, meta: Dict[str, Any], code: str, test_case: Any
    ) -> Tuple[Optional[str], Optional[str], int, int, Optional[str]]:
        try:
            gen = generate_harness(meta, code, test_case)
        except ValueError as e:
            return None, None, 0, 0, f"Unsupported problem: {e}"
        source = gen["source"]
        line_offset = gen["line_offset"]
        user_line_count = gen["user_line_count"]

        cache_key = hashlib.sha256(
            ("swift\0" + json.dumps(meta, sort_keys=True) + "\0" + code).encode("utf-8")
        ).hexdigest()[:16]
        if cache_key in self.bin_cache:
            bin_path, src_name, lo, ulc = self.bin_cache[cache_key]
            if os.path.isfile(bin_path):
                return bin_path, src_name, lo, ulc, None

        src_name = f"sol_{cache_key}.swift"
        src_path = os.path.join(self.work_dir, src_name)
        bin_path = os.path.join(self.work_dir, f"sol_{cache_key}")
        with open(src_path, "w", encoding="utf-8") as f:
            f.write(source)

        swiftc = self._swift_compile_cmd()
        if not swiftc:
            return None, None, 0, 0, "No Swift compiler (swiftc-wasi or swiftc) found"

        if os.path.basename(swiftc) == "swiftc-wasi":
            cmd = [swiftc, src_path, "-o", bin_path]
        else:
            cmd = [swiftc, "-g", "-Onone", "-use-ld=bfd"]
            harness_dir = None
            for _d in ("/opt/lc-debug/swift", "/tmp"):
                if os.path.isfile(os.path.join(_d, "LcHarness.swiftmodule")) and os.path.isfile(
                    os.path.join(_d, "LcHarness.o")
                ):
                    harness_dir = _d
                    break
            if harness_dir is not None:
                cmd.extend(["-I", harness_dir, src_path, os.path.join(harness_dir, "LcHarness.o"), "-o", bin_path])
            else:
                cmd.extend([src_path, "-o", bin_path])
        try:
            p1 = subprocess.Popen(
                cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
            )
            with self._compile_proc_lock:
                self._compile_proc = p1
            try:
                c_out, c_err = p1.communicate(timeout=COMPILE_TIMEOUT)
            except subprocess.TimeoutExpired:
                p1.kill()
                c_out, c_err = p1.communicate()
                return None, None, 0, 0, f"CompileError:\nswiftc timed out after {COMPILE_TIMEOUT:g}s"
        finally:
            with self._compile_proc_lock:
                self._compile_proc = None

        if self._abort_requested():
            return None, None, 0, 0, None
        if p1.returncode != 0 or not os.path.isfile(bin_path):
            err_msg = (c_err or c_out or "Compilation failed").strip()
            err_msg = self._remap_swift_diagnostics(err_msg, src_path, line_offset, user_line_count)
            m_line = re.search(r"sol\.swift:(\d+):", err_msg)
            return None, None, 0, 0, {
                "error": f"CompileError:\n{err_msg}",
                "line": int(m_line.group(1)) if m_line else None,
            }

        self.bin_cache[cache_key] = (bin_path, src_name, line_offset, user_line_count)
        return bin_path, src_name, line_offset, user_line_count, None

    # -- Rust compilation ---------------------------------------------------

    def _rust_compile_cmd(self) -> Optional[str]:
        """The guest-side rustc driver.  Configurable for the toolchain
        transition: LC_RUSTC env var, then the WASI driver shipped in
        lang-rust.erofs, then a native rustc (host development)."""
        env_cmd = (os.environ.get("LC_RUSTC") or "").strip()
        if env_cmd:
            return env_cmd
        for path in ("/opt/lc-debug/rustc-wasi", "/usr/local/bin/rustc-wasi"):
            if os.path.isfile(path) and os.access(path, os.X_OK):
                return path
        rustc = shutil.which("rustc")
        if rustc:
            return rustc
        return None

    def _compile_source_rust(
        self, meta: Dict[str, Any], code: str, test_case: Any
    ) -> Tuple[Optional[str], Optional[str], int, int, Optional[str]]:
        try:
            gen = generate_harness(meta, code, test_case)
        except ValueError as e:
            # Unsupported problem shape (system design, unknown type): clear
            # user-facing error, no stack trace.
            return None, None, 0, 0, f"Unsupported problem: {e}"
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

        src_name = f"sol_{cache_key}.rs"
        src_path = os.path.join(self.work_dir, src_name)
        bin_path = os.path.join(self.work_dir, f"sol_{cache_key}")

        with open(src_path, "w", encoding="utf-8") as f:
            f.write(source)

        rustc = self._rust_compile_cmd()
        if not rustc:
            return None, None, 0, 0, "No Rust compiler (rustc-wasi or rustc) found"

        cmd = [rustc, src_path, "-o", bin_path]
        # The WASI driver takes <src> -o <exe> plus passthrough flags; a
        # native rustc needs explicit flags (the driver bakes them in).
        if os.path.basename(rustc) in ("rustc",) or rustc.endswith("/rustc"):
            cmd = [
                rustc, "--edition", "2021", "-g", "-C", "opt-level=0",
                "-C", "panic=abort", "-C", "debuginfo=2",
                src_path, "-o", bin_path,
            ]

        try:
            p1 = subprocess.Popen(
                cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
            )
            with self._compile_proc_lock:
                self._compile_proc = p1
            try:
                c_out, c_err = p1.communicate(timeout=COMPILE_TIMEOUT)
            except subprocess.TimeoutExpired:
                p1.kill()
                c_out, c_err = p1.communicate()
                return None, None, 0, 0, (
                    f"CompileError:\nrustc timed out after {COMPILE_TIMEOUT:g}s"
                )
        finally:
            with self._compile_proc_lock:
                self._compile_proc = None
        if self._abort_requested():
            return None, None, 0, 0, None  # aborted mid-compile: no event
        if p1.returncode != 0 or not os.path.isfile(bin_path):
            err_msg = (c_err or c_out or "Compilation failed").strip()
            err_msg = _remap_rust_diagnostics(err_msg, src_name, line_offset, user_line_count)
            comp_err = f"CompileError:\n{err_msg}"
            # Surface the first user-relative error line so the UI can mark it.
            m_line = re.search(r"^  --> sol\.rs:(\d+)", err_msg, re.M)
            err = {
                "error": comp_err,
                "line": int(m_line.group(1)) if m_line else None,
            }
            return None, None, 0, 0, err

        self.bin_cache[cache_key] = (bin_path, src_name, line_offset, user_line_count)
        return bin_path, src_name, line_offset, user_line_count, None

    def _compile_source_c(
        self, meta: Dict[str, Any], code: str, test_case: Any
    ) -> Tuple[Optional[str], Optional[str], int, int, Optional[str]]:
        try:
            gen = generate_harness(meta, code, test_case)
        except (TypeError, ValueError, KeyError) as exc:
            return None, None, 0, 0, f"Unsupported C problem: {exc}"

        source = gen["source"]
        line_offset = gen["line_offset"]
        user_line_count = gen["user_line_count"]
        cache_key = hashlib.sha256(("c\0" + source).encode("utf-8")).hexdigest()[:16]
        if cache_key in self.bin_cache:
            bin_path, src_name, lo, ulc = self.bin_cache[cache_key]
            if os.path.isfile(bin_path):
                return bin_path, src_name, lo, ulc, None

        src_name = f"sol_{cache_key}.c"
        src_path = os.path.join(self.work_dir, src_name)
        obj_path = os.path.join(self.work_dir, f"sol_{cache_key}.o")
        bin_path = os.path.join(self.work_dir, f"sol_{cache_key}")
        with open(src_path, "w", encoding="utf-8") as handle:
            handle.write(source)

        wasi_llvm = _find_wasi_llvm()
        if wasi_llvm is not None:
            clangxx, ldlld = wasi_llvm
            clang = os.path.join(os.path.dirname(clangxx), "clang")
            if not _is_wasm_file(clang):
                clang = clangxx
            _, gcc_lib, clang_res = _detect_alpine_cxx_paths()
            compile_cmd = [
                clang,
                "-x", "c", "-std=c11", "-g", "-O0", "-c",
                "-fintegrated-cc1",
                "-target", "aarch64-alpine-linux-musl",
                "-fPIE",
            ]
            if clang_res:
                compile_cmd += [
                    "-resource-dir", clang_res,
                    "-isystem", os.path.join(clang_res, "include"),
                ]
            compile_cmd += ["-isystem", "/usr/include", src_path, "-o", obj_path]

            try:
                proc = subprocess.Popen(
                    compile_cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                with self._compile_proc_lock:
                    self._compile_proc = proc
                try:
                    comp_out, comp_err = proc.communicate(timeout=COMPILE_TIMEOUT)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.communicate()
                    return None, None, 0, 0, (
                        f"CompileError:\nclang timed out after {COMPILE_TIMEOUT:g}s"
                    )
            finally:
                with self._compile_proc_lock:
                    self._compile_proc = None
            if self._abort_requested():
                return None, None, 0, 0, None
            if proc.returncode != 0:
                message = (comp_err or comp_out or "Compilation failed").strip()
                message = _remap_compile_diagnostics(
                    message, src_name, line_offset, user_line_count
                )
                return None, None, 0, 0, f"CompileError:\n{message}"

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
            link_cmd += [obj_path, "-lm", "-lgcc_s", "-lgcc", "-lc", "-lgcc_s", "-lgcc"]
            if gcc_lib and os.path.isfile(os.path.join(gcc_lib, "crtendS.o")):
                link_cmd.append(os.path.join(gcc_lib, "crtendS.o"))
            link_cmd += ["/usr/lib/crtn.o", "-o", bin_path]

            linked = subprocess.run(
                link_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
            )
            if linked.returncode != 0:
                message = (linked.stderr or linked.stdout or "Link failed").strip()
                return None, None, 0, 0, f"LinkError:\n{message}"
        else:
            compiler = shutil.which("clang") or shutil.which("gcc")
            if not compiler:
                return None, None, 0, 0, "No C compiler (llvm.wasm, clang, or gcc) found"
            cmd = [compiler, "-x", "c", "-std=c11", "-g", "-O0", src_path, "-o", bin_path]
            try:
                proc = subprocess.Popen(
                    cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
                )
                with self._compile_proc_lock:
                    self._compile_proc = proc
                try:
                    comp_out, comp_err = proc.communicate(timeout=COMPILE_TIMEOUT)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.communicate()
                    return None, None, 0, 0, (
                        f"CompileError:\n{compiler} timed out after {COMPILE_TIMEOUT:g}s"
                    )
            finally:
                with self._compile_proc_lock:
                    self._compile_proc = None
            if self._abort_requested():
                return None, None, 0, 0, None
            if proc.returncode != 0:
                message = (comp_err or comp_out or "Compilation failed").strip()
                message = _remap_compile_diagnostics(
                    message, src_name, line_offset, user_line_count
                )
                return None, None, 0, 0, f"CompileError:\n{message}"

        os.chmod(bin_path, 0o755)
        try:
            os.remove(obj_path)
        except OSError:
            pass
        self.bin_cache[cache_key] = (bin_path, src_name, line_offset, user_line_count)
        return bin_path, src_name, line_offset, user_line_count, None

    def _compile_source_cpp(
        self, meta: Dict[str, Any], code: str, test_case: Any
    ) -> Tuple[Optional[str], Optional[str], int, int, Optional[str]]:
        plan = self._cur_plan
        if plan is not None:
            try:
                gen = _harness_cpp.generate_plan_harness(plan, code)
            except ValueError as e:
                return None, None, 0, 0, str(e)
            key_src = "plan\0" + _harness_cpp.plan_cache_key(plan)
        else:
            gen = generate_harness(meta, code, test_case)
            key_src = json.dumps(meta, sort_keys=True)
        source = gen["source"]
        line_offset = gen["line_offset"]
        user_line_count = gen["user_line_count"]

        cache_key = hashlib.sha256(
            (key_src + "\0" + code).encode("utf-8")
        ).hexdigest()[:16]
        if cache_key in self.bin_cache:
            bin_path, src_name, lo, ulc = self.bin_cache[cache_key]
            if os.path.isfile(bin_path):
                return bin_path, src_name, lo, ulc, None

        src_name = f"sol_{cache_key}.cpp"
        src_path = os.path.join(self.work_dir, src_name)
        obj_path = os.path.join(self.work_dir, f"sol_{cache_key}.o")
        bin_path = os.path.join(self.work_dir, f"sol_{cache_key}")

        cpp_flags = ["-std=c++17", "-g", "-O0", "-Werror=return-type"]
        wasi_llvm = _find_wasi_llvm()
        if wasi_llvm is not None:
            clangxx, ldlld = wasi_llvm
            gcc_ver, gcc_lib, clang_res = _detect_alpine_cxx_paths()
            pch_path = os.environ.get("LC_CPP_PCH", "/opt/lc-debug/lc_preamble.hpp.pch")
            rt_obj_path = os.environ.get("LC_CPP_RUNTIME_OBJ", "/opt/lc-debug/lc_runtime.o")
            # PCH contains EPILOGUE_DECLS, so it must be paired with lc_runtime.o.
            # If either is absent, compile the full self-contained source without PCH.
            use_pch_rt = (
                os.path.isfile(pch_path)
                and os.path.isfile(rt_obj_path)
                and source.startswith(PREAMBLE)
                and "source_with_pch" in gen
            )

            if use_pch_rt:
                with open(src_path, "w", encoding="utf-8") as f:
                    f.write(gen["source_with_pch"])
                line_offset = 0
            else:
                with open(src_path, "w", encoding="utf-8") as f:
                    f.write(source)

            compile_cmd = [
                clangxx, *cpp_flags, "-c", "-fintegrated-cc1",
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
            if use_pch_rt:
                compile_cmd += ["-Xclang", "-fno-validate-pch", "-include-pch", pch_path]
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
            link_cmd += [obj_path]
            if use_pch_rt:
                link_cmd.append(rt_obj_path)
            link_cmd += [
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

        cmd = [compiler, *cpp_flags]
        if shutil.which("ld.lld"):
            cmd.append("-fuse-ld=lld")
        cmd += [src_path, "-o", bin_path]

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
        # The post-limit wait already disarmed the limit check and confirmed
        # the stop/exit; skip kill_inferior's redundant interrupt round-trip
        # (a second -exec-interrupt can wedge gdb and block for its full
        # command timeout).
        self.gdb._limit_check = None
        try:
            self.gdb.kill_inferior(skip_interrupt=True)
        except Exception:
            pass
        self._mark_stopped()

    def _wait_resume(self) -> Optional[Tuple[str, Dict[str, Any]]]:
        """Wait (paused) for the next user command.  None → abort requested."""
        self._paused = True
        while not self._abort_requested():
            action = self._resume_queue.get()
            if self._abort_requested():
                break
            if action[0] in ("continue", "stepOver", "stepInto", "stepOut"):
                self._paused = False
            return action
        self._paused = False
        return None

    def _interrupt_for_limit(self) -> None:
        """Time limit fired: interrupt+kill inferior and drain GDB output."""
        # Disarm the limit check first: interrupt()/kill_inferior() run MI
        # commands whose _readline would otherwise see "limit" again, send
        # another SIGINT, and spin without ever consuming the stop record.
        self.gdb._limit_check = None
        try:
            stopped = self.gdb.interrupt()
            if stopped is None:
                # Wait for the *stopped the interrupt produces (async MI
                # delivers it after ^done; a single-line drain would miss it
                # and leave the kill commands racing a still-running inferior).
                self.gdb.wait_stopped(0.25, deadline=time.monotonic() + 10.0)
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

    def _load_binary(self, bin_path: str, has_test_case: bool) -> str:
        commands = [
            f"-gdb-set environment LC_TESTCASE_FILE {self.tc_file}" if has_test_case
            else '-interpreter-exec console "unset environment LC_TESTCASE_FILE"',
            f"-gdb-set environment LC_STDOUT_FILE {self.stdout_file}",
            f"-gdb-set environment LC_STDERR_FILE {self.stderr_file}",
            f"-gdb-set environment LC_RET_FILE {self.ret_file}",
        ]
        if LANGUAGE == "rust":
            commands.append(f"-gdb-set environment LC_PANIC_FILE {self.panic_file}")
        commands.append("-break-delete")

        def load() -> str:
            for command in commands:
                self.gdb.cmd(command)
            result, _ = self.gdb.cmd(f"-file-exec-and-symbols {bin_path}")
            return result

        if self.gdb.proc.poll() is None:
            try:
                return load()
            except _GdbDisconnected:
                if self._abort_requested():
                    raise
        self.gdb.close()
        self.gdb = GdbMiSession(self.init_script)
        return load()

    def _run_session_inner(self, req: Dict[str, Any]) -> None:
        global LANGUAGE, PREAMBLE, generate_harness, parse_test_case_lines
        req_lang = (req.get("language") or "").strip().lower()
        if LANGUAGE not in ("rust", "swift") and req_lang in ("c", "cpp"):
            LANGUAGE = req_lang
            if LANGUAGE == "c" and _harness_c is not None:
                PREAMBLE = _harness_c.PREAMBLE
                generate_harness = _harness_c.generate_harness
                parse_test_case_lines = _harness_c.parse_test_case_lines
            elif _harness_cpp is not None:
                PREAMBLE = _harness_cpp.PREAMBLE
                generate_harness = _harness_cpp.generate_harness
                parse_test_case_lines = _harness_cpp.parse_test_case_lines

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
        # Call plan (src/protocol/problem_spec.js); only the C++ generator consumes it so far.
        plan = req.get("plan")
        self._cur_plan = (
            plan
            if isinstance(plan, dict) and LANGUAGE == "cpp" and _harness_cpp is not None
            and hasattr(_harness_cpp, "generate_plan_harness")
            else None
        )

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
                # comp_err may be a plain string or {"error", "line"} when the
                # compiler mapped the first error to a user line (Rust).
                if isinstance(comp_err, dict):
                    self.emit(
                        {
                            "event": "exited",
                            "returnValue": None,
                            "stdout": "",
                            "error": comp_err.get("error") or "Compilation failed",
                            "line": comp_err.get("line"),
                        }
                    )
                else:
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
        for p in (self.stdout_file, self.stderr_file, self.ret_file, self.panic_file):
            try:
                os.remove(p)
            except FileNotFoundError:
                pass

        if self._cur_plan is not None:
            raw_tc_lines = list(self._cur_plan.get("inputLines") or [])
        else:
            raw_tc_lines = parse_test_case_lines(test_case) if test_case else []
        if raw_tc_lines:
            with open(self.tc_file, "w", encoding="utf-8") as f:
                f.write("\n".join(raw_tc_lines) + "\n")

        if LANGUAGE == "rust":
            # Remember the mapping for panic-line reporting.
            self._cur_line_offset = line_offset
            self._cur_user_lines = user_line_count
            self._cur_src_name = src_name

        self._t_running_total = 0.0
        self._t_running_since = None
        self._limit_fired = False
        self._pending_stop = None

        res = self._load_binary(bin_path, bool(raw_tc_lines))
        if self._abort_requested():
            return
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

        if self._queued_breakpoints is not None:
            breakpoints = self._queued_breakpoints
            self._queued_breakpoints = None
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
                    # _interrupt_for_limit consumed the interrupt's *stopped
                    # record when one arrived, so no further stop is pending.
                    self._interrupt_for_limit()
                    self._mark_stopped()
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
                # Rust panic path when the guest reports the abort as a plain
                # exit (signal-stop support varies by kernel): the harness
                # hook's LC_PANIC_FILE record turns any exit after a panic
                # into the user-facing panic error.
                if LANGUAGE == "rust":
                    p_line, p_msg = self._rust_panic_record_only()
                    if p_msg:
                        self.emit(
                            {
                                "event": "exited",
                                "returnValue": None,
                                "stdout": self._read_stdout(),
                                "error": p_msg,
                                "line": p_line,
                            }
                        )
                        return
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
                if LANGUAGE == "rust" and sig in ("SIGABRT", "SIGTRAP", "SIGILL", "SIGSEGV"):
                    # Rust panic path: the harness panic hook abort()s, so a
                    # panic stops here with the user frame on the stack
                    # (unlike a plain exit(101)).  Report the user line and
                    # locals from the innermost Solution frame and end the run.
                    user_line, panic_msg = self._rust_panic_record_only()
                    if not panic_msg:
                        user_line, panic_msg = self._rust_panic_user_line()
                    c_line, c_func, _, crash_locals = self._collect_crash_info(
                        src_name, line_offset, user_line_count, reason
                    )
                    if user_line is None:
                        user_line = c_line
                    # The inferior is already dead or stopped by the signal;
                    # skip kill_inferior's -exec-interrupt round-trip (in
                    # sync-MI mode it SIGINTs gdb itself and wedges).
                    self.gdb._limit_check = None
                    try:
                        self.gdb.kill_inferior(skip_interrupt=True)
                    except Exception:
                        pass
                    self._mark_stopped()
                    ev: Dict[str, Any] = {
                        "event": "exited",
                        "returnValue": None,
                        "stdout": self._read_stdout(),
                        "error": panic_msg or f"Signal {sig or reason}",
                    }
                    if user_line is not None:
                        ev["line"] = user_line
                    if c_func:
                        ev["function"] = c_func
                    if crash_locals is not None:
                        ev["locals"] = crash_locals
                    self.emit(ev)
                    return
                user_line, user_func, stderr_text, crash_locals = self._collect_crash_info(
                    src_name, line_offset, user_line_count, reason
                )
                err_msg = _format_signal_error(sig, reason, user_line, user_func, stderr_text)
                self.gdb._limit_check = None
                try:
                    self.gdb.kill_inferior(skip_interrupt=True)
                except Exception:
                    pass
                self._mark_stopped()
                ev: Dict[str, Any] = {
                    "event": "exited",
                    "returnValue": None,
                    "stdout": self._read_stdout(),
                    "error": err_msg,
                }
                if user_line is not None:
                    ev["line"] = user_line
                if user_func:
                    ev["function"] = user_func
                if crash_locals is not None:
                    ev["locals"] = crash_locals
                self.emit(ev)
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
            if LANGUAGE == "rust":
                user_func = _is_user_func_name_rust(frame_func, meta.get("design", {}).get("className", "Solution"))
            elif LANGUAGE == "swift":
                user_func = bool(frame_func) and ("_lc" not in frame_func) and (not frame_func.startswith("swift_")) and (not frame_func.startswith("$ss"))
            else:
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

                if kind == "expand":
                    req_id = msg.get("reqId")
                    ref = msg.get("ref")
                    start = max(0, int(msg.get("start") or 0))
                    count = min(128, max(1, int(msg.get("count") or 32)))
                    if not isinstance(ref, int) or ref <= 0:
                        self.emit({"event": "expandResult", "reqId": req_id, "ref": ref, "value": None, "error": "Invalid ref."})
                    else:
                        ok, val = self.gdb.expand_ref(ref, start, count)
                        if ok:
                            self.emit({"event": "expandResult", "reqId": req_id, "ref": ref, "value": val})
                        else:
                            self.emit({"event": "expandResult", "reqId": req_id, "ref": ref, "value": None, "error": str(val)})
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
                stop_deadline = time.monotonic() + STOP_WAIT_TIMEOUT
                break  # resume the stop-wait loop

    # -- Rust panic reporting -------------------------------------------------

    def _rust_panic_record_only(self) -> Tuple[Optional[int], str]:
        """Panic report from the hook's LC_PANIC_FILE alone (no backtrace)."""
        try:
            with open(self.panic_file, "r", encoding="utf-8", errors="replace") as f:
                raw = f.read().strip()
        except Exception:
            return None, ""
        if not raw:
            # Fall back to the panic line gdb relayed from the inferior's
            # stderr ("panicked at <file>:<line>: <msg>").
            console = getattr(self.gdb, "last_panic_console", "") or ""
            m = re.match(r"panicked at ([^:]+):(\d+):\s*(.*)", console)
            if not m:
                return None, ""
            c_file, c_line, c_msg = m.group(1), int(m.group(2)), m.group(3)
            user_line = None
            loc = None
            ul = c_line - getattr(self, "_cur_line_offset", 0)
            if os.path.basename(c_file) == getattr(self, "_cur_src_name", "") and (
                1 <= ul <= getattr(self, "_cur_user_lines", 0)
            ):
                user_line = ul
                loc = f"sol.rs:{ul}"
            elif "/rustc/" not in c_file and "library/" not in c_file:
                loc = f"{os.path.basename(c_file)}:{c_line}"
            msg = f"panicked at {loc}: {c_msg}" if loc and c_msg else (f"panicked at {loc}" if loc else "panicked")
            return user_line, msg
        parts = raw.split(":", 2)
        if not parts or not parts[0]:
            return None, ""
        hook_file, hook_line = parts[0], int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
        hook_msg = parts[2] if len(parts) > 2 else ""
        user_line = None
        loc = None
        if hook_line:
            ul = hook_line - getattr(self, "_cur_line_offset", 0)
            if 1 <= ul <= getattr(self, "_cur_user_lines", 0):
                user_line = ul
                loc = f"sol.rs:{ul}"
            else:
                loc = f"{os.path.basename(hook_file)}:{hook_line}"
        if loc and hook_msg:
            return user_line, f"panicked at {loc}: {hook_msg}"
        if loc:
            return user_line, f"panicked at {loc}"
        return user_line, "panicked"

    def _rust_panic_user_line(self) -> Tuple[Optional[int], str]:
        """On a panic SIGABRT stop: find the innermost Solution frame and
        build a user-facing error with the user-relative line.  The harness
        panic hook wrote "file:line:msg" to $LC_PANIC_FILE."""
        # 1) The hook's own record (authoritative location + message).
        hook_file, hook_line, hook_msg = "", 0, ""
        try:
            with open(self.panic_file, "r", encoding="utf-8", errors="replace") as f:
                raw = f.read().strip()
            parts = raw.split(":", 2)
            if len(parts) == 3:
                hook_file, hook_line, hook_msg = parts[0], int(parts[1]), parts[2]
            elif len(parts) == 2:
                hook_file, hook_line = parts[0], int(parts[1])
        except Exception:
            pass
        # 2) Innermost Solution frame from the backtrace (user-relative line).
        user_line = None
        try:
            res, _ = self.gdb.cmd("-stack-list-frames", timeout=30.0)
            if res.startswith("^done"):
                for fm in re.finditer(r"frame=\{[^}]*\}", res):
                    m_name = re.search(r'func="((?:[^"\\]|\\.)*)"', fm.group(0))
                    fname = _unescape_mi_cstring(m_name.group(1)) if m_name else ""
                    if "Solution::" in fname:
                        m_line = re.search(r'\bline="(\d+)"', fm.group(0))
                        if m_line:
                            ul = int(m_line.group(1)) - getattr(self, "_cur_line_offset", 0)
                            if 1 <= ul <= getattr(self, "_cur_user_lines", 0):
                                user_line = ul
                        break
        except Exception:
            pass
        # 3) Compose the message.  If the hook's file is the generated
        # source, remap its line to the user view; if it is inside std
        # (/rustc/...), the Solution frame's line is the one to show.
        loc = None
        if hook_file and hook_line:
            if src_hint := getattr(self, "_cur_src_name", ""):
                if os.path.basename(hook_file) == src_hint:
                    ul = hook_line - getattr(self, "_cur_line_offset", 0)
                    if 1 <= ul <= getattr(self, "_cur_user_lines", 0):
                        loc = f"sol.rs:{ul}"
                        if user_line is None:
                            user_line = ul
            if loc is None and "/rustc/" not in hook_file and "library/" not in hook_file:
                loc = f"{os.path.basename(hook_file)}:{hook_line}"
        if loc and hook_msg:
            panic_msg = f"panicked at {loc}: {hook_msg}"
        elif loc:
            panic_msg = f"panicked at {loc}"
        elif hook_msg:
            panic_msg = f"panicked: {hook_msg}"
        else:
            panic_msg = ""
        return user_line, panic_msg

    # -- stdin serving ------------------------------------------------------------

    def _dispatch_active(self, msg: Dict[str, Any]) -> None:
        """Handle a stdin command while a session is active on the worker thread."""
        cmd = msg.get("cmd")
        if cmd in ("stop", "quit"):
            self.daemon_quitting = cmd == "quit"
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
        if cmd == "expand":
            if self._paused:
                self._resume_queue.put(("expand", msg))
            else:
                self.emit({"event": "expandResult", "reqId": msg.get("reqId"), "ref": msg.get("ref"), "value": None, "error": "Program is running; pause before expanding."})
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
        self._resume_queue.put(("abort", {}))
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
                if cmd in ("quit", "stop", "start"):
                    # Wait for the worker to release GDB before continuing.
                    self._run_thread.join(timeout=KILL_TIMEOUT + 20)
                    if self._run_thread.is_alive():
                        # Worker did not unwind in time; GDB state is uncertain.
                        # Kill the whole GDB process so the next start is clean.
                        try:
                            self.gdb.proc.kill()
                        except Exception:
                            pass
                        self._run_thread.join(timeout=KILL_TIMEOUT)
                        if self._run_thread.is_alive():
                            self.emit({"event": "error", "message": "GDB did not stop"})
                            break
                    self._run_thread = None
                    if cmd == "stop":
                        self.emit({"event": "cancelled"})
                continue

            if cmd == "start":
                self._begin_session(msg)
            elif cmd == "stop":
                self.emit({"event": "cancelled"})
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
    init_script = GDB_INIT_SCRIPT
    if len(sys.argv) >= 2 and sys.argv[1] != "--init-script" and sys.argv[1] != "--lang":
        init_script = sys.argv[1]
    elif "--init-script" in sys.argv:
        i = sys.argv.index("--init-script")
        if i + 1 < len(sys.argv):
            init_script = sys.argv[i + 1]

    daemon = CppDebugDaemon(init_script)
    try:
        daemon.serve()
    finally:
        daemon.close()


if __name__ == "__main__":
    main()
