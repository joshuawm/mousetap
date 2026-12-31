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


_MAX_STRING_CHARS = 256


def _serialize_string(value):
    # str(LazyString) includes GDB's escaping and repeated-character summaries.
    # Read at most four UTF-8 bytes per preview character.
    if isinstance(value, gdb.LazyString) and value.length >= 0:
        length = value.length
        preview = min(length, 4 * _MAX_STRING_CHARS)
        text = value.value().string(length=preview, errors="replace") if preview else ""
    else:
        text = str(value)
        length = len(text)
    out = {"k": "str", "t": "std::string", "v": text[:_MAX_STRING_CHARS]}
    if len(text) > _MAX_STRING_CHARS:
        out.update(len=length, trunc=True)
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
    s = str(tname or "").replace("_lc_string ", "char *")
    s = s.replace("std::__cxx11::", "std::")
    s = re.sub(r"std::basic_string<char, std::char_traits<char>, std::allocator<char>\s*>", "std::string", s)
    s = re.sub(r", std::allocator<[^<>]+>\s*", "", s)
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
    result = {"k": "tree", "val": _d_int(root_val), "nodes": out, "ptr": hex(addr)}
    if any(int(child) for child in q[head:]):
        result["trunc"] = True
    return result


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
    elif int(cur) in seen and len(out) == max_nodes:
        res["cycleTo"] = seen[int(cur)]
    elif int(cur):
        res["trunc"] = True
    return res


_REF_TABLE = [None]
_MAX_PRINTER_CHILDREN = 20000
_CONTAINER_ADAPTERS = {"std::stack": "stack", "std::queue": "queue", "std::priority_queue": "heap"}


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
    finish = impl["_M_finish"]
    storage = impl["_M_end_of_storage"]
    packed = begin.type.strip_typedefs().code != gdb.TYPE_CODE_PTR
    if packed:
        if val.type.strip_typedefs().template_argument(0).code != gdb.TYPE_CODE_BOOL:
            return None
        # libstdc++ stores vector<bool> as words with a bit offset at the end.
        offset = int(finish["_M_offset"])
        begin, finish = begin["_M_p"], finish["_M_p"]
    pointer_type = begin.type.strip_typedefs()
    first, last, limit = int(begin), int(finish), int(storage)
    stride = pointer_type.target().sizeof
    if (not stride or not first <= last <= limit or (not first and limit)
            or (last - first) % stride or (limit - first) % stride):
        return {"k": "unavail", "reason": "Invalid std::vector bounds"}
    total = (last - first) // stride
    if packed:
        bits = stride * 8
        if not 0 <= offset < bits or (offset and last == limit):
            return {"k": "unavail", "reason": "Invalid std::vector<bool> bounds"}
        total = total * bits + offset
        items = [
            {"k": "bool", "v": bool(int(begin[i // bits]) & (1 << (i % bits)))}
            for i in range(start, min(total, start + max_items))
        ]
    else:
        items = [
            _serialize_val((begin + i).dereference(), depth + 1, max_items, max_depth)
            for i in range(start, min(total, start + max_items))
        ]
    end = start + len(items)
    return _with_ref({"k": "seq", "t": short_t, "len": total, "items": items}, val, end < total)


def _printer_size(val, outer):
    # Read the count without enumerating all nodes. Printers still own the
    # traversal and the node representation, including duplicate map keys.
    try:
        if outer in ("std::map", "std::multimap", "std::set", "std::multiset"):
            return int(val["_M_t"]["_M_impl"]["_M_node_count"])
        if outer in ("std::unordered_map", "std::unordered_multimap", "std::unordered_set", "std::unordered_multiset"):
            return int(val["_M_h"]["_M_element_count"])
        if outer == "std::list":
            return int(val["_M_impl"]["_M_node"]["_M_size"])
        if outer == "std::deque":
            first = val["_M_impl"]["_M_start"]
            last = val["_M_impl"]["_M_finish"]
            blocks = int(last["_M_node"] - first["_M_node"])
            capacity = int(first["_M_last"] - first["_M_first"])
            return blocks * capacity + int(last["_M_cur"] - last["_M_first"]) - int(first["_M_cur"] - first["_M_first"])
    except (gdb.error, RuntimeError, TypeError):
        pass
    return None


def _serialize_c_string(ptr):
    if not int(ptr):
        return {"k": "null", "t": "char*"}
    data = bytearray()
    try:
        for i in range(4 * _MAX_STRING_CHARS):
            byte = int(ptr[i]) & 0xff
            if not byte:
                break
            data.append(byte)
    except gdb.error:
        return {"k": "unavail", "reason": "Unreadable C string"}
    text = data.decode("utf-8", "replace")
    out = {"k": "str", "t": "char*", "v": text[:_MAX_STRING_CHARS]}
    if len(text) > _MAX_STRING_CHARS or len(data) == 4 * _MAX_STRING_CHARS:
        out["trunc"] = True
    return out


def _serialize_val(val, depth=0, max_items=32, max_depth=4, start=0):
    # Keep scalars at the depth boundary. A zero-size container preview
    # records its length and a reference for explicit expansion.
    if depth >= max_depth:
        max_items = 0
    if type(val) is bool:  # Some printers return native Python values.
        return {"k": "bool", "v": val}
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
            if val_type.target().name == "_lc_string":
                items = [_serialize_c_string(val[lo + i]) for i in range(s, end)]
            else:
                items = [_serialize_val(val[lo + i], depth + 1, max_items, max_depth) for i in range(s, end)]
            return _with_ref({"k": "seq", "t": _short_cpp_type(val_type), "len": total, "items": items}, val, end < total)
        except Exception:
            pass

    short_t = _short_cpp_type(val_type)
    # Dispatch on the outer type only. Template arguments such as the
    # basic_string in vector<string> describe the children.
    outer = _base_type_name(val_type).partition("<")[0]
    outer = outer.replace("std::__cxx11::", "std::").replace("std::__debug::", "std::")

    if outer == "std::vector":
        try:
            vector = _serialize_vector(val, short_t, depth, max_items, max_depth, start)
            if vector is not None:
                return vector
        except gdb.MemoryError:
            return {"k": "unavail", "reason": "Unreadable std::vector"}
        except gdb.error:
            pass

    if outer == "std::array":
        try:
            if int(val_type.template_argument(1)) == 0:
                return {"k": "seq", "t": short_t, "len": 0, "items": []}
            array = _serialize_val(val["_M_elems"], depth, max_items, max_depth, start)
            array["t"] = short_t
            return array
        except gdb.error:
            pass

    if outer in _CONTAINER_ADAPTERS:
        try:
            inner = _serialize_val(val["c"], depth, max_items, max_depth, start)
            if inner.get("k") == "seq":
                inner["sub"] = _CONTAINER_ADAPTERS[outer]
                inner["t"] = short_t
                return inner
        except Exception:
            pass

    # Check GDB pretty-printer (handles std::vector, std::unordered_map, std::string, std::pair, etc.)
    pp = gdb.default_visualizer(val)
    if pp is not None:
        if outer in ("std::basic_string", "std::basic_string_view"):
            try:
                return _serialize_string(pp.to_string())
            except Exception:
                pass
        if hasattr(pp, "children"):
            try:
                hint = pp.display_hint() if hasattr(pp, "display_hint") else None
                is_map = hint == "map" or outer in ("std::map", "std::multimap", "std::unordered_map", "std::unordered_multimap")
                width = 2 if is_map else 1
                total = _printer_size(val, outer)
                if total is None:
                    children = list(itertools.islice(pp.children(), _MAX_PRINTER_CHILDREN + 1))
                    if len(children) > _MAX_PRINTER_CHILDREN:
                        return {"k": "unavail", "reason": "Container exceeds inspection limit"}
                    if len(children) % width:
                        return {"k": "unavail", "reason": "Incomplete map entry"}
                    total = len(children) // width
                    page = children[start * width:(start + max_items) * width]
                else:
                    if not 0 <= total <= (1 << 53) - 1:
                        return {"k": "unavail", "reason": "Invalid container size"}
                    end = min(total, start + max_items)
                    page = list(itertools.islice(pp.children(), start * width, end * width)) if end > start else []
                    if len(page) != max(0, end - start) * width:
                        return {"k": "unavail", "reason": "Incomplete container page"}
                end = start + len(page) // width
                if is_map:
                    entries = []
                    for idx in range(0, len(page), 2):
                        k = _serialize_val(page[idx][1], depth + 1, max_items, max_depth)
                        v = _serialize_val(page[idx + 1][1], depth + 1, max_items, max_depth)
                        entries.append([k, v])
                    return _with_ref({"k": "map", "t": short_t, "len": total, "entries": entries}, val, end < total)
                is_set = outer in ("std::set", "std::multiset", "std::unordered_set", "std::unordered_multiset")
                if is_set or hint == "array" or outer in ("std::vector", "std::deque", "std::list", "std::forward_list", "std::tuple"):
                    items = [_serialize_val(child, depth + 1, max_items, max_depth) for _, child in page]
                    out = {"k": "set" if is_set else "seq", "t": short_t, "len": total, "items": items}
                    if outer in ("std::deque", "std::tuple"):
                        out["sub"] = outer[5:]
                    return _with_ref(out, val, end < total)
                if total:
                    fields = [[str(name), _serialize_val(child, depth + 1, max_items, max_depth)] for name, child in page]
                    return _with_ref({"k": "struct", "t": short_t, "len": total, "fields": fields}, val, end < total)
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
                return _with_ref({"k": "struct", "t": short_t or "struct", "len": total, "fields": f_out}, val, end < total)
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
            res = _serialize_val(_input_array(gdb.selected_frame(), val))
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
