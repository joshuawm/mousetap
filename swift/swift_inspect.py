# SPDX-License-Identifier: GPL-2.0-or-later
"""GDB Python inspector for the LeetCode Swift debugger (replaces 325 MB LLDB!).

Mirrors cpp-clang/stl_inspect.py and rust/rust_inspect.py: provides gdb commands
`lc-locals` and `lc-eval` that emit JSON summaries for Swift 6 DWARF variables:
  - Scalars (Int, Double, Bool) via Swift struct `_value` unwrapping
  - Swift.String (both 15-byte small inline strings and native heap buffers)
  - Swift.Array<T> (reads ContiguousArrayStorage count + contiguous elements)
  - Swift.Optional<T>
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


def _decode_swift_string(val):
    """Decode Swift 6 16-byte String (_guts._object = {word0, word1})."""
    try:
        addr = int(val.address)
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
        # Bit 62 = immortal / native contiguous UTF-8; payload starts at ptr + 32 for native storage
        # or ptr directly for immortal C-string literal (bit 63 = 1, bit 62 = 1 -> bridge/immortal).
        ptr = w1 & 0x0000FFFFFFFFFFFF
        if ptr == 0 or count > 4096:
            return f"<String len={count}>"
        # Try native _StringStorage (header = 32 bytes: isa(8) + refcount(8) + countAndCapacity(16))
        data = _read_bytes(ptr + 32, min(count, 256))
        try:
            s = data.decode("utf-8")
            return s + ("..." if count > 256 else "")
        except UnicodeDecodeError:
            return f"<String len={count}>"
    except Exception:
        return "<String>"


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

        if val.address is not None and (mangled.startswith("$sSay") or mangled.startswith("Array<") or mangled.startswith("Swift.Array<")):
            addr = int(val.address)
            storage = _read_u64(addr)
            if storage != 0:
                count = struct.unpack("<q", _read_bytes(storage + 16, 8))[0]
                if 0 <= count <= 4096:
                    if mangled == "$sSaySiGD" or "<Int>" in mangled or "<Swift.Int>" in mangled:
                        n = min(count, MAX_ITEMS)
                        raw = _read_bytes(storage + 32, n * 8)
                        arr = list(struct.unpack(f"<{n}q", raw))
                        if count > MAX_ITEMS:
                            arr.append("...")
                        return arr
                    if mangled == "$sSaySdGD" or "<Double>" in mangled:
                        n = min(count, MAX_ITEMS)
                        raw = _read_bytes(storage + 32, n * 8)
                        arr = list(struct.unpack(f"<{n}d", raw))
                        if count > MAX_ITEMS:
                            arr.append("...")
                        return arr
                    return f"<Array count={count}>"
            return []

        if val.address is not None and (mangled.startswith("$sSDy") or mangled.startswith("Dictionary<")):
            addr = int(val.address)
            storage = _read_u64(addr)
            if storage != 0:
                # Swift _DictionaryStorage header: isa(8) + refcount(8) + count(8) + capacity(8)
                count = struct.unpack("<q", _read_bytes(storage + 16, 8))[0]
                if 0 <= count <= 4096:
                    return f"<Dictionary count={count}>"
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


class LcLocalsCmd(gdb.Command):
    def __init__(self):
        super().__init__("lc-locals", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        frame = gdb.selected_frame()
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
        print(json.dumps(result))


class LcEvalCmd(gdb.Command):
    def __init__(self):
        super().__init__("lc-eval", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        try:
            val = gdb.parse_and_eval(arg.strip())
            print(json.dumps({"value": _summarize(val)}))
        except Exception as e:
            print(json.dumps({"error": str(e)}))


LcLocalsCmd()
LcEvalCmd()
