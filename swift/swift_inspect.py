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


def _d_str(s):
    if len(s) > 256:
        return {"k": "str", "v": s[:256], "len": len(s), "trunc": True}
    return {"k": "str", "v": s}


def _read_u64(addr):
    inf = gdb.selected_inferior()
    return struct.unpack("<Q", bytes(inf.read_memory(addr, 8)))[0]


def _read_bytes(addr, n):
    inf = gdb.selected_inferior()
    return bytes(inf.read_memory(addr, n))


def _decode_swift_string_at(addr):
    """Decode Swift 6 16-byte String at memory address `addr` -> Python str or None."""
    try:
        raw = _read_bytes(addr, 16)
        w0, w1 = struct.unpack("<QQ", raw)
        if (w1 & (1 << 61)) != 0:
            length = (w1 >> 56) & 0x0F
            return raw[:length].decode("utf-8", errors="replace")
        count = w0 & 0x0000FFFFFFFFFFFF
        if count == 0:
            return ""
        ptr = w1 & 0x0000FFFFFFFFFFFF
        if ptr == 0 or count > 4096:
            return None
        if (w1 >> 62) == 3:
            for off in (0, 32):
                try:
                    data = _read_bytes(ptr + off, min(count, 256))
                    s = data.decode("utf-8")
                    if all(c.isprintable() or c in "\n\r\t" for c in s):
                        return s
                except Exception:
                    pass
        data = _read_bytes(ptr + 32, min(count, 256))
        return data.decode("utf-8")
    except Exception:
        return None


def _decode_swift_string_dval(addr):
    s = _decode_swift_string_at(addr)
    if s is None:
        return {"k": "raw", "t": "String", "text": "<String>"}
    return _d_str(s)


_REF_TABLE = [None]


def _alloc_ref(entry):
    _REF_TABLE.append(entry)
    return len(_REF_TABLE) - 1


def _decode_swift_array_storage(storage, elem_kind, start=0, max_items=MAX_ITEMS):
    if storage == 0:
        return {"k": "seq", "t": f"[{elem_kind}]", "len": 0, "items": []}
    count = struct.unpack("<q", _read_bytes(storage + 16, 8))[0]
    if count < 0 or count > 4096:
        return {"k": "seq", "t": f"[{elem_kind}]", "len": 0, "items": []}
    s = min(start, count)
    end = min(count, s + max_items)
    n = end - s
    res = None
    if elem_kind == "Int":
        raw = _read_bytes(storage + 32 + s * 8, n * 8)
        items = [_d_int(x) for x in struct.unpack(f"<{n}q", raw)]
        res = {"k": "seq", "t": "[Int]", "len": count, "items": items}
    elif elem_kind == "Double":
        raw = _read_bytes(storage + 32 + s * 8, n * 8)
        items = [_d_float(x) for x in struct.unpack(f"<{n}d", raw)]
        res = {"k": "seq", "t": "[Double]", "len": count, "items": items}
    elif elem_kind == "String":
        items = [_decode_swift_string_dval(storage + 32 + i * 16) for i in range(s, end)]
        res = {"k": "seq", "t": "[String]", "len": count, "items": items}
    elif elem_kind == "[Int]":
        ptrs = struct.unpack(f"<{n}Q", _read_bytes(storage + 32 + s * 8, n * 8))
        items = [_decode_swift_array_storage(p, "Int") for p in ptrs]
        res = {"k": "seq", "t": "[[Int]]", "len": count, "items": items}
    elif elem_kind == "[String]":
        ptrs = struct.unpack(f"<{n}Q", _read_bytes(storage + 32 + s * 8, n * 8))
        items = [_decode_swift_array_storage(p, "String") for p in ptrs]
        res = {"k": "seq", "t": "[[String]]", "len": count, "items": items}
    else:
        return {"k": "seq", "t": "Array", "len": count, "items": []}
    if end < count:
        res["ref"] = _alloc_ref(("arr", storage, elem_kind))
    return res


def _decode_swift_dict(storage, mangled):
    count = struct.unpack("<q", _read_bytes(storage + 16, 8))[0]
    if count <= 0 or count > 4096:
        return {"k": "map", "t": "Dictionary", "len": max(0, count), "entries": []}
    scale = _read_bytes(storage + 32, 1)[0]
    if scale == 0 or scale > 20:
        return {"k": "map", "t": "Dictionary", "len": count, "entries": []}
    bucket_count = 1 << scale
    raw_keys = _read_u64(storage + 48)
    raw_vals = _read_u64(storage + 56)
    if raw_keys < 0x10000 or raw_vals < 0x10000:
        return {"k": "map", "t": "Dictionary", "len": count, "entries": []}

    k_kind = v_kind = None
    t_label = "Dictionary"
    if mangled == "$sSDyS2iGD" or "<Int, Int>" in mangled:
        k_kind, v_kind, t_label = "int", "int", "[Int: Int]"
    elif mangled == "$sSDySSSiGD" or "<String, Int>" in mangled:
        k_kind, v_kind, t_label = "str", "int", "[String: Int]"
    elif mangled == "$sSDySiSSGD" or "<Int, String>" in mangled:
        k_kind, v_kind, t_label = "int", "str", "[Int: String]"
    elif mangled == "$sSDyS2SGD" or "<String, String>" in mangled:
        k_kind, v_kind, t_label = "str", "str", "[String: String]"
    else:
        return {"k": "map", "t": "Dictionary", "len": count, "entries": []}

    k_stride = 8 if k_kind == "int" else 16
    v_stride = 8 if v_kind == "int" else 16
    n_words = (bucket_count + 63) // 64
    bitmap = struct.unpack(f"<{n_words}Q", _read_bytes(storage + 64, n_words * 8))

    entries = []
    for b in range(bucket_count):
        if (bitmap[b >> 6] >> (b & 63)) & 1:
            if len(entries) >= MAX_ITEMS:
                break
            ka = raw_keys + b * k_stride
            va = raw_vals + b * v_stride
            kd = _d_int(struct.unpack("<q", _read_bytes(ka, 8))[0]) if k_kind == "int" else _decode_swift_string_dval(ka)
            vd = _d_int(struct.unpack("<q", _read_bytes(va, 8))[0]) if v_kind == "int" else _decode_swift_string_dval(va)
            entries.append([kd, vd])
            if len(entries) >= count:
                break
    return {"k": "map", "t": t_label, "len": count, "entries": entries}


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
    return {"k": "tree", "val": _d_int(root_val), "nodes": out}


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
    return res


def _summarize(val, depth=0):
    if depth >= MAX_DEPTH:
        return {"k": "raw", "text": str(val)[:120]}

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

        if val.address is not None and (mangled.startswith("$sSay") or mangled.startswith("Array<") or mangled.startswith("Swift.Array<")):
            storage = _read_u64(int(val.address))
            if mangled == "$sSaySiGD" or "<Int>" in mangled or "<Swift.Int>" in mangled:
                return _decode_swift_array_storage(storage, "Int")
            if mangled == "$sSaySdGD" or "<Double>" in mangled:
                return _decode_swift_array_storage(storage, "Double")
            if mangled == "$sSaySSGD" or "<String>" in mangled:
                return _decode_swift_array_storage(storage, "String")
            if mangled == "$sSaySaySiGGD" or "<Array<Int>>" in mangled:
                return _decode_swift_array_storage(storage, "[Int]")
            if mangled == "$sSaySaySSGGD" or "<Array<String>>" in mangled:
                return _decode_swift_array_storage(storage, "[String]")
            return _decode_swift_array_storage(storage, "Any")

        if val.address is not None and (mangled.startswith("$sSDy") or mangled.startswith("Dictionary<")):
            storage = _read_u64(int(val.address))
            if storage != 0:
                try:
                    return _decode_swift_dict(storage, mangled)
                except Exception:
                    return {"k": "map", "t": "Dictionary", "len": 0, "entries": []}
            return {"k": "map", "t": "Dictionary", "len": 0, "entries": []}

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
        for f in fields[:MAX_ITEMS]:
            if f.name is None or f.artificial:
                continue
            try:
                f_out.append([f.name, _summarize(val[f], depth + 1)])
            except Exception:
                f_out.append([f.name, {"k": "unavail"}])
        return {"k": "struct", "t": tname or "Struct", "fields": f_out}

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


def _stored_value(address, kind):
    if kind == "Si":
        return _d_int(struct.unpack("<q", _read_bytes(address, 8))[0])
    if kind == "Sb":
        return {"k": "bool", "v": bool(_read_bytes(address, 1)[0])}
    if kind == "Sd":
        return _d_float(struct.unpack("<d", _read_bytes(address, 8))[0])
    if kind == "SS":
        return _decode_swift_string_dval(address)
    arrays = {"SaySiG": "Int", "SaySdG": "Double", "SaySSG": "String",
              "SaySaySiGG": "[Int]", "SaySaySSGG": "[String]"}
    if kind in arrays:
        return _decode_swift_array_storage(_read_u64(address), arrays[kind])
    if kind in ("SDyS2iG", "SDySSSiG", "SDySiSSG"):
        return _decode_swift_dict(_read_u64(address), "$s" + kind + "D")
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
                gdb.write("LC_EXPAND:" + json.dumps(res, separators=(",", ":")) + "\n")
            else:
                gdb.write("LC_EXPAND_ERR:" + json.dumps("Unsupported ref kind.", separators=(",", ":")) + "\n")
        except Exception as e:
            gdb.write("LC_EXPAND_ERR:" + json.dumps(str(e), separators=(",", ":")) + "\n")


LcLocalsCmd()
LcEvalCmd()
LcExpandCmd()
