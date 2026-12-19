# SPDX-License-Identifier: Apache-2.0
# Lightweight GDB Python helper for canonical DVal local-variable & eval inspection.
# Works with libstdc++ pretty-printers (if installed) and also provides direct
# serializers for STL containers and LeetCode TreeNode* / ListNode* pointers.

import glob
import itertools
import json
import math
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


def _d_int(n, t=None):
    out = {"k": "int", "v": str(int(n))}
    if t:
        out["t"] = t
    return out


def _d_float(f, t=None):
    if math.isnan(f):
        v = "NaN"
    elif math.isinf(f):
        v = "Inf" if f > 0 else "-Inf"
    else:
        v = float(f)
    out = {"k": "float", "v": v}
    if t:
        out["t"] = t
    return out


def _d_str(s, t=None):
    if len(s) > 256:
        out = {"k": "str", "v": s[:256], "len": len(s), "trunc": True}
    else:
        out = {"k": "str", "v": s}
    if t:
        out["t"] = t
    return out


def _base_type_name(t):
    try:
        t = t.strip_typedefs()
        if t.code in (gdb.TYPE_CODE_PTR, gdb.TYPE_CODE_REF):
            t = t.target().strip_typedefs()
        name = t.tag or t.name or str(t)
        for prefix in ("const ", "volatile ", "struct ", "class "):
            if name.startswith(prefix):
                name = name[len(prefix):]
        return name.strip()
    except Exception:
        return ""


def _short_cpp_type(tname):
    s = str(tname or "")
    s = s.replace("std::__cxx11::", "std::")
    s = re.sub(r", std::allocator<[^>]+>", "", s)
    s = re.sub(r", std::hash<[^>]+>, std::equal_to<[^>]+>", "", s)
    s = re.sub(r", std::less<[^>]+>", "", s)
    if len(s) > 48:
        m = re.match(r"^(std::\w+)", s)
        if m:
            return m.group(1)
        return s[:45] + "…"
    return s


def _serialize_tree_node_ptr(ptr, max_nodes=64):
    addr = int(ptr)
    if addr == 0:
        return {"k": "null", "t": "TreeNode*"}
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
                out.append({"k": "raw", "text": "<cycle>"})
                continue
            seen.add(cur_addr)
            try:
                node = cur.dereference()
                out.append(_d_int(node["val"]))
                count += 1
                q.append(node["left"])
                q.append(node["right"])
            except Exception:
                out.append({"k": "raw", "text": "<invalid>"})
    while out and out[-1] is None:
        out.pop()
    return {
        "k": "tree",
        "val": _d_int(root_val),
        "nodes": out,
        "ptr": hex(addr),
    }


def _serialize_list_node_ptr(ptr, max_nodes=64):
    addr = int(ptr)
    if addr == 0:
        return {"k": "null", "t": "ListNode*"}
    head_val = int(ptr.dereference()["val"])
    out = []
    seen = {}
    cur = ptr
    cycle_to = None
    while int(cur) != 0 and len(out) < max_nodes:
        cur_addr = int(cur)
        if cur_addr in seen:
            cycle_to = seen[cur_addr]
            break
        seen[cur_addr] = len(out)
        try:
            node = cur.dereference()
            out.append(_d_int(node["val"]))
            cur = node["next"]
        except Exception:
            out.append({"k": "raw", "text": "<invalid>"})
            break
    res = {
        "k": "list",
        "val": _d_int(head_val),
        "nodes": out,
        "ptr": hex(addr),
    }
    if cycle_to is not None:
        res["cycleTo"] = cycle_to
    return res


_REF_TABLE = [None]
_MAX_PRINTER_CHILDREN = 20000


def _alloc_ref(val):
    _REF_TABLE.append(val)
    return len(_REF_TABLE) - 1


def _with_ref(d, val, trunc):
    if trunc:
        d["ref"] = _alloc_ref(val)
    return d


def _serialize_vector(val, short_t, depth, max_items, max_depth, start):
    impl = val["_M_impl"]
    begin = impl["_M_start"]
    pointer_type = begin.type.strip_typedefs()
    if pointer_type.code != gdb.TYPE_CODE_PTR:
        return None
    finish = impl["_M_finish"]
    storage = impl["_M_end_of_storage"]
    first, last, limit = int(begin), int(finish), int(storage)
    stride = pointer_type.target().sizeof
    if (not stride or not first <= last <= limit or (not first and limit)
            or (last - first) % stride or (limit - first) % stride):
        return {"k": "unavail", "reason": "Invalid std::vector bounds"}
    total = (last - first) // stride
    end = min(total, start + max_items)
    items = [
        _serialize_val((begin + index).dereference(), depth + 1, max_items, max_depth)
        for index in range(start, end)
    ]
    return _with_ref({"k": "seq", "t": short_t, "len": total, "items": items}, val, end < total)


def _serialize_val(val, depth=0, max_items=32, max_depth=4, start=0):
    if depth >= max_depth:
        return {"k": "raw", "text": "…"}
    try:
        val_type = val.type.strip_typedefs()
    except Exception:
        return {"k": "raw", "text": str(val)}

    # Dereference C++ references
    if val_type.code == gdb.TYPE_CODE_REF:
        try:
            val = val.referenced_value()
            val_type = val.type.strip_typedefs()
        except Exception:
            return {"k": "raw", "text": str(val)}

    # LeetCode TreeNode* / ListNode* pointers & raw pointers
    if val_type.code == gdb.TYPE_CODE_PTR:
        target_name = _base_type_name(val_type)
        if target_name == "TreeNode":
            try:
                return _serialize_tree_node_ptr(val)
            except Exception:
                return {"k": "null", "t": "TreeNode*"} if int(val) == 0 else {"k": "ptr", "t": "TreeNode*", "addr": hex(int(val))}
        if target_name == "ListNode":
            try:
                return _serialize_list_node_ptr(val)
            except Exception:
                return {"k": "null", "t": "ListNode*"} if int(val) == 0 else {"k": "ptr", "t": "ListNode*", "addr": hex(int(val))}
        try:
            addr = int(val)
            if addr == 0:
                return {"k": "null", "t": _short_cpp_type(val_type)}
            return {"k": "ptr", "t": _short_cpp_type(val_type), "addr": hex(addr)}
        except Exception:
            return {"k": "raw", "t": _short_cpp_type(val_type), "text": str(val)}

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
            return {"k": "bool", "v": bool(val)}
        except Exception:
            return {"k": "raw", "text": str(val)}
    if val_type.code == gdb.TYPE_CODE_INT:
        try:
            iv = int(val)
            if val_type.name in ("char", "signed char") and 0 <= iv <= 127:
                ch = chr(iv) if 32 <= iv <= 126 else f"\\x{iv:02x}"
                return {"k": "char", "v": ch, "code": iv, "t": val_type.name}
            return _d_int(iv)
        except Exception:
            return {"k": "raw", "text": str(val)}
    if val_type.code == gdb.TYPE_CODE_FLT:
        try:
            return _d_float(float(val))
        except Exception:
            return {"k": "raw", "text": str(val)}

    # C fixed-size arrays
    if val_type.code == gdb.TYPE_CODE_ARRAY:
        try:
            lo, hi = val_type.range()
            total = hi - lo + 1
            s = min(start, total)
            end = min(total, s + max_items)
            items = [_serialize_val(val[lo + i], depth + 1, max_items, max_depth) for i in range(s, end)]
            return _with_ref({"k": "seq", "t": _short_cpp_type(val_type), "len": total, "items": items}, val, end < total)
        except Exception:
            pass

    tname = str(val_type)
    short_t = _short_cpp_type(tname)

    if _base_type_name(val_type).startswith("std::vector<"):
        try:
            vector = _serialize_vector(val, short_t, depth, max_items, max_depth, start)
            if vector is not None:
                return vector
        except gdb.MemoryError:
            return {"k": "unavail", "reason": "Unreadable std::vector"}
        except gdb.error:
            pass

    # Container adapters: std::stack / std::queue / std::priority_queue
    for prefix, sub in (("std::stack<", "stack"), ("std::queue<", "queue"), ("std::priority_queue<", "heap")):
        if prefix in tname:
            try:
                c = val["c"]
                inner = _serialize_val(c, depth, max_items, max_depth, start)
                if inner.get("k") == "seq":
                    inner["sub"] = sub
                    inner["t"] = short_t
                    return inner
            except Exception:
                pass

    # Check GDB pretty-printer (handles std::vector, std::unordered_map, std::string, std::pair, etc.)
    pp = gdb.default_visualizer(val)
    if pp is not None:
        if "basic_string" in tname:
            try:
                s = str(pp.to_string())
                if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
                    s = s[1:-1]
                return _d_str(s, "std::string")
            except Exception:
                pass
        if hasattr(pp, "children"):
            try:
                children = list(itertools.islice(pp.children(), _MAX_PRINTER_CHILDREN + 1))
                if len(children) > _MAX_PRINTER_CHILDREN:
                    return {"k": "unavail", "reason": "Container exceeds inspection limit"}
                if "unordered_map" in tname or "std::map" in tname or "std::__cxx11::map" in tname:
                    total = len(children) // 2
                    s = min(start, total)
                    end = min(total, s + max_items)
                    entries = []
                    for idx in range(s, end):
                        k = _serialize_val(children[idx * 2][1], depth + 1, max_items, max_depth)
                        v = _serialize_val(children[idx * 2 + 1][1], depth + 1, max_items, max_depth)
                        entries.append([k, v])
                    return _with_ref({"k": "map", "t": short_t, "len": total, "entries": entries}, val, end < total)
                if "unordered_set" in tname or "std::set" in tname:
                    total = len(children)
                    s = min(start, total)
                    end = min(total, s + max_items)
                    items = [_serialize_val(c[1], depth + 1, max_items, max_depth) for c in children[s:end]]
                    return _with_ref({"k": "set", "t": short_t, "len": total, "items": items}, val, end < total)
                if "vector" in tname or "deque" in tname or "std::list" in tname or "std::__cxx11::list" in tname:
                    total = len(children)
                    s = min(start, total)
                    end = min(total, s + max_items)
                    items = [_serialize_val(c[1], depth + 1, max_items, max_depth) for c in children[s:end]]
                    out = {"k": "seq", "t": short_t, "len": total, "items": items}
                    if "deque" in tname:
                        out["sub"] = "deque"
                    return _with_ref(out, val, end < total)
                if "std::tuple<" in tname:
                    items = [_serialize_val(c[1], depth + 1, max_items, max_depth) for c in children[:max_items]]
                    return {"k": "seq", "sub": "tuple", "t": short_t, "len": len(children), "items": items}
                summary = pp.to_string() if hasattr(pp, "to_string") else None
                if summary is None and children:
                    total = len(children)
                    s = min(start, total)
                    end = min(total, s + max_items)
                    fields = [[str(name), _serialize_val(child, depth + 1, max_items, max_depth)] for name, child in children[s:end]]
                    return _with_ref({"k": "struct", "t": short_t, "fields": fields}, val, end < total)
            except Exception:
                pass
        if hasattr(pp, "to_string"):
            try:
                summary = pp.to_string()
                if summary is not None:
                    return {"k": "raw", "t": short_t, "text": str(summary)}
            except Exception:
                pass

    # Plain aggregates without a printer (std::pair, user structs)
    if val_type.code == gdb.TYPE_CODE_STRUCT:
        try:
            fields = [f for f in val_type.fields() if f.name and not f.is_base_class and not getattr(f, "artificial", False)]
            if fields:
                total = len(fields)
                s = min(start, total)
                end = min(total, s + max_items)
                f_out = [[f.name, _serialize_val(val[f.name], depth + 1, max_items, max_depth)] for f in fields[s:end]]
                return _with_ref({"k": "struct", "t": short_t or "struct", "fields": f_out}, val, end < total)
        except Exception:
            pass

    return {"k": "raw", "t": short_t, "text": str(val)}


# Compiler-generated range-for temporaries (clang: __range1/__begin1/__end1,
# GCC: __for_range/__for_begin/__for_end).
_ARTIFICIAL_LOCAL_RE = re.compile(r"^__(?:for_)?(?:range|begin|end)\d*$")


def _is_artificial_symbol(sym):
    if getattr(sym, "is_artificial", False):
        return True
    return bool(_ARTIFICIAL_LOCAL_RE.match(sym.name or ""))


def _input_array(frame, value):
    try:
        pointer = value.type.strip_typedefs()
        if pointer.code != gdb.TYPE_CODE_PTR or not int(value):
            return value
        caller = frame.older()
        if caller is None or caller.name() != "main":
            return value
        for symbol in caller.block():
            if not symbol.is_variable or not symbol.name:
                continue
            if not symbol.name.startswith("_arg_") or not symbol.name.endswith("_storage"):
                continue
            storage = symbol.value(caller)
            array = storage.type.strip_typedefs()
            if array.code != gdb.TYPE_CODE_ARRAY or array.target() != pointer.target():
                continue
            if int(storage.address) == int(value):
                return storage
    except (gdb.error, ValueError, TypeError, RuntimeError):
        pass
    return value


def _solution_members(frame, variables):
    try:
        receiver = frame.read_var("this")
        if _base_type_name(receiver.type) != "Solution" or not int(receiver):
            return
        instance = receiver.dereference()
        fields = instance.type.strip_typedefs().fields()
    except (gdb.error, ValueError, TypeError, RuntimeError):
        return
    for field in fields:
        if not field.name or field.is_base_class or getattr(field, "artificial", False):
            continue
        name = f"this->{field.name}"
        try:
            variables[name] = _serialize_val(instance[field.name])
        except Exception as error:
            variables[name] = {"k": "unavail", "reason": str(error)}


class LcLocalsCommand(gdb.Command):
    """Print current frame locals and args as compact JSON prefixed with LC_JSON:"""

    def __init__(self):
        super().__init__("lc-locals", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        global _REF_TABLE
        _REF_TABLE = [None]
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
                        if sym.is_argument:
                            val = _input_array(frame, val)
                        variables[sym.name] = _serialize_val(val)
                    except Exception as e:
                        variables[sym.name] = {"k": "unavail", "reason": str(e)}
            if block.function is not None:
                break
            block = block.superblock

        _solution_members(frame, variables)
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


class LcExpandCommand(gdb.Command):
    """Expand a truncated DVal ref: lc-expand <ref> <start> <count>."""

    def __init__(self):
        super().__init__("lc-expand", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        parts = arg.strip().split()
        try:
            ref = int(parts[0])
            start = max(0, int(parts[1])) if len(parts) > 1 else 0
            count = min(128, max(1, int(parts[2]))) if len(parts) > 2 else 32
            if ref <= 0 or ref >= len(_REF_TABLE):
                gdb.write("LC_EXPAND_ERR:" + json.dumps("Invalid or expired ref.", separators=(",", ":")) + "\n")
                return
            res = _serialize_val(_REF_TABLE[ref], depth=0, max_items=count, max_depth=3, start=start)
            gdb.write("LC_EXPAND:" + json.dumps(res, separators=(",", ":")) + "\n")
        except Exception as e:
            gdb.write("LC_EXPAND_ERR:" + json.dumps(str(e), separators=(",", ":")) + "\n")


LcLocalsCommand()
LcEvalCommand()
LcExpandCommand()
