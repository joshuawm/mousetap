# SPDX-License-Identifier: GPL-2.0-or-later
# Lightweight GDB Python helper for clean JSON local-variable & eval inspection.
# Works with libstdc++ pretty-printers (if installed) and also provides direct
# serializers for STL containers and LeetCode TreeNode* / ListNode* pointers.

import glob
import json
import re
import sys
import gdb

# Try to register system libstdc++ pretty-printers (Alpine gcc-gdb package)
_printers_loaded = False
for pattern in [
    "/usr/share/gcc-*/python",
    "/usr/share/gcc/python",
]:
    for path in sorted(glob.glob(pattern)):
        if path not in sys.path:
            sys.path.insert(0, path)
        try:
            from libstdcxx.v6.printers import register_libstdcxx_printers
            register_libstdcxx_printers(None)
            _printers_loaded = True
            break
        except Exception:
            pass
    if _printers_loaded:
        break


def _base_type_name(t):
    try:
        t = t.strip_typedefs()
        if t.code in (gdb.TYPE_CODE_PTR, gdb.TYPE_CODE_REF):
            t = t.target().strip_typedefs()
        name = t.tag or t.name or str(t)
        # Strip const/volatile qualifiers
        for prefix in ("const ", "volatile ", "struct ", "class "):
            if name.startswith(prefix):
                name = name[len(prefix):]
        return name.strip()
    except Exception:
        return ""


def _serialize_tree_node_ptr(ptr, max_nodes=64):
    addr = int(ptr)
    if addr == 0:
        return None
    root_val = int(ptr.dereference()["val"])
    out = []
    q = [ptr]
    seen = set()
    head = 0
    count = 0
    while head < len(q) and count < max_nodes:
        cur = q[head]
        head += 1
        cur_addr = int(cur)
        if cur_addr == 0:
            out.append(None)
        else:
            if cur_addr in seen:
                out.append("<cycle>")
                continue
            seen.add(cur_addr)
            try:
                node = cur.dereference()
                out.append(int(node["val"]))
                count += 1
                q.append(node["left"])
                q.append(node["right"])
            except Exception:
                out.append("<invalid>")
    while out and out[-1] is None:
        out.pop()
    return {
        "$type": "TreeNode",
        "val": root_val,
        "tree": out,
    }


def _serialize_list_node_ptr(ptr, max_nodes=64):
    addr = int(ptr)
    if addr == 0:
        return None
    head_val = int(ptr.dereference()["val"])
    out = []
    seen = set()
    cur = ptr
    while int(cur) != 0 and len(out) < max_nodes:
        cur_addr = int(cur)
        if cur_addr in seen:
            out.append("<cycle>")
            break
        seen.add(cur_addr)
        try:
            node = cur.dereference()
            out.append(int(node["val"]))
            cur = node["next"]
        except Exception:
            out.append("<invalid>")
            break
    if int(cur) != 0 and len(out) >= max_nodes:
        out.append("...")
    return {
        "$type": "ListNode",
        "val": head_val,
        "list": out,
    }


def _serialize_val(val, depth=0, max_items=32):
    if depth > 4:
        return "..."
    try:
        val_type = val.type.strip_typedefs()
    except Exception:
        return str(val)

    # Dereference C++ references
    if val_type.code == gdb.TYPE_CODE_REF:
        try:
            val = val.referenced_value()
            val_type = val.type.strip_typedefs()
        except Exception:
            return str(val)

    # LeetCode TreeNode* / ListNode* pointers
    if val_type.code == gdb.TYPE_CODE_PTR:
        target_name = _base_type_name(val_type)
        if target_name == "TreeNode":
            try:
                return _serialize_tree_node_ptr(val)
            except Exception:
                return None if int(val) == 0 else str(val)
        if target_name == "ListNode":
            try:
                return _serialize_list_node_ptr(val)
            except Exception:
                return None if int(val) == 0 else str(val)
        try:
            if int(val) == 0:
                return None
        except Exception:
            pass

    # LeetCode TreeNode / ListNode by value
    if val_type.code == gdb.TYPE_CODE_STRUCT:
        sname = _base_type_name(val_type)
        if sname == "TreeNode" and val.address is not None:
            try:
                return _serialize_tree_node_ptr(val.address)
            except Exception:
                pass
        if sname == "ListNode" and val.address is not None:
            try:
                return _serialize_list_node_ptr(val.address)
            except Exception:
                pass

    # Primitives
    if val_type.code == gdb.TYPE_CODE_BOOL:
        try:
            return bool(val)
        except Exception:
            return str(val)
    if val_type.code == gdb.TYPE_CODE_INT:
        try:
            return int(val)
        except Exception:
            return str(val)
    if val_type.code == gdb.TYPE_CODE_FLT:
        try:
            return float(val)
        except Exception:
            return str(val)

    # Check GDB pretty-printer first (handles std::vector, std::unordered_map, std::string, etc.)
    pp = gdb.default_visualizer(val)
    if pp is not None:
        tname = str(val_type)
        # std::string
        if "basic_string" in tname:
            try:
                s = str(pp.to_string())
                if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
                    s = s[1:-1]
                return s[:256] + "..." if len(s) > 256 else s
            except Exception:
                pass
        # Sequence or map via children()
        if hasattr(pp, "children"):
            try:
                children = list(pp.children())
                # libstdc++ unordered_map / map printer yields alternating [key], [val]
                if "unordered_map" in tname or "std::map" in tname or "std::__cxx11::map" in tname:
                    out = {}
                    i = 0
                    emitted = 0
                    while i + 1 < len(children):
                        if emitted >= max_items:
                            out["..."] = f"({(len(children) // 2) - max_items} more)"
                            break
                        k = _serialize_val(children[i][1], depth + 1, max_items)
                        v = _serialize_val(children[i + 1][1], depth + 1, max_items)
                        out[str(k)] = v
                        i += 2
                        emitted += 1
                    return out
                if "unordered_set" in tname or "std::set" in tname:
                    items = [_serialize_val(c[1], depth + 1, max_items) for c in children[:max_items]]
                    if len(children) > max_items:
                        items.append(f"... ({len(children) - max_items} more)")
                    return {"$type": "set", "items": items}
                if "vector" in tname or "deque" in tname or "list" in tname:
                    items = [_serialize_val(c[1], depth + 1, max_items) for c in children[:max_items]]
                    if len(children) > max_items:
                        items.append(f"... ({len(children) - max_items} more)")
                    return items
                # Struct-like printers (e.g. std::pair yields first/second and
                # its to_string() is None): serialize as {field: value}.
                summary = pp.to_string() if hasattr(pp, "to_string") else None
                if summary is None and children:
                    return {
                        str(name): _serialize_val(child, depth + 1, max_items)
                        for name, child in children[:max_items]
                    }
            except Exception:
                pass
        if hasattr(pp, "to_string"):
            try:
                summary = pp.to_string()
                if summary is not None:
                    return str(summary)
            except Exception:
                pass

    # Plain aggregates without a printer (std::pair from older libstdc++,
    # user structs): {field: value} instead of GDB's brace dump.
    if val_type.code == gdb.TYPE_CODE_STRUCT:
        try:
            fields = [f for f in val_type.fields() if f.name and not f.is_base_class and not getattr(f, "artificial", False)]
            if 0 < len(fields) <= max_items:
                return {f.name: _serialize_val(val[f.name], depth + 1, max_items) for f in fields}
        except Exception:
            pass

    # Fallback: manual std::vector inspection if pretty-printers weren't loaded
    tname = str(val_type)
    if "std::vector<" in tname:
        try:
            impl = val["_M_impl"]
            start = impl["_M_start"]
            finish = impl["_M_finish"]
            n = int(finish - start)
            if 0 <= n <= 10000:
                limit = min(n, max_items)
                items = [_serialize_val((start + i).dereference(), depth + 1, max_items) for i in range(limit)]
                if n > max_items:
                    items.append(f"... ({n - max_items} more)")
                return items
        except Exception:
            pass

    return str(val)


# Compiler-generated range-for temporaries (clang: __range1/__begin1/__end1,
# GCC: __for_range/__for_begin/__for_end).
_ARTIFICIAL_LOCAL_RE = re.compile(r"^__(?:for_)?(?:range|begin|end)\d*$")


def _is_artificial_symbol(sym):
    if getattr(sym, "is_artificial", False):
        return True
    return bool(_ARTIFICIAL_LOCAL_RE.match(sym.name or ""))


class LcLocalsCommand(gdb.Command):
    """Print current frame locals and args as compact JSON prefixed with LC_JSON:"""

    def __init__(self):
        super().__init__("lc-locals", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        frame = gdb.selected_frame()
        sal = frame.find_sal()
        block = frame.block()
        variables = {}
        while block is not None and not block.is_global and not block.is_static:
            for sym in block:
                if (sym.is_argument or sym.is_variable) and sym.name not in variables:
                    if _is_artificial_symbol(sym):
                        continue
                    if not sym.is_argument and sym.line and sal.line and sym.line >= sal.line:
                        continue
                    if sym.name == "this":
                        try:
                            if _base_type_name(sym.value(frame).type) == "Solution":
                                continue
                        except Exception:
                            pass
                    try:
                        val = sym.value(frame)
                        variables[sym.name] = _serialize_val(val)
                    except Exception as e:
                        variables[sym.name] = f"<err: {e}>"
            if block.function is not None:
                break
            block = block.superblock

        payload = {
            "func": frame.name(),
            "file": sal.symtab.filename if sal.symtab else None,
            "line": sal.line,
            "printers": _printers_loaded,
            "locals": variables,
        }
        gdb.write("LC_JSON:" + json.dumps(payload, separators=(",", ":")) + "\n")


class LcEvalCommand(gdb.Command):
    """Evaluate a C++ expression in the selected frame and print LC_EVAL:<json>."""

    def __init__(self):
        super().__init__("lc-eval", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        expr = arg.strip()
        try:
            val = gdb.parse_and_eval(expr)
            res = _serialize_val(val)
            gdb.write("LC_EVAL:" + json.dumps(res, separators=(",", ":")) + "\n")
        except Exception as e:
            gdb.write("LC_EVAL_ERR:" + json.dumps(str(e), separators=(",", ":")) + "\n")


LcLocalsCommand()
LcEvalCommand()
