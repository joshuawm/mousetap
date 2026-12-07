#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Resident Python debug daemon for LeetCode problems (stdlib only).

Protocol: line-delimited JSON over stdin/stdout.
Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
Events:   ready, stopped, evalResult, exited, error.
"""

import bdb
import io
import json
import linecache
import sys
import traceback
from typing import Any, Dict, List, Optional, Tuple

from harness import deserialize_args, get_base_globals, serialize_return

VIRTUAL_FILENAME = "<leetcode_solution>"


def _serialize_tree_summary(node: Any, max_nodes: int = 64) -> List[Any]:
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
                out.append("<cycle>")
                continue
            seen.add(id(cur))
            out.append(cur.val)
            count += 1
            q.append(cur.left)
            q.append(cur.right)
    while out and out[-1] is None:
        out.pop()
    return out


def _serialize_list_summary(node: Any, max_nodes: int = 64) -> List[Any]:
    out: List[Any] = []
    seen = set()
    cur = node
    while cur is not None and len(out) < max_nodes:
        if id(cur) in seen:
            out.append("<cycle>")
            break
        seen.add(id(cur))
        out.append(cur.val)
        cur = cur.next
    if cur is not None and len(out) >= max_nodes:
        out.append("...")
    return out


def summarize_value(
    val: Any,
    tree_cls: Any = None,
    list_cls: Any = None,
    depth: int = 0,
    max_depth: int = 3,
    max_items: int = 32,
    seen: Optional[set] = None,
) -> Any:
    """Safely convert any Python value into a JSON-serializable summary."""
    if val is None or isinstance(val, (bool, int, float, str)):
        if isinstance(val, str) and len(val) > 256:
            return val[:256] + "..."
        return val

    if tree_cls is not None and isinstance(val, tree_cls):
        return {
            "$type": "TreeNode",
            "val": val.val,
            "tree": _serialize_tree_summary(val),
        }

    if list_cls is not None and isinstance(val, list_cls):
        return {
            "$type": "ListNode",
            "val": val.val,
            "list": _serialize_list_summary(val),
        }

    if depth >= max_depth:
        try:
            r = repr(val)
            return r[:120] + "..." if len(r) > 120 else r
        except Exception:
            return f"<{type(val).__name__}>"

    if seen is None:
        seen = set()
    obj_id = id(val)
    if obj_id in seen:
        return "<cycle>"

    if isinstance(val, (list, tuple)):
        seen.add(obj_id)
        try:
            items = [
                summarize_value(x, tree_cls, list_cls, depth + 1, max_depth, max_items, seen)
                for x in val[:max_items]
            ]
            if len(val) > max_items:
                items.append(f"... ({len(val) - max_items} more)")
            return items
        finally:
            seen.discard(obj_id)

    if isinstance(val, set):
        seen.add(obj_id)
        try:
            lst = list(val)
            items = [
                summarize_value(x, tree_cls, list_cls, depth + 1, max_depth, max_items, seen)
                for x in lst[:max_items]
            ]
            if len(lst) > max_items:
                items.append(f"... ({len(lst) - max_items} more)")
            return {"$type": "set", "items": items}
        finally:
            seen.discard(obj_id)

    if isinstance(val, dict):
        seen.add(obj_id)
        try:
            out: Dict[str, Any] = {}
            for i, (k, v) in enumerate(val.items()):
                if i >= max_items:
                    out["..."] = f"({len(val) - max_items} more)"
                    break
                out[str(k)] = summarize_value(
                    v, tree_cls, list_cls, depth + 1, max_depth, max_items, seen
                )
            return out
        finally:
            seen.discard(obj_id)

    try:
        r = repr(val)
        if len(r) > 160:
            r = r[:160] + "..."
        return r
    except Exception:
        return f"<{type(val).__name__}>"


class LeetCodeDebugger(bdb.Bdb):
    def __init__(self, proto_in: io.TextIOBase, proto_out: io.TextIOBase):
        super().__init__()
        self.proto_in = proto_in
        self.proto_out = proto_out
        self.line_offset = 0
        self.user_line_count = 0
        self.stdout_buf = io.StringIO()
        self.tree_cls: Any = None
        self.list_cls: Any = None
        self.daemon_quitting = False
        self.pending_start: Optional[Dict[str, Any]] = None
        self._stepping_out = False

    def emit(self, payload: Dict[str, Any]) -> None:
        self.proto_out.write(json.dumps(payload, separators=(",", ":")) + "\n")
        self.proto_out.flush()

    def _is_user_frame(self, frame: Any) -> bool:
        if frame is None:
            return False
        if frame.f_code.co_filename != VIRTUAL_FILENAME:
            return False
        ln = frame.f_lineno
        return self.line_offset < ln <= (self.line_offset + self.user_line_count)

    def _capture_locals(self, frame: Any) -> Dict[str, Any]:
        result: Dict[str, Any] = {}
        for k, v in frame.f_locals.items():
            if k.startswith("__") and k.endswith("__"):
                continue
            if k == "self" and type(v).__name__ == "Solution":
                continue
            result[k] = summarize_value(v, self.tree_cls, self.list_cls)
        return result

    def user_line(self, frame: Any) -> None:
        if not self._is_user_frame(frame):
            # Never stop in harness preamble/epilogue or stdlib.
            self.set_continue()
            return

        # Lazy-resolve TreeNode / ListNode classes from the running module globals.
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
                "stdout": self.stdout_buf.getvalue(),
            }
        )

        # Wait for the next debugger command while paused on this frame.
        while True:
            raw = self.proto_in.readline()
            if not raw:
                self.daemon_quitting = True
                self.set_quit()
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
                self._stepping_out = False
                self.set_continue()
                return
            elif cmd == "stepOver":
                self._stepping_out = False
                self.set_next(frame)
                return
            elif cmd == "stepInto":
                self._stepping_out = False
                self.set_step()
                return
            elif cmd == "stepOut":
                self._stepping_out = True
                self.set_return(frame)
                return
            elif cmd == "setBreakpoints":
                bps = msg.get("breakpoints") or []
                self.clear_all_breaks()
                for bp in bps:
                    if isinstance(bp, int) and 1 <= bp <= self.user_line_count:
                        self.set_break(VIRTUAL_FILENAME, bp + self.line_offset)
            elif cmd == "eval":
                expr = msg.get("expr", "")
                try:
                    val = eval(expr, frame.f_globals, frame.f_locals)
                    self.emit(
                        {
                            "event": "evalResult",
                            "result": summarize_value(val, self.tree_cls, self.list_cls),
                        }
                    )
                except Exception as e:
                    self.emit({"event": "evalResult", "error": f"{type(e).__name__}: {e}"})
            elif cmd == "quit":
                self.daemon_quitting = True
                self.set_quit()
                return
            elif cmd == "start":
                self.pending_start = msg
                self.set_quit()
                return
            else:
                self.emit({"event": "error", "message": f"Unknown command while paused: {cmd}"})

    def user_return(self, frame: Any, return_value: Any) -> None:
        if self._stepping_out:
            self._stepping_out = False
            caller = frame.f_back
            if self._is_user_frame(caller):
                self.set_step()
            else:
                self.set_continue()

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
        self._stepping_out = False
        self.stdout_buf = io.StringIO()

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
        for bp in breakpoints:
            if isinstance(bp, int) and 1 <= bp <= self.user_line_count:
                self.set_break(VIRTUAL_FILENAME, bp)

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
        self.tree_cls = exec_globals.get("TreeNode")
        self.list_cls = exec_globals.get("ListNode")

        old_stdout, old_stderr = sys.stdout, sys.stderr
        sys.stdout = self.stdout_buf
        sys.stderr = self.stdout_buf
        error_str: Optional[str] = None
        return_val: Any = None
        aborted = False

        try:
            # Define Solution and deserialize test inputs without trace overhead.
            exec(compiled, exec_globals, exec_globals)
            args = deserialize_args(meta, test_case, exec_globals)
            sol = exec_globals["Solution"]()
            fn = getattr(sol, meta["name"])

            self.botframe = sys._getframe()
            if self.breaks:
                sys.settrace(self.trace_dispatch)
                self.set_continue()
            raw_res = fn(*args)
            sys.settrace(None)
            return_val = serialize_return(meta, args, raw_res, exec_globals)
        except bdb.BdbQuit:
            aborted = True
        except Exception as e:
            tb_lines = traceback.format_exception(type(e), e, e.__traceback__)
            error_str = "".join(tb_lines)
        finally:
            self.quitting = True
            sys.settrace(None)
            sys.stdout = old_stdout
            sys.stderr = old_stderr

        if not aborted or self.pending_start is None:
            self.emit(
                {
                    "event": "exited",
                    "returnValue": return_val,
                    "stdout": self.stdout_buf.getvalue(),
                    "error": error_str,
                }
            )


def main() -> None:
    proto_in = sys.stdin
    proto_out = sys.stdout
    # Pre-warm LeetCode preamble imports + ListNode/TreeNode once at startup.
    get_base_globals()
    dbg = LeetCodeDebugger(proto_in, proto_out)
    dbg.emit({"event": "ready"})

    while not dbg.daemon_quitting:
        if dbg.pending_start is not None:
            msg = dbg.pending_start
            dbg.pending_start = None
        else:
            raw = proto_in.readline()
            if not raw:
                break
            raw = raw.strip()
            if not raw:
                continue
            try:
                msg = json.loads(raw)
            except Exception as e:
                dbg.emit({"event": "error", "message": f"Invalid JSON: {e}"})
                continue

        cmd = msg.get("cmd")
        if cmd == "start":
            try:
                dbg.run_session(msg)
            except Exception as e:
                dbg.emit(
                    {
                        "event": "exited",
                        "returnValue": None,
                        "stdout": "",
                        "error": f"{type(e).__name__}: {e}",
                    }
                )
        elif cmd == "quit":
            break
        else:
            dbg.emit({"event": "error", "message": f"Unknown command: {cmd}"})


if __name__ == "__main__":
    main()
