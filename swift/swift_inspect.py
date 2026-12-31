# SPDX-License-Identifier: Apache-2.0
"""GDB Python inspector for the LeetCode Swift debugger (canonical DVal output).

Provides gdb commands `lc-locals` and `lc-eval` that emit DVal JSON summaries
for Swift 6 DWARF variables:
  - Scalars (Int, Double, Bool)
  - Swift.String (small inline strings and native/immortal heap buffers)
  - Swift.Array<Int>, Array<Double>, Array<String>, Array<[Int]>, Array<[String]>
  - Swift.Dictionary<Int/String, Int/String>
  - LeetCode ListNode / TreeNode classes and plain structs
"""

import json
import math
import re
import struct
import gdb

MAX_ITEMS = 32
MAX_DEPTH = 3


def _d_int(n):
    return {"k": "int", "v": str(int(n))}


def _d_float(f):
    if math.isnan(f):
        return {"k": "float", "v": "NaN"}
    if math.isinf(f):
        return {"k": "float", "v": "Inf" if f > 0 else "-Inf"}
    return {"k": "float", "v": float(f)}


def _read_u64(addr):
    inf = gdb.selected_inferior()
    return struct.unpack("<Q", bytes(inf.read_memory(addr, 8)))[0]


def _read_bytes(addr, n):
    inf = gdb.selected_inferior()
    return bytes(inf.read_memory(addr, n))


def _decode_swift_string_dval(addr):
    """Decode small strings inline and bound reads of large UTF-8 buffers."""
    try:
        raw = _read_bytes(addr, 16)
        w0, w1 = struct.unpack("<QQ", raw)
        if w1 & (1 << 61):
            length = (w1 >> 56) & 0x0F
            return {"k": "str", "v": raw[:length].decode("utf-8", "replace")}
        count = w0 & 0x0000FFFFFFFFFFFF
        if not count:
            return {"k": "str", "v": ""}
        ptr = w1 & 0x0000FFFFFFFFFFFF
        if ptr:
            # One extra byte guarantees that a partial final code point falls
            # beyond the 256 characters displayed, including non-BMP strings.
            size = min(count, 4 * 256 + 1)
            offsets = (0, 32) if (w1 >> 62) == 3 else (32,)
            for offset in offsets:
                try:
                    data = _read_bytes(ptr + offset, size)
                    text = data.decode("utf-8", "replace" if size < count else "strict")
                except (gdb.error, UnicodeDecodeError):
                    continue
                if offset == 0 and not all(c.isprintable() or c in "\n\r\t" for c in text):
                    continue
                result = {"k": "str", "v": text[:256]}
                if len(text) > 256:
                    result["trunc"] = True
                    if size == count:
                        result["len"] = len(text)
                return result
    except (gdb.error, struct.error):
        pass
    return {"k": "unavail", "t": "String", "reason": "Unreadable Swift string"}


_REF_TABLE = [None]


def _alloc_ref(entry):
    _REF_TABLE.append(entry)
    return len(_REF_TABLE) - 1


# DWARF uses both repeated generic arguments and the XSa substitution for
# nested arrays. Stored properties omit the $s prefix and the D suffix.
_ARRAY_TYPES = {}
for _code, _kind in (("Si", "Int"), ("Sd", "Double"), ("SS", "String"), ("Sb", "Bool")):
    _ARRAY_TYPES[f"Say{_code}G"] = _kind
    _ARRAY_TYPES[f"Array<{_kind}>"] = _kind
    for _name in (f"SaySay{_code}GG", f"Say{_code}XSaG", f"Array<Array<{_kind}>>"):
        _ARRAY_TYPES[_name] = f"[{_kind}]"

_DICT_TYPES = {
    "SDyS2iG": ("Int", "Int"),
    "SDySSSiG": ("String", "Int"),
    "SDySiSSG": ("Int", "String"),
    "SDyS2SG": ("String", "String"),
}
for _key, _value in list(_DICT_TYPES.values()):
    _DICT_TYPES[f"Dictionary<{_key}, {_value}>"] = (_key, _value)


def _decode_swift_array_storage(storage, elem_kind, start=0, max_items=MAX_ITEMS):
    count = struct.unpack("<q", _read_bytes(storage + 16, 8))[0] if storage else 0
    if count < 0 or count > (1 << 53) - 1:
        return {"k": "unavail", "reason": "Invalid Swift array length"}
    start = min(start, count)
    end = min(count, start + max_items)
    n = end - start
    base = storage + 32
    if not n:
        items = []
    elif elem_kind == "Int":
        raw = _read_bytes(base + start * 8, n * 8)
        items = [_d_int(x) for x in struct.unpack(f"<{n}q", raw)]
    elif elem_kind == "Double":
        raw = _read_bytes(base + start * 8, n * 8)
        items = [_d_float(x) for x in struct.unpack(f"<{n}d", raw)]
    elif elem_kind == "Bool":
        items = [{"k": "bool", "v": bool(x)} for x in _read_bytes(base + start, n)]
    elif elem_kind == "String":
        items = [_decode_swift_string_dval(base + i * 16) for i in range(start, end)]
    elif elem_kind.startswith("["):
        ptrs = struct.unpack(f"<{n}Q", _read_bytes(base + start * 8, n * 8))
        items = [_decode_swift_array_storage(p, elem_kind[1:-1]) for p in ptrs]
    else:
        return {"k": "unavail", "reason": "Unsupported Swift array element"}
    res = {"k": "seq", "t": f"[{elem_kind}]", "len": count, "items": items}
    if end < count:
        res["ref"] = _alloc_ref(("arr", storage, elem_kind))
    return res


def _dict_item(base, bucket, kind):
    if kind == "Int":
        return _d_int(struct.unpack("<q", _read_bytes(base + bucket * 8, 8))[0])
    return _decode_swift_string_dval(base + bucket * 16)


def _decode_swift_dict(storage, kinds, start=0, max_items=MAX_ITEMS):
    count = struct.unpack("<q", _read_bytes(storage + 16, 8))[0] if storage else 0
    key_kind, value_kind = kinds
    entries = []
    res = {"k": "map", "t": f"[{key_kind}: {value_kind}]", "len": count, "entries": entries}
    if count == 0:
        return res
    scale = _read_bytes(storage + 32, 1)[0]
    if scale > 26 or count < 0 or count > 1 << scale:
        return {"k": "unavail", "reason": "Invalid Swift dictionary bounds"}
    raw_keys = _read_u64(storage + 48)
    raw_vals = _read_u64(storage + 56)
    if raw_keys < 0x10000 or raw_vals < 0x10000:
        return {"k": "unavail", "reason": "Unreadable Swift dictionary storage"}

    # The paging offset counts occupied buckets, not raw hash-table slots.
    skip = start
    end = min(count, start + max_items)
    n_words = ((1 << scale) + 63) // 64
    bitmap = _read_bytes(storage + 64, n_words * 8)
    for word_index, (word,) in enumerate(struct.iter_unpack("<Q", bitmap)):
        if start + len(entries) >= end:
            break
        if skip >= word.bit_count():
            skip -= word.bit_count()
            continue
        while word and start + len(entries) < end:
            bucket = word_index * 64 + (word & -word).bit_length() - 1
            word &= word - 1
            if skip:
                skip -= 1
                continue
            entries.append([_dict_item(raw_keys, bucket, key_kind), _dict_item(raw_vals, bucket, value_kind)])
    if start + len(entries) < end:
        return {"k": "unavail", "reason": "Incomplete Swift dictionary page"}
    if end < count:
        res["ref"] = _alloc_ref(("dict", storage, kinds))
    return res


def _decode_swift_tree_node(ptr, max_nodes=64):
    if ptr == 0:
        return {"k": "null", "t": "TreeNode?"}
    root_val = struct.unpack("<q", _read_bytes(ptr + 16, 8))[0]
    out = []
    q = [ptr]
    seen = set()
    count = 0
    while q and count < max_nodes:
        cur = q.pop(0)
        if cur == 0:
            out.append(None)
        elif cur in seen:
            out.append({"k": "raw", "text": "<cycle>"})
        else:
            seen.add(cur)
            try:
                v, left, right = struct.unpack("<qQQ", _read_bytes(cur + 16, 24))
                out.append(_d_int(v))
                count += 1
                q.append(left)
                q.append(right)
            except Exception:
                out.append({"k": "raw", "text": "<invalid>"})
    while out and out[-1] is None:
        out.pop()
    result = {"k": "tree", "val": _d_int(root_val), "nodes": out}
    if any(q):
        result["trunc"] = True
    return result


def _decode_swift_list_node(ptr, max_nodes=64):
    if ptr == 0:
        return {"k": "null", "t": "ListNode?"}
    head_val = struct.unpack("<q", _read_bytes(ptr + 16, 8))[0]
    out = []
    seen = {}
    cur = ptr
    cycle_to = None
    while cur != 0 and len(out) < max_nodes:
        if cur in seen:
            cycle_to = seen[cur]
            break
        seen[cur] = len(out)
        try:
            v, nxt = struct.unpack("<qQ", _read_bytes(cur + 16, 16))
            out.append(_d_int(v))
            cur = nxt
        except Exception:
            out.append({"k": "raw", "text": "<invalid>"})
            break
    res = {"k": "list", "val": _d_int(head_val), "nodes": out}
    if cycle_to is not None:
        res["cycleTo"] = cycle_to
    elif cur in seen and len(out) == max_nodes:
        res["cycleTo"] = seen[cur]
    elif cur:
        res["trunc"] = True
    return res


def _summarize(val, depth=0, start=0, max_items=MAX_ITEMS):
    if depth >= MAX_DEPTH:
        max_items = 0

    t = val.type.strip_typedefs().unqualified()
    tname = str(t).removeprefix("struct ").removeprefix("class ").strip()

    if t.code == gdb.TYPE_CODE_STRUCT:
        fields = t.fields()
        if len(fields) == 1 and fields[0].name == "_value":
            inner = val["_value"]
            if "Bool" in tname:
                return {"k": "bool", "v": bool(int(inner))}
            if "Double" in tname or "Float" in tname:
                return _d_float(float(inner))
            return _d_int(int(inner))

        if tname == "String" or tname.endswith(".String"):
            if val.address is None:
                return {"k": "raw", "t": "String", "text": "<String>"}
            return _decode_swift_string_dval(int(val.address))

        mangled = ""
        if len(fields) == 1 and fields[0].type is not None:
            mangled = str(fields[0].type.strip_typedefs().unqualified()).removeprefix("struct ").strip()
        if not mangled:
            mangled = tname

        if val.address is not None and (
            tname in ("TreeNode", "LcHarness.TreeNode") or "8TreeNodeC" in mangled
        ):
            return _decode_swift_tree_node(_read_u64(int(val.address)))

        if val.address is not None and (
            tname in ("ListNode", "LcHarness.ListNode") or "8ListNodeC" in mangled
        ):
            return _decode_swift_list_node(_read_u64(int(val.address)))

        if val.address is not None:
            for name in (mangled, tname):
                kind = name.removeprefix("$s").removesuffix("D").replace("Swift.", "")
                if kind in _ARRAY_TYPES or kind in _DICT_TYPES:
                    return _stored_value(int(val.address), kind, max_items)
            if mangled.startswith(("$sSay", "$sSDy", "Array<", "Dictionary<")):
                return {"k": "unavail", "reason": "Unsupported Swift collection type"}

        if len(fields) == 0 and val.address is not None:
            addr = int(val.address)
            sz = t.sizeof
            if tname in ("Int", "Swift.Int") and sz == 8:
                return _d_int(struct.unpack("<q", _read_bytes(addr, 8))[0])
            if tname in ("Bool", "Swift.Bool") and sz == 1:
                return {"k": "bool", "v": _read_bytes(addr, 1)[0] != 0}
            if tname in ("Double", "Swift.Double") and sz == 8:
                return _d_float(struct.unpack("<d", _read_bytes(addr, 8))[0])
            return {"k": "raw", "t": tname, "text": f"<{tname}>"}

        f_out = []
        visible = [f for f in fields if f.name is not None and not f.artificial]
        end = min(len(visible), start + max_items)
        for f in visible[start:end]:
            try:
                f_out.append([f.name, _summarize(val[f], depth + 1)])
            except Exception:
                f_out.append([f.name, {"k": "unavail"}])
        result = {"k": "struct", "t": tname or "Struct", "len": len(visible), "fields": f_out}
        if end < len(visible):
            result["ref"] = _alloc_ref(("struct", val, None))
        return result

    if t.code == gdb.TYPE_CODE_INT:
        return _d_int(int(val))
    if t.code == gdb.TYPE_CODE_FLT:
        return _d_float(float(val))
    if t.code == gdb.TYPE_CODE_BOOL:
        return {"k": "bool", "v": bool(val)}
    if t.code == gdb.TYPE_CODE_PTR:
        addr = int(val)
        if addr == 0:
            return {"k": "null", "t": "nil"}
        try:
            return _summarize(val.dereference(), depth + 1)
        except Exception:
            return {"k": "ptr", "addr": hex(addr)}
    return {"k": "raw", "t": tname, "text": str(val)[:120]}


def _relative_pointer(address):
    offset = struct.unpack("<i", _read_bytes(address, 4))[0]
    return address + offset if offset else 0


def _stored_value(address, kind, max_items=MAX_ITEMS):
    if kind == "Si":
        return _d_int(struct.unpack("<q", _read_bytes(address, 8))[0])
    if kind == "Sb":
        return {"k": "bool", "v": bool(_read_bytes(address, 1)[0])}
    if kind == "Sd":
        return _d_float(struct.unpack("<d", _read_bytes(address, 8))[0])
    if kind == "SS":
        return _decode_swift_string_dval(address)
    if kind in _ARRAY_TYPES:
        return _decode_swift_array_storage(_read_u64(address), _ARRAY_TYPES[kind], max_items=max_items)
    if kind in _DICT_TYPES:
        return _decode_swift_dict(_read_u64(address), _DICT_TYPES[kind], max_items=max_items)
    if kind.startswith("9LcHarness8TreeNodeC"):
        return _decode_swift_tree_node(_read_u64(address))
    if kind.startswith("9LcHarness8ListNodeC"):
        return _decode_swift_list_node(_read_u64(address))
    return {"k": "unavail", "reason": "unsupported Swift field type"}


def _solution_fields(receiver):
    fields = {}
    if receiver.address is None or str(receiver.type.strip_typedefs().unqualified()) not in (
        "struct Solution", "Solution", "class Solution"
    ):
        return fields
    instance = _read_u64(int(receiver.address))
    metadata = _read_u64(instance)
    instance_size, _, class_size, address_point, descriptor = struct.unpack(
        "<IIIIQ", _read_bytes(metadata + 24, 24)
    )
    records = _relative_pointer(descriptor + 16)
    count, vector = struct.unpack("<II", _read_bytes(descriptor + 36, 8))
    if not records or not vector or (vector + count) * 8 > class_size - address_point:
        return fields
    stride, declared = struct.unpack("<HI", _read_bytes(records + 10, 6))
    if stride < 12 or declared != count:
        return fields
    for index in range(min(count, MAX_ITEMS)):
        record = records + 16 + index * stride
        name = _read_bytes(_relative_pointer(record + 8), 128).split(b"\0", 1)[0].decode("utf-8")
        offset = _read_u64(metadata + (vector + index) * 8)
        if not name or not 16 <= offset < instance_size:
            continue
        try:
            kind = _read_bytes(_relative_pointer(record + 4), 64).split(b"\0", 1)[0].decode("ascii")
            fields["self." + name] = _stored_value(instance + offset, kind)
        except Exception:
            fields["self." + name] = {"k": "unavail"}
    return fields


def _clean_swift_func(raw_name):
    if not raw_name:
        return ""
    m = re.search(r"8SolutionC(\d+)([A-Za-z_][A-Za-z0-9_]*)", raw_name)
    if m:
        ln = int(m.group(1))
        return m.group(2)[:ln]
    return raw_name


class LcLocalsCmd(gdb.Command):
    def __init__(self):
        super().__init__("lc-locals", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        global _REF_TABLE
        _REF_TABLE = [None]
        frame = gdb.selected_frame()
        sal = frame.find_sal()
        block = frame.block()
        result = {}
        while block is not None and not block.is_global and not block.is_static:
            for sym in block:
                if not (sym.is_argument or sym.is_variable):
                    continue
                name = sym.name
                if name == "self":
                    try:
                        result.update(_solution_fields(sym.value(frame)))
                    except Exception:
                        pass
                    continue
                if name.startswith("$") or name in result:
                    continue
                try:
                    result[name] = _summarize(sym.value(frame))
                except Exception:
                    result[name] = {"k": "unavail", "reason": "optimized out"}
            block = block.superblock
        payload = {
            "func": _clean_swift_func(frame.name()),
            "file": sal.symtab.filename if sal.symtab else None,
            "line": sal.line,
            "locals": result,
        }
        gdb.write("LC_JSON:" + json.dumps(payload, separators=(",", ":")) + "\n")


class LcEvalCmd(gdb.Command):
    def __init__(self):
        super().__init__("lc-eval", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        try:
            expression = arg.strip()
            if expression.startswith("self."):
                value = _solution_fields(gdb.selected_frame().read_var("self"))[expression]
            else:
                value = _summarize(gdb.parse_and_eval(expression))
            gdb.write("LC_EVAL:" + json.dumps(value, separators=(",", ":")) + "\n")
        except Exception as e:
            gdb.write("LC_EVAL_ERR:" + json.dumps(str(e), separators=(",", ":")) + "\n")


class LcExpandCmd(gdb.Command):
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
            tag, storage, elem_kind = _REF_TABLE[ref]
            if tag == "arr":
                res = _decode_swift_array_storage(storage, elem_kind, start=start, max_items=count)
            elif tag == "dict":
                res = _decode_swift_dict(storage, elem_kind, start=start, max_items=count)
            elif tag == "struct":
                res = _summarize(storage, start=start, max_items=count)
            else:
                raise ValueError("Unsupported ref kind.")
            gdb.write("LC_EXPAND:" + json.dumps(res, separators=(",", ":")) + "\n")
        except Exception as e:
            gdb.write("LC_EXPAND_ERR:" + json.dumps(str(e), separators=(",", ":")) + "\n")


LcLocalsCmd()
LcEvalCmd()
LcExpandCmd()
