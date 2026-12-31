#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Resident Python debug daemon for LeetCode problems (stdlib only).

Protocol: line-delimited JSON over stdin/stdout.
Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
Events:   ready, stopped, evalResult, exited, error.
"""

import bdb
import collections
import io
import json
import linecache
import math
import os
import select
import sys
import time
import traceback
import types
from typing import Any, Dict, List, Optional, Tuple

from harness import deserialize_args, get_base_globals, serialize_return
from lc_runtime import make_node_class, run_plan

VIRTUAL_FILENAME = "<leetcode_solution>"

# Stdout capture limits.
STDOUT_SNIPPET_LIMIT = 64 * 1024  # per-event stdout delta cap sent to the client
STDOUT_TOTAL_LIMIT = 1024 * 1024  # total captured stdout cap per run

# Runaway-run protection (env-configurable). The wall-clock default guards
# against uninterruptible infinite loops in cooperative-scheduling hosts;
# LC_TIME_LIMIT=0 disables, LC_STEP_LIMIT=0 (the default) disables step cap.
MAX_STEPS = int(__import__("os").environ.get("LC_STEP_LIMIT", "0") or 0)
MAX_SECONDS = float(__import__("os").environ.get("LC_TIME_LIMIT", "15") or 0)
# Check the wall clock only every N line events (cheap time.time() amortization).
_TIME_CHECK_MASK = 0xFFFF


class _AbortRun(Exception):
    """Internal: raised inside traced user code to unwind the current run."""


class _TimeLimitExceeded(Exception):
    """Internal: raised inside traced user code when a run limit trips."""


def _serialize_tree_summary(node: Any, max_nodes: int = 64) -> Tuple[List[Any], bool]:
    out: List[Any] = []
    q = [node]
    seen = set()
    head = 0
    count = 0
    while head < len(q) and count < max_nodes:
        cur = q[head]
        head += 1
        if cur is None:
            out.append(None)
        else:
            if id(cur) in seen:
                out.append({"k": "raw", "text": "<cycle>"})
                continue
            seen.add(id(cur))
            fields = _instance_fields(cur) or {}
            if "val" not in fields:
                out.append({"k": "unavail", "reason": "unreadable node"})
                continue
            out.append(summarize_value(fields["val"], seen={id(cur)}))
            count += 1
            q.append(fields.get("left"))
            q.append(fields.get("right"))
    while out and out[-1] is None:
        out.pop()
    return out, any(child is not None for child in q[head:])


def _serialize_list_summary(node: Any, max_nodes: int = 64) -> Tuple[List[Any], Optional[int], bool]:
    out: List[Any] = []
    seen: Dict[int, int] = {}
    cur = node
    cycle_to: Optional[int] = None
    while cur is not None and len(out) < max_nodes:
        oid = id(cur)
        if oid in seen:
            break
        seen[oid] = len(out)
        fields = _instance_fields(cur) or {}
        if "val" not in fields:
            out.append({"k": "unavail", "reason": "unreadable node"})
            return out, None, False
        out.append(summarize_value(fields["val"], seen={oid}))
        if "next" not in fields:
            return out, None, True
        cur = fields["next"]
    if cur is not None:
        cycle_to = seen.get(id(cur))
    return out, cycle_to, cur is not None and cycle_to is None


def summarize_value(
    val: Any,
    tree_cls: Any = None,
    list_cls: Any = None,
    depth: int = 0,
    max_depth: int = 3,
    max_items: int = 32,
    seen: Optional[set] = None,
    alloc_ref: Any = None,
    start: int = 0,
) -> Dict[str, Any]:
    """Convert any Python value into a canonical DVal object."""
    if val is None:
        return {"k": "null", "t": "None"}
    cls = type(val)
    if issubclass(cls, bool):
        return {"k": "bool", "v": val}
    if issubclass(cls, int):
        return {"k": "int", "v": int.__repr__(val)}
    if issubclass(cls, float):
        val = float.__float__(val)
        if math.isnan(val):
            return {"k": "float", "v": "NaN"}
        if math.isinf(val):
            return {"k": "float", "v": "Inf" if val > 0 else "-Inf"}
        return {"k": "float", "v": val}
    if issubclass(cls, str):
        val = str.__str__(val)
        if len(val) > 256:
            return {"k": "str", "v": val[:256], "len": len(val), "trunc": True}
        return {"k": "str", "v": val}
    if issubclass(cls, (bytes, bytearray)):
        data = memoryview(val)
        return {"k": "bytes", "v": data[:32].hex(), "len": len(data), "t": type.__getattribute__(cls, "__name__")}

    if tree_cls is not None and issubclass(cls, tree_cls):
        nodes, truncated = _serialize_tree_summary(val)
        res = {"k": "tree", "val": nodes[0], "nodes": nodes}
        if truncated:
            res["trunc"] = True
        return res

    if list_cls is not None and issubclass(cls, list_cls):
        nodes, cycle_to, truncated = _serialize_list_summary(val)
        res = {"k": "list", "val": nodes[0], "nodes": nodes}
        if cycle_to is not None:
            res["cycleTo"] = cycle_to
        elif truncated:
            res["trunc"] = True
        return res

    if seen is None:
        seen = set()
    obj_id = id(val)
    if obj_id in seen:
        return {"k": "raw", "text": "<cycle>"}

    def _with_ref(d: Dict[str, Any], trunc: bool) -> Dict[str, Any]:
        if trunc and alloc_ref is not None:
            d["ref"] = alloc_ref(val)
        return d

    if issubclass(cls, list):
        n = list.__len__(val)
        if depth >= max_depth:
            return _with_ref({"k": "seq", "t": "list", "len": n, "items": []}, n > 0)
        seen.add(obj_id)
        try:
            end = min(n, start + max_items)
            items = [
                summarize_value(x, tree_cls, list_cls, depth + 1, max_depth, max_items, seen, alloc_ref)
                for x in list.__getitem__(val, slice(start, end))
            ]
            return _with_ref({"k": "seq", "t": "list", "len": n, "items": items}, end < n)
        finally:
            seen.discard(obj_id)

    if issubclass(cls, tuple):
        tname = type.__getattribute__(cls, "__name__")
        n = tuple.__len__(val)
        if depth >= max_depth:
            return _with_ref({"k": "seq", "sub": "tuple", "t": tname, "len": n, "items": []}, n > 0)
        seen.add(obj_id)
        try:
            end = min(n, start + max_items)
            items = [
                summarize_value(x, tree_cls, list_cls, depth + 1, max_depth, max_items, seen, alloc_ref)
                for x in tuple.__getitem__(val, slice(start, end))
            ]
            return _with_ref({"k": "seq", "sub": "tuple", "t": tname, "len": n, "items": items}, end < n)
        finally:
            seen.discard(obj_id)

    if issubclass(cls, collections.deque):
        storage = collections.deque
        n = storage.__len__(val)
        if depth >= max_depth:
            return _with_ref({"k": "seq", "sub": "deque", "t": "deque", "len": n, "items": []}, n > 0)
        seen.add(obj_id)
        try:
            end = min(n, start + max_items)
            items = []
            for i, x in enumerate(storage.__iter__(val)):
                if i >= end:
                    break
                if i >= start:
                    items.append(summarize_value(x, tree_cls, list_cls, depth + 1, max_depth, max_items, seen, alloc_ref))
            return _with_ref({"k": "seq", "sub": "deque", "t": "deque", "len": n, "items": items}, end < n)
        finally:
            seen.discard(obj_id)

    if issubclass(cls, (set, frozenset)):
        tname = type.__getattribute__(cls, "__name__")
        storage = set if issubclass(cls, set) else frozenset
        n = storage.__len__(val)
        if depth >= max_depth:
            return _with_ref({"k": "set", "t": tname, "len": n, "items": []}, n > 0)
        seen.add(obj_id)
        try:
            end = min(n, start + max_items)
            items = []
            for i, x in enumerate(storage.__iter__(val)):
                if i >= end:
                    break
                if i >= start:
                    items.append(summarize_value(x, tree_cls, list_cls, depth + 1, max_depth, max_items, seen, alloc_ref))
            return _with_ref({"k": "set", "t": tname, "len": n, "items": items}, end < n)
        finally:
            seen.discard(obj_id)

    if issubclass(cls, dict):
        tname = type.__getattribute__(cls, "__name__")
        n = dict.__len__(val)
        if depth >= max_depth:
            return _with_ref({"k": "map", "t": tname, "len": n, "entries": []}, n > 0)
        seen.add(obj_id)
        try:
            end = min(n, start + max_items)
            entries = []
            for i, (k, v) in enumerate(dict.items(val)):
                if i >= end:
                    break
                if i >= start:
                    entries.append([
                        summarize_value(k, tree_cls, list_cls, depth + 1, max_depth, max_items, seen, alloc_ref),
                        summarize_value(v, tree_cls, list_cls, depth + 1, max_depth, max_items, seen, alloc_ref),
                    ])
            return _with_ref({"k": "map", "t": tname, "len": n, "entries": entries}, end < n)
        finally:
            seen.discard(obj_id)

    if callable(val):
        name = type.__getattribute__(cls, "__name__")
        if cls in (types.FunctionType, types.BuiltinFunctionType, types.MethodType):
            name = val.__name__
        return {"k": "fn", "name": name}

    tname = type.__getattribute__(cls, "__name__")
    attributes = _instance_fields(val)
    if attributes is not None:
        names = [key for key in attributes if type(key) is str and not key.startswith("__")]
        fields = []
        end = min(len(names), start + max_items) if depth < max_depth else 0
        seen.add(obj_id)
        try:
            for name in names[start:end]:
                child = summarize_value(attributes[name], tree_cls, list_cls, depth + 1, max_depth, max_items, seen, alloc_ref)
                fields.append([name, child])
        finally:
            seen.discard(obj_id)
        return _with_ref({"k": "struct", "t": tname, "len": len(names), "fields": fields}, end < len(names))

    text = repr(val) if type(val) in (range, complex, type(Ellipsis)) else f"<{tname}>"
    return {"k": "raw", "t": tname, "text": text[:160]}


def _instance_fields(val):
    """Read instance storage without invoking properties or user attribute hooks."""
    attributes = None
    bases = type.__getattribute__(type(val), "__mro__")
    for cls in bases:
        descriptor = type.__getattribute__(cls, "__dict__").get("__dict__")
        if type(descriptor) is types.GetSetDescriptorType and descriptor.__objclass__ is cls:
            data = descriptor.__get__(val)
            if isinstance(data, dict):
                attributes = dict.copy(data)
                break
    for cls in bases:
        members = type.__getattribute__(cls, "__dict__")
        if "__slots__" not in members:
            continue
        if attributes is None:
            attributes = {}
        for name, descriptor in members.items():
            if type(descriptor) is not types.MemberDescriptorType or descriptor.__objclass__ is not cls:
                continue
            try:
                attributes.setdefault(name, descriptor.__get__(val))
            except AttributeError:
                pass
    return attributes


def _cap_stdout(text: str, limit: int) -> Tuple[str, bool]:
    """Return (possibly truncated text, was_truncated). Keeps the tail."""
    if len(text) <= limit:
        return text, False
    return ("...[truncated, showing last %d bytes]...\n" % limit) + text[-limit:], True


class LeetCodeDebugger(bdb.Bdb):
    def __init__(self, proto_out: io.TextIOBase):
        super().__init__()
        self.proto_out = proto_out
        self.line_offset = 0
        self.user_line_count = 0
        self.stdout_buf = io.StringIO()
        self.stdout_sent = 0  # bytes of stdout_buf already delivered in events
        self.tree_cls: Any = None
        self.list_cls: Any = None
        self.input_buffer = bytearray()
        self._pause_commands = collections.deque()
        self.daemon_quitting = False
        self.pending_start: Optional[Dict[str, Any]] = None
        self._stepping = False  # stepOver / stepInto active
        self._stepping_out = False
        self.abort_flag = False
        # Why the current run was aborted: None | 'start' | 'quit'. When set, the
        # aborted run stays silent (no exited event) — the client asked for it.
        self.abort_reason: Optional[str] = None
        self._steps = 0
        self._deadline = 0.0
        self._in_run = False
        self._refs: List[Any] = [None]

    def read_line(self, blocking: bool = True) -> Optional[bytes]:
        offset = 0
        while True:
            end = self.input_buffer.find(b"\n", offset)
            if end >= 0:
                line = bytes(self.input_buffer[:end + 1])
                del self.input_buffer[:end + 1]
                return line
            if not blocking and not select.select([0], [], [], 0)[0]:
                return None
            chunk = os.read(0, 65536)
            if not chunk:
                line = bytes(self.input_buffer)
                self.input_buffer.clear()
                return line
            offset = len(self.input_buffer)
            self.input_buffer.extend(chunk)

    def _poll_stdin_nonblocking(self) -> None:
        """Non-blocking stdin poll from the tracers (single-threaded daemon)."""
        try:
            while (raw := self.read_line(blocking=False)) is not None:
                if not raw:
                    self.abort_flag = True
                    self.abort_reason = "quit"
                    self.daemon_quitting = True
                    return
                raw = raw.strip()
                if not raw:
                    continue
                msg = json.loads(raw)
                cmd = msg.get("cmd")
                if cmd == "setBreakpoints":
                    self._set_breakpoints(msg.get("breakpoints") or [])
                elif cmd in ("quit", "stop", "start"):
                    self.abort_flag = True
                    self.abort_reason = cmd
                    if cmd == "start":
                        self.pending_start = msg
                    self.daemon_quitting = cmd == "quit"
                    return
                elif cmd in ("continue", "stepOver", "stepInto", "stepOut", "eval", "expand"):
                    self._pause_commands.append(raw)
        except Exception:
            pass

    # ------------------------------------------------------------------
    # Lightweight tracer for continue-mode without breakpoints (abort +
    # limit checks only); one plain attribute check per line event in the
    # common case.
    # ------------------------------------------------------------------
    def _run_tracer(self, frame: Any, event: str, arg: Any) -> Any:
        if self.breaks or self._stepping or self._stepping_out:
            return self.trace_dispatch(frame, event, arg)
        if event == "line":
            self._check_run_limits()
            if self.breaks:
                return super().dispatch_line(frame)
        return self._run_tracer

    # ------------------------------------------------------------------
    def emit(self, payload: Dict[str, Any]) -> None:
        self.proto_out.write(json.dumps(payload, separators=(",", ":")) + "\n")
        self.proto_out.flush()

    def _stdout_delta(self) -> str:
        """New stdout text since the last stopped/eval event (delta, capped)."""
        full = self.stdout_buf.getvalue()
        delta = full[self.stdout_sent :]
        self.stdout_sent = len(full)
        text, _ = _cap_stdout(delta, STDOUT_SNIPPET_LIMIT)
        return text

    def _stdout_event_text(self) -> str:
        """Capped full stdout for exited events."""
        text, _ = _cap_stdout(self.stdout_buf.getvalue(), STDOUT_SNIPPET_LIMIT)
        return text

    def _is_user_frame(self, frame: Any) -> bool:
        if frame is None:
            return False
        if frame.f_code.co_filename != VIRTUAL_FILENAME:
            return False
        ln = frame.f_lineno
        return self.line_offset < ln <= (self.line_offset + self.user_line_count)

    def _check_run_limits(self) -> None:
        self._steps += 1
        if MAX_STEPS and self._steps >= MAX_STEPS:
            raise _TimeLimitExceeded
        if MAX_SECONDS and (self._steps & _TIME_CHECK_MASK) == 0:
            if time.monotonic() >= self._deadline:
                raise _TimeLimitExceeded
        if self._steps == 1 or (self._steps & 0x3FF) == 0:
            self._poll_stdin_nonblocking()
            if self.abort_flag:
                raise _AbortRun

    def _effective_break_line(self, user_line: int) -> int:
        """Map a breakpoint on a no-code line to the next executable user line.

        Uses the code object's line table of the compiled user module. Returns
        the original line when no better target exists.
        """
        try:
            code = compile("".join(linecache.cache[VIRTUAL_FILENAME][2]), VIRTUAL_FILENAME, "exec")
        except Exception:
            return user_line
        executable: set = set()
        # def/class header lines: they execute once (at import) in the enclosing
        # code object, so a breakpoint there can never hit inside the function.
        # Map each header line to the first executable line of the defined body,
        # like gdb which resolves such breakpoints to the next statement.
        header_map: Dict[int, int] = {}

        def collect(co: Any) -> None:
            for _, _, ln in co.co_lines():
                if ln is not None and self.line_offset < ln <= (
                    self.line_offset + self.user_line_count
                ):
                    executable.add(ln)
            for const in co.co_consts:
                if hasattr(const, "co_lines") and hasattr(const, "co_firstlineno"):
                    first = const.co_firstlineno
                    if self.line_offset < first <= (self.line_offset + self.user_line_count):
                        body_lines = [
                            l
                            for _, _, l in const.co_lines()
                            if l is not None
                            and l > first
                            and self.line_offset < l <= (
                                self.line_offset + self.user_line_count
                            )
                        ]
                        if body_lines:
                            header_map.setdefault(first, min(body_lines))
                    collect(const)

        collect(code)
        if user_line + self.line_offset in header_map:
            return header_map[user_line + self.line_offset] - self.line_offset
        best = None
        for ln in sorted(executable):
            if ln >= user_line + self.line_offset:
                best = ln
                break
        if best is None:
            return user_line
        return best - self.line_offset

    def _set_breakpoints(self, breakpoints: List[Any]) -> None:
        self.clear_all_breaks()
        for bp in breakpoints:
            if not isinstance(bp, int):
                continue
            if not (1 <= bp <= self.user_line_count):
                continue
            eff = self._effective_break_line(bp)
            self.set_break(VIRTUAL_FILENAME, eff + self.line_offset)

    def _alloc_ref(self, v: Any) -> int:
        self._refs.append(v)
        return len(self._refs) - 1

    def _capture_locals(self, frame: Any) -> Dict[str, Any]:
        self._refs = [None]
        result: Dict[str, Any] = {}
        for k, v in frame.f_locals.items():
            if k.startswith("__") and k.endswith("__"):
                continue
            if k == "self" and type.__getattribute__(type(v), "__name__") == "Solution":
                for name, value in (_instance_fields(v) or {}).items():
                    result[f"self.{name}"] = summarize_value(
                        value, self.tree_cls, self.list_cls, alloc_ref=self._alloc_ref
                    )
                continue
            result[k] = summarize_value(v, self.tree_cls, self.list_cls, alloc_ref=self._alloc_ref)
        return result

    # ------------------------------------------------------------------
    # bdb overrides
    # ------------------------------------------------------------------
    def user_line(self, frame: Any) -> None:
        self._check_run_limits()
        if not self._is_user_frame(frame):
            # Step in progress (stopframe is None): scan to the next line event
            # until we land back in user code. Keep tracing enabled.
            if self.stopframe is None:
                self._set_stopinfo(None, None)
            return
        paused_at = time.monotonic()
        try:
            self._pause(frame)
        finally:
            if self._deadline:
                self._deadline += time.monotonic() - paused_at

    def user_return(self, frame: Any, return_value: Any) -> None:
        self._check_run_limits()
        if self._stepping_out or (self._stepping and self.stopframe is frame):
            # Stepping out (or over) reached the end of this frame: hand off to
            # the caller. Stop at the caller's next line event; if the caller
            # returns without one, this handoff repeats via the return event.
            caller = frame.f_back
            if self._is_user_frame(caller):
                self._stepping = True
                self._stepping_out = False
                self._set_stopinfo(caller, None)
            elif caller is None or caller is self.botframe:
                # Let the run finish normally.
                self.set_continue()
            else:
                # Skip through non-user callers until a user frame is reached.
                self._stepping = False
                self._stepping_out = True
                self.set_return(caller)
        # Spurious return events while step-scanning (stopframe None): ignore.

    def _pause(self, frame: Any) -> None:
        """Emit a stopped event and serve commands until resume/quit."""
        if self.tree_cls is None:
            self.tree_cls = frame.f_globals.get("TreeNode")
            self.list_cls = frame.f_globals.get("ListNode")

        user_line_no = frame.f_lineno - self.line_offset
        self.emit(
            {
                "event": "stopped",
                "line": user_line_no,
                "function": frame.f_code.co_name,
                "locals": self._capture_locals(frame),
                "stdout": self._stdout_delta(),
            }
        )

        while True:
            try:
                line = self._pause_commands.popleft() if self._pause_commands else self.read_line()
            except Exception:
                line = ""
            if not line:
                # EOF from client: treat as quit.
                self.daemon_quitting = True
                self.set_quit()
                return
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception as e:
                self.emit({"event": "error", "message": f"Invalid JSON: {e}"})
                continue
            if not isinstance(msg, dict):
                self.emit({"event": "error", "message": "Expected JSON object"})
                continue
            cmd = msg.get("cmd")
            if cmd == "continue":
                self._stepping = False
                self._stepping_out = False
                self._resume_continue()
                return
            elif cmd == "stepOver":
                self._stepping = True
                self._stepping_out = False
                # Stop at the next line event in this frame or after it returns;
                # no same-line suppression, so single-line loop bodies re-stop.
                self._set_stopinfo(frame, None)
                return
            elif cmd == "stepInto":
                self._stepping = True
                self._stepping_out = False
                # Stop at the very next line event anywhere; user_line skips
                # non-user frames until user code is reached.
                self._set_stopinfo(None, None)
                return
            elif cmd == "stepOut":
                self._stepping = False
                self._stepping_out = True
                self.set_return(frame)
                return
            elif cmd == "setBreakpoints":
                bps = msg.get("breakpoints") or []
                self._set_breakpoints(bps)
            elif cmd == "eval":
                expr = msg.get("expr", "")
                try:
                    val = eval(expr, frame.f_globals, frame.f_locals)
                    self.emit(
                        {
                            "event": "evalResult",
                            "result": summarize_value(val, self.tree_cls, self.list_cls, alloc_ref=self._alloc_ref),
                        }
                    )
                except BaseException as e:
                    self.emit({"event": "evalResult", "error": f"{type(e).__name__}: {e}"})
            elif cmd == "expand":
                req_id = msg.get("reqId")
                ref = msg.get("ref")
                start = max(0, int(msg.get("start") or 0))
                count = min(128, max(1, int(msg.get("count") or 32)))
                if not isinstance(ref, int) or ref <= 0 or ref >= len(self._refs):
                    self.emit({"event": "expandResult", "reqId": req_id, "ref": ref, "value": None, "error": "Invalid or expired ref."})
                else:
                    target = self._refs[ref]
                    self.emit(
                        {
                            "event": "expandResult",
                            "reqId": req_id,
                            "ref": ref,
                            "value": summarize_value(
                                target, self.tree_cls, self.list_cls,
                                depth=0, max_depth=2, max_items=count,
                                alloc_ref=self._alloc_ref, start=start,
                            ),
                        }
                    )
            elif cmd in ("quit", "stop"):
                self.abort_reason = cmd
                self.daemon_quitting = cmd == "quit"
                self.set_quit()
                return
            elif cmd == "start":
                self.abort_reason = cmd
                self.pending_start = msg
                self.set_quit()
                return
            else:
                self.emit({"event": "error", "message": f"Unknown command while paused: {cmd}"})

    def _resume_continue(self) -> None:
        """Continue running: breakpoints only, but keep the abort tracer alive."""
        # Full bdb tracing with breakpoint support; dispatch_line below checks
        # the abort flag on every line event.
        self._set_stopinfo(self.botframe, None, -1)

    def dispatch_line(self, frame: Any) -> Any:
        """Check the async abort/limit flags before bdb's own line handling."""
        self._check_run_limits()
        return super().dispatch_line(frame)

    def break_anywhere(self, frame: Any) -> bool:
        return frame.f_code.co_filename == VIRTUAL_FILENAME

    def _traced_call(self, fn: Any, args: List[Any]) -> Any:
        """Run one user call under the debugger (call-plan path).

        Each design-problem method call is traced separately; a step that runs
        off the end of one call stops on the first user line of the next.
        """
        stepping = self._stepping or self._stepping_out
        if stepping:
            self._stepping = True
            self._stepping_out = False
            self._set_stopinfo(None, None)
        else:
            self._set_stopinfo(self.botframe, None, -1)
        sys.settrace(self.trace_dispatch if (self.breaks or stepping) else self._run_tracer)
        try:
            return fn(*args)
        finally:
            sys.settrace(None)

    # ------------------------------------------------------------------
    # Session lifecycle
    # ------------------------------------------------------------------
    def run_session(self, req: Dict[str, Any]) -> None:
        meta_data = req["metaData"]
        if isinstance(meta_data, str):
            meta = json.loads(meta_data)
        else:
            meta = meta_data
        code = req["code"]
        test_case = req.get("testCase", "")
        breakpoints = req.get("breakpoints") or []

        normalized_code = code.replace("\r\n", "\n").replace("\r", "\n")
        if normalized_code.endswith("\n"):
            user_line_count = len(normalized_code.split("\n")) - 1
            source = normalized_code
        else:
            user_line_count = len(normalized_code.split("\n"))
            source = normalized_code + "\n"

        self.line_offset = 0
        self.user_line_count = user_line_count
        self._stepping = False
        self._stepping_out = False
        self.stdout_buf = io.StringIO()
        self.stdout_sent = 0
        self.abort_flag = False
        self.abort_reason = None
        self._steps = 0
        self._deadline = 0.0
        if MAX_SECONDS:
            self._deadline = time.monotonic() + MAX_SECONDS

        # Populate linecache so bdb.set_break() and tracebacks see the virtual source.
        lines_with_nl = source.splitlines(True)
        linecache.cache[VIRTUAL_FILENAME] = (
            len(source),
            None,
            lines_with_nl,
            VIRTUAL_FILENAME,
        )

        self.reset()
        self.clear_all_breaks()
        self._set_breakpoints(breakpoints)

        try:
            compiled = compile(source, VIRTUAL_FILENAME, "exec")
        except SyntaxError as e:
            self.emit(
                {
                    "event": "exited",
                    "returnValue": None,
                    "stdout": "",
                    "error": f"SyntaxError (line {e.lineno}): {e.msg}",
                }
            )
            return

        exec_globals = get_base_globals()
        exec_globals["__name__"] = "__main__"
        plan = req.get("plan")
        if isinstance(plan, dict) and plan.get("nodeShape"):
            exec_globals["Node"] = make_node_class(plan["nodeShape"])
        self.tree_cls = exec_globals.get("TreeNode")
        self.list_cls = exec_globals.get("ListNode")

        old_stdout, old_stderr = sys.stdout, sys.stderr
        sys.stdout = self.stdout_buf
        sys.stderr = self.stdout_buf
        error_str: Optional[str] = None
        return_val: Any = None
        aborted = False
        timed_out = False
        crash_line: Optional[int] = None
        crash_func: str = ""
        crash_locals: Optional[Dict[str, Any]] = None

        self._in_run = True
        try:
            # Define Solution and deserialize test inputs without trace overhead.
            exec(compiled, exec_globals, exec_globals)
            if isinstance(plan, dict):
                # Call-plan path: decoding/encoding happen untraced inside
                # run_plan; only the user calls go through _traced_call.
                self.botframe = sys._getframe()
                self.quitting = False
                return_val = run_plan(plan, exec_globals, self._traced_call)
            else:
                # Legacy metaData path (clients that do not send a plan).
                args = deserialize_args(meta, test_case, exec_globals)
                sol = exec_globals["Solution"]()
                fn = getattr(sol, meta["name"])

                self.botframe = sys._getframe()
                self.quitting = False
                # Always keep a tracer installed so quit/start can abort a running
                # session (infinite loops) — full bdb tracing when breakpoints are
                # set, the lightweight run tracer (abort/limits only) otherwise.
                sys.settrace(self.trace_dispatch if self.breaks else self._run_tracer)
                self._set_stopinfo(self.botframe, None, -1)
                raw_res = fn(*args)
                sys.settrace(None)
                return_val = serialize_return(meta, args, raw_res, exec_globals)
        except bdb.BdbQuit:
            aborted = True
        except _AbortRun:
            aborted = True
            sys.settrace(None)
        except _TimeLimitExceeded:
            timed_out = True
            sys.settrace(None)
        except BaseException as e:
            # User code raised a BaseException (sys.exit, KeyboardInterrupt,
            # custom BaseException subclasses, or a plain Exception): report it
            # as a run error instead of killing the daemon.
            tb_lines = traceback.format_exception(type(e), e, e.__traceback__)
            error_str = "".join(tb_lines)
            tb = e.__traceback__
            user_tb = None
            while tb is not None:
                if self._is_user_frame(tb.tb_frame):
                    user_tb = tb
                tb = tb.tb_next
            if user_tb is not None:
                try:
                    uframe = user_tb.tb_frame
                    ln = user_tb.tb_lineno - self.line_offset
                    if ln >= 1:
                        crash_line = ln
                    crash_func = uframe.f_code.co_name
                    crash_locals = self._capture_locals(uframe)
                except Exception:
                    pass
        finally:
            self.quitting = True
            sys.settrace(None)
            sys.stdout = old_stdout
            sys.stderr = old_stderr
            self._in_run = False
        self._refs: List[Any] = [None]

        if self.abort_reason == "stop":
            self.emit({"event": "cancelled"})
            return
        if aborted and (self.abort_reason is not None or self.daemon_quitting):
            # Aborted by quit/start: no exited event (matches previous protocol).
            return
        if timed_out:
            self.emit(
                {
                    "event": "exited",
                    "returnValue": None,
                    "stdout": self._stdout_event_text(),
                    "error": "Time limit exceeded",
                }
            )
            return
        ev: Dict[str, Any] = {
            "event": "exited",
            "returnValue": return_val,
            "stdout": self._stdout_event_text(),
            "error": error_str,
        }
        if crash_line is not None:
            ev["line"] = crash_line
        if crash_func:
            ev["function"] = crash_func
        if crash_locals is not None:
            ev["locals"] = crash_locals
        self.emit(ev)


def run_isolated(dbg: LeetCodeDebugger, request: Dict[str, Any]) -> None:
    reader, writer = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(reader)
        try:
            dbg.run_session(request)
            with os.fdopen(writer, "wb") as channel:
                channel.write(json.dumps([dbg.daemon_quitting, dbg.pending_start]).encode() + b"\n")
                channel.write(dbg.input_buffer)
        except BaseException:
            os._exit(1)
        os._exit(0)

    os.close(writer)
    with os.fdopen(reader, "rb") as channel:
        result = channel.readline()
        dbg.input_buffer = bytearray(channel.read())
    _, status = os.waitpid(pid, 0)
    if status or not result:
        dbg.emit({"event": "exited", "error": "Python worker exited unexpectedly."})
        return
    dbg.daemon_quitting, dbg.pending_start = json.loads(result)


def main() -> None:
    proto_out = sys.stdout
    # Pre-warm LeetCode preamble imports + ListNode/TreeNode once at startup.
    get_base_globals()

    dbg = LeetCodeDebugger(proto_out)
    dbg.emit({"event": "ready"})

    while not dbg.daemon_quitting:
        if dbg.pending_start is not None:
            msg = dbg.pending_start
            dbg.pending_start = None
        else:
            raw = dbg.read_line()
            if not raw:
                break
            if not raw.strip():
                continue
            try:
                msg = json.loads(raw)
            except ValueError as error:
                dbg.emit({"event": "error", "message": f"Invalid JSON: {error}"})
                continue
            if not isinstance(msg, dict):
                dbg.emit({"event": "error", "message": "Expected JSON object"})
                continue
        cmd = msg.get("cmd")
        if cmd == "quit":
            break
        if cmd == "stop":
            dbg.emit({"event": "cancelled"})
        elif cmd == "start":
            run_isolated(dbg, msg)
        elif cmd == "eval":
            dbg.emit({"event": "error", "message": "eval outside of a paused session"})
        elif cmd in ("continue", "stepOver", "stepInto", "stepOut"):
            dbg.emit({"event": "error", "message": f"Command {cmd} requires a paused session"})
        elif cmd != "setBreakpoints":
            dbg.emit({"event": "error", "message": f"Unknown command: {cmd}"})


if __name__ == "__main__":
    main()
