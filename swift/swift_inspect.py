# SPDX-License-Identifier: GPL-2.0-or-later
"""GDB Python inspector for the LeetCode Swift debugger (replaces 325 MB LLDB!).

Mirrors cpp-clang/stl_inspect.py and rust/rust_inspect.py: provides gdb commands
`lc-locals` and `lc-eval` that emit JSON summaries for Swift 6 DWARF variables:
  - Scalars (Int, Double, Bool) via Swift struct `_value` or raw address decoding
  - Swift.String (both 15-byte small inline strings and native heap buffers)
  - Swift.Array<Int>, Swift.Array<Double>, Swift.Array<String>
  - Swift.Dictionary<Int, Int>, Swift.Dictionary<String, Int>, Swift.Dictionary<Int, String>
  - LeetCode ListNode / TreeNode classes and plain structs
"""

import json
import struct
import gdb

MAX_ITEMS = 32
MAX_DEPTH = 3


def _read_u64(addr):
    inf = gdb.selected_inferior()
    return struct.unpack("<Q", bytes(inf.read_memory(addr, 8)))[0]


def _read_bytes(addr, n):
    inf = gdb.selected_inferior()
    return bytes(inf.read_memory(addr, n))


def _decode_swift_string_at(addr):
    """Decode Swift 6 16-byte String at memory address `addr`."""
    try:
        raw = _read_bytes(addr, 16)
        w0, w1 = struct.unpack("<QQ", raw)
        # Swift 6 small string: bit 61 of w1 (0x2000_0000_0000_0000) is set;
        # low 4 bits of top byte of w1 hold the UTF-8 byte length (0..15).
        if (w1 & (1 << 61)) != 0:
            length = (w1 >> 56) & 0x0F
            return raw[:length].decode("utf-8", errors="replace")
        # Native/immortal heap string: w0 low 48 bits = count, w1 low 48 bits = object/storage ptr.
        count = w0 & 0x0000FFFFFFFFFFFF
        if count == 0:
            return ""
        ptr = w1 & 0x0000FFFFFFFFFFFF
        if ptr == 0 or count > 4096:
            return f"<String len={count}>"
        # Immortal literal string (bit 63 = 1, bit 62 = 1 -> direct pointer - 32 or ptr directly)
        if (w1 >> 62) == 3:
            # Swift 6 immortal/static UTF-8 literal: ptr points 32 bytes before bytes or directly
            for off in (0, 32):
                try:
                    data = _read_bytes(ptr + off, min(count, 256))
                    s = data.decode("utf-8")
                    if all(c.isprintable() or c in "\n\r\t" for c in s):
                        return s + ("..." if count > 256 else "")
                except Exception:
                    pass
        # Native _StringStorage (header = 32 bytes: isa(8) + refcount(8) + countAndCapacity(16))
        data = _read_bytes(ptr + 32, min(count, 256))
        try:
            s = data.decode("utf-8")
            return s + ("..." if count > 256 else "")
        except UnicodeDecodeError:
            return f"<String len={count}>"
    except Exception:
        return "<String>"


def _decode_swift_string(val):
    if val.address is None:
        return "<String>"
    return _decode_swift_string_at(int(val.address))


def _decode_swift_dict(storage, mangled):
    """Decode Swift 6 _DictionaryStorage:
      st+16: count (i64)
      st+32: scale (u8) -> bucketCount = 1 << scale
      st+48: rawKeys pointer
      st+56: rawValues pointer
      st+64: occupied bitmap (array of u64 words; bit b = 1 if bucket b occupied)
    """
    count = struct.unpack("<q", _read_bytes(storage + 16, 8))[0]
    if count == 0:
        return {}
    if count < 0 or count > 4096:
        return {}
    scale = _read_bytes(storage + 32, 1)[0]
    if scale == 0 or scale > 20:
        return f"<Dictionary count={count}>"
    bucket_count = 1 << scale
    raw_keys = _read_u64(storage + 48)
    raw_vals = _read_u64(storage + 56)
    if raw_keys < 0x10000 or raw_vals < 0x10000:
        return f"<Dictionary count={count}>"

    # Determine key/value decoders from mangled name:
    # $sSDyS2iGD -> [Int: Int]  (S2i = Si, Si)
    # $sSDySSSiGD -> [String: Int]
    # $sSDySiSSGD -> [Int: String]
    # $sSDyS2SGD -> [String: String]
    k_kind = v_kind = None
    if mangled == "$sSDyS2iGD" or "<Int, Int>" in mangled:
        k_kind, v_kind = "int", "int"
    elif mangled == "$sSDySSSiGD" or "<String, Int>" in mangled:
        k_kind, v_kind = "str", "int"
    elif mangled == "$sSDySiSSGD" or "<Int, String>" in mangled:
        k_kind, v_kind = "int", "str"
    elif mangled == "$sSDyS2SGD" or "<String, String>" in mangled:
        k_kind, v_kind = "str", "str"
    else:
        return f"<Dictionary count={count}>"

    k_stride = 8 if k_kind == "int" else 16
    v_stride = 8 if v_kind == "int" else 16
    n_words = (bucket_count + 63) // 64
    bitmap = struct.unpack(f"<{n_words}Q", _read_bytes(storage + 64, n_words * 8))

    out = {}
    found = 0
    for b in range(bucket_count):
        if (bitmap[b >> 6] >> (b & 63)) & 1:
            if found >= MAX_ITEMS:
                out["..."] = f"({count} items)"
                break
            ka = raw_keys + b * k_stride
            va = raw_vals + b * v_stride
            k = struct.unpack("<q", _read_bytes(ka, 8))[0] if k_kind == "int" else _decode_swift_string_at(ka)
            v = struct.unpack("<q", _read_bytes(va, 8))[0] if v_kind == "int" else _decode_swift_string_at(va)
            out[str(k)] = v
            found += 1
            if found >= count:
                break
    return out


def _decode_swift_tree_node(ptr, max_nodes=64):
    if ptr == 0:
        return None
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
            out.append("<cycle>")
        else:
            seen.add(cur)
            try:
                v, left, right = struct.unpack("<qQQ", _read_bytes(cur + 16, 24))
                out.append(v)
                count += 1
                q.append(left)
                q.append(right)
            except Exception:
                out.append("<invalid>")
    while out and out[-1] is None:
        out.pop()
    return {"$type": "TreeNode", "val": root_val, "tree": out}


def _decode_swift_list_node(ptr, max_nodes=64):
    if ptr == 0:
        return None
    head_val = struct.unpack("<q", _read_bytes(ptr + 16, 8))[0]
    out = []
    seen = set()
    cur = ptr
    while cur != 0 and len(out) < max_nodes:
        if cur in seen:
            out.append("<cycle>")
            break
        seen.add(cur)
        try:
            v, nxt = struct.unpack("<qQ", _read_bytes(cur + 16, 16))
            out.append(v)
            cur = nxt
        except Exception:
            out.append("<invalid>")
            break
    if cur != 0 and len(out) >= max_nodes:
        out.append("...")
    return {"$type": "ListNode", "val": head_val, "list": out}


def _summarize(val, depth=0):
    if depth >= MAX_DEPTH:
        return str(val)[:120]

    t = val.type.strip_typedefs().unqualified()
    tname = str(t).removeprefix("struct ").removeprefix("class ").strip()

    # Unwrap Swift scalar wrappers: Int / Bool / Double (either 1-field `_value` or opaque 0-field DWARF struct)
    if t.code == gdb.TYPE_CODE_STRUCT:
        fields = t.fields()
        if len(fields) == 1 and fields[0].name == "_value":
            inner = val["_value"]
            if "Bool" in tname:
                return bool(int(inner))
            if "Double" in tname or "Float" in tname:
                return float(inner)
            return int(inner)

        if tname == "String" or tname.endswith(".String"):
            return _decode_swift_string(val)

        # Swift generic stdlib containers in DWARF appear as wrapper structs containing a
        # single mangled field like `$sSaySiGD` (Array<Int>), `$sSaySSGD` (Array<String>),
        # or `$sSDy...GD` (Dictionary<K, V>).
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
            addr = int(val.address)
            storage = _read_u64(addr)
            if storage != 0:
                count = struct.unpack("<q", _read_bytes(storage + 16, 8))[0]
                if 0 <= count <= 4096:
                    n = min(count, MAX_ITEMS)
                    if mangled == "$sSaySiGD" or "<Int>" in mangled or "<Swift.Int>" in mangled:
                        raw = _read_bytes(storage + 32, n * 8)
                        arr = list(struct.unpack(f"<{n}q", raw))
                        if count > MAX_ITEMS:
                            arr.append("...")
                        return arr
                    if mangled == "$sSaySdGD" or "<Double>" in mangled:
                        raw = _read_bytes(storage + 32, n * 8)
                        arr = list(struct.unpack(f"<{n}d", raw))
                        if count > MAX_ITEMS:
                            arr.append("...")
                        return arr
                    if mangled == "$sSaySSGD" or "<String>" in mangled:
                        arr = [_decode_swift_string_at(storage + 32 + i * 16) for i in range(n)]
                        if count > MAX_ITEMS:
                            arr.append("...")
                        return arr
                    return f"<Array count={count}>"
            return []

        if val.address is not None and (mangled.startswith("$sSDy") or mangled.startswith("Dictionary<")):
            addr = int(val.address)
            storage = _read_u64(addr)
            if storage != 0:
                try:
                    return _decode_swift_dict(storage, mangled)
                except Exception:
                    return "<Dictionary>"
            return {}

        if len(fields) == 0 and val.address is not None:
            addr = int(val.address)
            sz = t.sizeof
            if tname in ("Int", "Swift.Int") and sz == 8:
                return struct.unpack("<q", _read_bytes(addr, 8))[0]
            if tname in ("Bool", "Swift.Bool") and sz == 1:
                return _read_bytes(addr, 1)[0] != 0
            if tname in ("Double", "Swift.Double") and sz == 8:
                return struct.unpack("<d", _read_bytes(addr, 8))[0]
            return f"<{tname}>"

        # Generic struct/class fallback: inspect named fields
        out = {}
        for f in fields[:MAX_ITEMS]:
            if f.name is None or f.artificial:
                continue
            try:
                out[f.name] = _summarize(val[f], depth + 1)
            except Exception:
                out[f.name] = "<unreadable>"
        return out

    if t.code == gdb.TYPE_CODE_INT:
        return int(val)
    if t.code == gdb.TYPE_CODE_FLT:
        return float(val)
    if t.code == gdb.TYPE_CODE_BOOL:
        return bool(val)
    if t.code == gdb.TYPE_CODE_PTR:
        if int(val) == 0:
            return None
        try:
            return _summarize(val.dereference(), depth + 1)
        except Exception:
            return hex(int(val))
    return str(val)[:120]


def _clean_swift_func(raw_name):
    """Extract clean method name from Swift mangled symbol like $s8sol_test8SolutionC6twoSumySaySiGAE_SitF."""
    if not raw_name:
        return ""
    import re
    m = re.search(r"8SolutionC(\d+)([A-Za-z_][A-Za-z0-9_]*)", raw_name)
    if m:
        ln = int(m.group(1))
        return m.group(2)[:ln]
    return raw_name


class LcLocalsCmd(gdb.Command):
    def __init__(self):
        super().__init__("lc-locals", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        frame = gdb.selected_frame()
        sal = frame.find_sal()
        block = frame.block()
        result = {}
        while block is not None and not block.is_global and not block.is_static:
            for sym in block:
                if not (sym.is_argument or sym.is_variable):
                    continue
                name = sym.name
                if name.startswith("$") or name == "self" or name in result:
                    continue
                try:
                    result[name] = _summarize(sym.value(frame))
                except Exception:
                    result[name] = "<optimized out>"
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
            val = gdb.parse_and_eval(arg.strip())
            gdb.write("LC_EVAL:" + json.dumps(_summarize(val), separators=(",", ":")) + "\n")
        except Exception as e:
            gdb.write("LC_EVAL_ERR:" + json.dumps(str(e), separators=(",", ":")) + "\n")


LcLocalsCmd()
LcEvalCmd()
