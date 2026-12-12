# SPDX-License-Identifier: GPL-2.0-or-later
"""GDB Python inspector for the LeetCode Rust debugger.

Mirrors cpp-clang/stl_inspect.py: gdb commands `lc-locals` and `lc-eval`
that emit the extension's JSON value shapes:

  {"$type": "TreeNode", "val": 4, "tree": [4,2,7,1,3,6,9]}
  {"$type": "ListNode", "val": 1, "list": [1,2,3]}
  plain JSON for scalars / Vec / HashMap / Option / tuples / ...

Load with: gdb -x rust_inspect.py   (the daemon passes this as the init
script).  The upstream rust-gdb pretty printers (gdb_lookup.py etc.) are
loaded first when available, because HashMap/BTreeMap/VecDeque
serialization is delegated to them; a patched-copy fallback for Ref/RefMut
transparency is included so `n.val`-style walks survive a missing
rust-gdb install.

Layouts verified against gdb 16.3 + rustc 1.9x DWARF:
  - enums expose their active variant as a named field ("Some"/"None");
    niche-optimized Option reads v["Some"]["__0"] or fails -> None;
  - Rc<T> = {ptr: NonNull<RcInner<T>>}, RcInner = {strong, weak, value};
  - RefCell<T> = {borrow, value: UnsafeCell<T>}, inner value at ["value"]["value"];
  - Ref<T>/RefMut<T> = {value: NonNull<T>, borrow: BorrowRef};
  - Box<T> is a raw pointer in the Some variant; deref once.
"""

import json
import math
import os
import re
import sys
import glob

import gdb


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

# ---------------------------------------------------------------------------
# Load upstream rust-gdb pretty printers (Vec/HashMap/BTreeMap/VecDeque/...).
# ---------------------------------------------------------------------------

_printers_loaded = False
for pattern in (
    "/usr/share/rust/etc",
    "/usr/lib/rustlib/etc",
    "/usr/local/share/rust/etc",
    "/usr/local/lib/rustlib/etc",
    os.path.expanduser("~/.rustup/toolchains/*/lib/rustlib/etc"),
):
    for base in sorted(glob.glob(pattern)):
        if not glob.glob(base + "/gdb_lookup.py"):
            continue
        if base not in sys.path:
            sys.path.insert(0, base)
        try:
            import gdb_lookup  # noqa: F401  (imports gdb_providers, rust_types)

            try:
                gdb_lookup.register_printers(gdb.current_progspace())
            except Exception:
                gdb_lookup.register_printers(None)
            _printers_loaded = True
            break
        except Exception:
            pass
    if _printers_loaded:
        break

if not _printers_loaded:
    # Fallback for images that ship gdb_providers.py but miss one of its
    # import-time dependencies (e.g. rust_types.py): register the upstream
    # providers directly against type-name regexes (mirrors gdb_lookup.py's
    # classification table, minus the enum classifier which my serializer
    # handles itself).
    for base in (
        "/usr/share/rust/etc",
        "/usr/lib/rustlib/etc",
        "/usr/local/share/rust/etc",
    ):
        if not glob.glob(base + "/gdb_providers.py"):
            continue
        if base not in sys.path:
            sys.path.insert(0, base)
        try:
            import gdb_providers as _gp

            _REGEX_TABLE = [
                (r"^(alloc::([a-z_]+::)+)String$", _gp.StdStringProvider),
                (r"^&(mut )?str$", _gp.StdStrProvider),
                (r"^&(mut )?\[.+\]$", _gp.StdSliceProvider),
                (r"^(alloc::([a-z_]+::)+)Vec<.+>$", _gp.StdVecProvider),
                (r"^(alloc::([a-z_]+::)+)VecDeque<.+>$", _gp.StdVecDequeProvider),
                (r"^(alloc::([a-z_]+::)+)BTreeSet<.+>$", _gp.StdBTreeSetProvider),
                (r"^(alloc::([a-z_]+::)+)BTreeMap<.+>$", _gp.StdBTreeMapProvider),
                (r"^(std::collections::([a-z_]+::)+)HashMap<.+>$", _gp.StdHashMapProvider),
                (r"^(std::collections::([a-z_]+::)+)HashSet<.+>$",
                 lambda v: _gp.StdHashMapProvider(v, show_values=False)),
                (r"^(alloc::([a-z_]+::)+)Rc<.+>$", _gp.StdRcProvider),
                (r"^(alloc::([a-z_]+::)+)Arc<.+>$",
                 lambda v: _gp.StdRcProvider(v, is_atomic=True)),
                (r"^(core::([a-z_]+::)+)RefCell<.+>$", _gp.StdRefCellProvider),
            ]
            _compiled = [(re.compile(rx), cls) for rx, cls in _REGEX_TABLE]

            def _fallback_lookup(val):
                try:
                    name = val.type.name or ""
                except Exception:
                    return None
                for rx, cls in _compiled:
                    if rx.match(name):
                        try:
                            return cls(val)
                        except Exception:
                            return None
                return None

            gdb.current_progspace().pretty_printers.append(_fallback_lookup)
            _printers_loaded = True
            break
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Type-name helpers
# ---------------------------------------------------------------------------

def _type_name(t) -> str:
    try:
        return t.name or t.tag or str(t)
    except Exception:
        return str(t)


def _strip(t) -> str:
    """Stripped type name of a value's type."""
    return _type_name(t)


def _unqualify(name: str) -> str:
    """alloc::vec::Vec<...> -> Vec<...> (head path removed, generics kept)."""
    m = re.match(r"^(?:[a-z_][a-z0-9_]*::)+([A-Za-z_&\[(].*)$", name)
    return m.group(1) if m else name


_UNQUAL_SKIP = re.compile(r"^(?:std|core|alloc|hashbrown)(?:::[a-z_][a-z0-9_]*)*::")


def _display_name(t) -> str:
    """Name for dispatch: fully-qualified crate paths of std types collapse
    so `std::collections::hash::map::HashMap<...>` -> `HashMap<...>`, but
    user paths like `solution::Solution::...` are preserved."""
    name = _type_name(t)
    m = re.match(r"^(?:(?:std|core|alloc|hashbrown)(?:::[a-z_][a-z0-9_]*)*::)+([A-Za-z_][A-Za-z0-9_]*)", name)
    if m:
        return name[m.start(1):]
    return name


# ---------------------------------------------------------------------------
# Primitive readers
# ---------------------------------------------------------------------------

def _read_int(val):
    try:
        return int(val)
    except Exception:
        return None


def _read_f64(val):
    try:
        return float(val)
    except Exception:
        return None


def _read_bool(val):
    try:
        return bool(val)
    except Exception:
        return None


def _read_string(val) -> str:
    """String / &str -> Python str via the rust printer or raw fields."""
    pp = gdb.default_visualizer(val)
    if pp is not None and hasattr(pp, "to_string"):
        try:
            s = pp.to_string()
            s = str(s)
            if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
                s = s[1:-1]
            return s
        except Exception:
            pass
    # Fallback: String { vec: Vec<u8> } or &str { data_ptr, length }
    try:
        name = _unqualify(_strip(val.type))
        if name.startswith("String"):
            vec = val["vec"]
            return _read_str_from_vec_u8(vec)
        if name.startswith("&str"):
            length = int(val["length"])
            ptr = val["data_ptr"]
            return _read_bytes(ptr, length)
    except Exception:
        pass
    return str(val)


def _read_str_from_vec_u8(vec) -> str:
    ptr, length = _vec_ptr_len(vec)
    return _read_bytes(ptr, length)


def _read_bytes(ptr, length: int) -> str:
    try:
        u8_ptr = ptr.reinterpret_cast(gdb.lookup_type("u8").pointer())
        data = bytes(u8_ptr[0:length]) if False else bytes(
            int((u8_ptr + i).dereference()) & 0xFF for i in range(min(length, 4096))
        )
        return data.decode("utf-8", "replace")
    except Exception:
        return "<unreadable string>"


# ---------------------------------------------------------------------------
# Vec / slice raw access (used when printers are absent, and for &str)
# ---------------------------------------------------------------------------

def _unwrap_unique(val):
    """Unique<T>/NonNull<T> -> raw pointer value."""
    ptr = val["pointer"]
    if ptr.type.code == gdb.TYPE_CODE_PTR:
        return ptr
    # NonNull: pointer is a struct whose first field is the raw pointer
    # (1.84+: pointer: PointerInner or similar); unwrap first field.
    return ptr[ptr.type.fields()[0]]


def _vec_ptr_len(vec):
    """Vec<T> -> (data_ptr_value, len)."""
    inner = vec["buf"]["inner"]
    ptr = _unwrap_unique(inner["ptr"])
    length = int(vec["len"])
    elem_ty = None
    # Recover T from the Vec type's template argument.
    try:
        elem_ty = vec.type.strip_typedefs().template_argument(0)
    except Exception:
        pass
    if elem_ty is not None:
        try:
            ptr = ptr.reinterpret_cast(gdb.Type.pointer(elem_ty))
        except Exception:
            pass
    return ptr, length


_REF_TABLE = [None]


def _alloc_ref(val):
    _REF_TABLE.append(val)
    return len(_REF_TABLE) - 1


def _with_ref(d, val, trunc):
    if trunc:
        d["ref"] = _alloc_ref(val)
    return d


def _read_vec(val, depth, max_items, max_depth, sub=None, t_label=None, start=0):
    """Serialize Vec<T>/VecDeque/BinaryHeap(inner)/slices to a DVal seq."""
    pp = gdb.default_visualizer(val)
    if pp is not None and hasattr(pp, "children"):
        try:
            children = list(pp.children())
            total = len(children)
            s = min(start, total)
            end = min(total, s + max_items)
            items = [_serialize(v, depth + 1, max_items, max_depth) for _k, v in children[s:end]]
            out = {"k": "seq", "len": total, "items": items}
            if sub:
                out["sub"] = sub
            if t_label:
                out["t"] = t_label
            return _with_ref(out, val, end < total)
        except Exception:
            pass
    # Raw fallback for Vec<T>
    try:
        ptr, length = _vec_ptr_len(val)
        s = min(start, length)
        end = min(length, s + max_items)
        items = [_serialize((ptr + i).dereference(), depth + 1, max_items, max_depth) for i in range(s, end)]
        out = {"k": "seq", "len": length, "items": items}
        if sub:
            out["sub"] = sub
        if t_label:
            out["t"] = t_label
        return _with_ref(out, val, end < length)
    except Exception:
        return {"k": "raw", "t": t_label or "Vec", "text": str(val)}


# ---------------------------------------------------------------------------
# Option / enum handling
# ---------------------------------------------------------------------------

def _variant(val, names):
    """Return (variant_name, variant_value) for the first accessible name."""
    for name in names:
        try:
            return name, val[name]
        except Exception:
            continue
    return None, None


def _option_of_enum(val):
    """(is_some, payload) for an enum value (Option or user enum).

    Rust enums in DWARF: the active variant is a named field of the value;
    a field-less variant (None) is a zero-field struct.  Niche-optimized
    Option<T> exposes only the active variant.
    """
    fields = val.type.fields()
    if not fields:
        return False, None
    # Multi-field enum: fields[0] is the discriminant, the rest are variants.
    named = [f.name for f in fields if f.name]
    if named:
        name, payload = _variant(val, named)
        if name is None:
            return False, None
        # payload is a variant struct; unwrap its first field if any
        try:
            pf = payload.type.fields()
            if pf and pf[0].name is None:
                payload = payload[pf[0]]
        except Exception:
            pass
        return True, payload
    return False, None


# ---------------------------------------------------------------------------
# Rc / Box / RefCell / Ref
# ---------------------------------------------------------------------------

def _rc_inner_value(val):
    """Rc<T>/Arc<T> -> the T value inside RcInner (through RefCell/UnsafeCell
    wrappers when present, transparently)."""
    ptr = _unwrap_unique(val["ptr"])
    inner = ptr.dereference()
    v = inner["value"]
    # RefCell<T> {borrow, value: UnsafeCell<T>} and UnsafeCell<T> {value: T}:
    # unwrap "value" fields while the type is one of these wrappers.
    for _ in range(3):
        try:
            fname = _display_name(v.type)
            if (fname.startswith("RefCell<") or fname.startswith("UnsafeCell<")) and "value" in [
                f.name for f in v.type.fields()
            ]:
                v = v["value"]
                continue
        except Exception:
            pass
        break
    return v


def _box_deref(val):
    """Box<T> -> T value.  Box is a raw pointer at the DWARF level
    (inside enums it appears as *mut T)."""
    if val.type.code == gdb.TYPE_CODE_PTR:
        return val.dereference()
    try:
        fields = val.type.fields()
        if len(fields) == 1:
            inner = val[fields[0]]
            if inner.type.code == gdb.TYPE_CODE_PTR:
                return inner.dereference()
            return _box_deref(inner)
    except Exception:
        pass
    return val


def _refcell_deref(val):
    """RefCell<T> -> T value (UnsafeCell.value)."""
    return val["value"]["value"]


def _ref_deref(val):
    """Ref<T>/RefMut<T> -> T value (transparent deref; the rust-gdb quirk).
    Layout: {value: NonNull<T>, borrow: BorrowRef}."""
    return _unwrap_unique(val["value"]).dereference()


# ---------------------------------------------------------------------------
# LeetCode nodes
# ---------------------------------------------------------------------------

MAX_TREE_NODES = 64
MAX_LIST_NODES = 64


def _opt_tree_payload(val):
    """Option<Rc<RefCell<TreeNode>>> -> (node_payload_or_None, addr_or_None).

    Returns (None, None) for None/empty; detects the active variant by
    trying the "Some" field.
    """
    fields = val.type.fields()
    named = [f.name for f in fields if f.name]
    if not named or named[0] != "Some":
        return None, None
    try:
        rc = val["Some"]["__0"]
    except Exception:
        return None, None
    ptr = _unwrap_unique(rc["ptr"])
    addr = int(ptr)
    if addr == 0:
        return None, None
    return rc, addr


def _serialize_tree(val, depth=0):
    """Option<Rc<RefCell<TreeNode>>> -> DVal tree."""
    root_rc, root_addr = _opt_tree_payload(val)
    if root_rc is None:
        return {"k": "null", "t": "None"}
    try:
        root_node = _rc_inner_value(root_rc)
    except Exception:
        return {"k": "raw", "t": "TreeNode", "text": "<tree error>"}
    root_val = int(root_node["val"])
    out = [_d_int(root_val)]
    seen = {root_addr}
    queue = [root_node]
    count = 1
    while queue and count < MAX_TREE_NODES:
        node = queue.pop(0)
        for child_name in ("left", "right"):
            child_rc, child_addr = _opt_tree_payload(node[child_name])
            if child_rc is None:
                out.append(None)
            elif child_addr in seen or count >= MAX_TREE_NODES:
                out.append({"k": "raw", "text": "<cycle>"})
            else:
                seen.add(child_addr)
                try:
                    child = _rc_inner_value(child_rc)
                except Exception:
                    out.append({"k": "raw", "text": "<invalid>"})
                    continue
                out.append(_d_int(child["val"]))
                count += 1
                queue.append(child)
    while out and out[-1] is None:
        out.pop()
    return {"k": "tree", "val": _d_int(root_val), "nodes": out}


def _serialize_tree_struct(val, depth=0):
    """A bare TreeNode struct value -> DVal tree (BFS level-order)."""
    root_val = int(val["val"])
    out = [_d_int(root_val)]
    seen = set()
    if val.address is not None:
        seen.add(int(val.address))
    queue = [val]
    count = 1
    while queue and count < MAX_TREE_NODES:
        node = queue.pop(0)
        for child_name in ("left", "right"):
            child_rc, child_addr = _opt_tree_payload(node[child_name])
            if child_rc is None:
                out.append(None)
            elif child_addr in seen or count >= MAX_TREE_NODES:
                out.append({"k": "raw", "text": "<cycle>"})
            else:
                seen.add(child_addr)
                try:
                    child = _rc_inner_value(child_rc)
                except Exception:
                    out.append({"k": "raw", "text": "<invalid>"})
                    continue
                out.append(_d_int(child["val"]))
                count += 1
                queue.append(child)
    while out and out[-1] is None:
        out.pop()
    return {"k": "tree", "val": _d_int(root_val), "nodes": out}


def _serialize_list(val, depth=0):
    """Option<Box<ListNode>> -> DVal list."""
    fields = val.type.fields()
    named = [f.name for f in fields if f.name]
    if not named or named[0] != "Some":
        return {"k": "null", "t": "None"}
    try:
        box_ptr = val["Some"]["__0"]
        node = box_ptr.dereference() if box_ptr.type.code == gdb.TYPE_CODE_PTR else _box_deref(box_ptr)
    except Exception:
        return {"k": "null", "t": "None"}
    head_val = None
    out = []
    seen = {}
    cur = node
    cycle_to = None
    while len(out) < MAX_LIST_NODES:
        addr = int(cur.address) if cur.address is not None else 0
        if addr and addr in seen:
            cycle_to = seen[addr]
            break
        if addr:
            seen[addr] = len(out)
        try:
            v = int(cur["val"])
            if head_val is None:
                head_val = v
            out.append(_d_int(v))
            nxt = cur["next"]
            nfields = [f.name for f in nxt.type.fields() if f.name]
            if not nfields or nfields[0] != "Some":
                break
            nptr = nxt["Some"]["__0"]
            cur = nptr.dereference() if nptr.type.code == gdb.TYPE_CODE_PTR else _box_deref(nptr)
        except Exception:
            out.append({"k": "raw", "text": "<invalid>"})
            break
    res = {"k": "list", "val": _d_int(head_val or 0), "nodes": out}
    if cycle_to is not None:
        res["cycleTo"] = cycle_to
    return res


# ---------------------------------------------------------------------------
# Collections via printers (HashMap / HashSet / BTreeMap / BTreeSet / VecDeque)
# ---------------------------------------------------------------------------

def _serialize_maplike(val, depth, max_items, max_depth, kind, t_label, start=0):
    pp = gdb.default_visualizer(val)
    if pp is None or not hasattr(pp, "children"):
        return {"k": "raw", "t": t_label, "text": str(val)}
    try:
        children = list(pp.children())
    except Exception:
        return {"k": "raw", "t": t_label, "text": str(val)}
    if kind == "map":
        total = len(children) // 2
        s = min(start, total)
        end = min(total, s + max_items)
        entries = []
        for idx in range(s, end):
            k = _serialize(children[idx * 2][1], depth + 1, max_items, max_depth)
            v = _serialize(children[idx * 2 + 1][1], depth + 1, max_items, max_depth)
            entries.append([k, v])
        return _with_ref({"k": "map", "t": t_label, "len": total, "entries": entries}, val, end < total)
    total = len(children)
    s = min(start, total)
    end = min(total, s + max_items)
    items = [_serialize(c[1], depth + 1, max_items, max_depth) for c in children[s:end]]
    return _with_ref({"k": "set", "t": t_label, "len": total, "items": items}, val, end < total)


def _serialize_heap(val, depth, max_items, max_depth, start=0):
    """BinaryHeap<T>: inner Vec<T> (heap order)."""
    try:
        inner = val["data"]
        return _read_vec(inner, depth, max_items, max_depth, sub="heap", t_label="BinaryHeap", start=start)
    except Exception:
        return {"k": "raw", "t": "BinaryHeap", "text": str(val)}


# ---------------------------------------------------------------------------
# The main serializer
# ---------------------------------------------------------------------------

def _serialize(val, depth=0, max_items=32, max_depth=4, start=0):
    if depth > max_depth:
        return {"k": "raw", "text": "…"}
    try:
        tname = _display_name(val.type)
    except Exception:
        return {"k": "raw", "text": str(val)}
    code = val.type.code

    # --- primitives ---
    if code in (gdb.TYPE_CODE_BOOL,):
        b = _read_bool(val)
        return {"k": "bool", "v": b} if b is not None else {"k": "raw", "text": str(val)}
    if code in (gdb.TYPE_CODE_INT, gdb.TYPE_CODE_CHAR):
        if tname == "char":
            try:
                iv = int(val)
                return {"k": "char", "v": chr(iv), "code": iv, "t": "char"}
            except Exception:
                pass
        i = _read_int(val)
        return _d_int(i) if i is not None else {"k": "raw", "text": str(val)}
    if code == gdb.TYPE_CODE_FLT:
        f = _read_f64(val)
        return _d_float(f) if f is not None else {"k": "raw", "text": str(val)}
    if code == gdb.TYPE_CODE_ARRAY:
        try:
            lo, hi = val.type.range()
            total = hi - lo + 1
            n = min(total, max_items)
            items = [_serialize(val[lo + i], depth + 1, max_items, max_depth) for i in range(n)]
            return {"k": "seq", "t": _short_type(tname), "len": total, "items": items}
        except Exception:
            return {"k": "raw", "text": str(val)}

    # --- &str / String ---
    if tname.startswith("&str") or "&str" in tname[:12]:
        return _d_str(_read_string(val), "&str")
    if tname == "String" or tname.startswith("String<"):
        return _d_str(_read_string(val), "String")

    # --- Vec / VecDeque ---
    if tname.startswith("Vec<"):
        return _read_vec(val, depth, max_items, max_depth, t_label="Vec", start=start)
    if tname.startswith("VecDeque<"):
        return _read_vec(val, depth, max_items, max_depth, sub="deque", t_label="VecDeque", start=start)

    # --- HashMap / HashSet / BTreeMap / BTreeSet ---
    if tname.startswith("HashMap<"):
        return _serialize_maplike(val, depth, max_items, max_depth, "map", "HashMap", start=start)
    if tname.startswith("HashSet<"):
        return _serialize_maplike(val, depth, max_items, max_depth, "set", "HashSet", start=start)
    if tname.startswith("BTreeMap<"):
        return _serialize_maplike(val, depth, max_items, max_depth, "map", "BTreeMap", start=start)
    if tname.startswith("BTreeSet<"):
        return _serialize_maplike(val, depth, max_items, max_depth, "set", "BTreeSet", start=start)

    # --- BinaryHeap ---
    if tname.startswith("BinaryHeap<"):
        return _serialize_heap(val, depth, max_items, max_depth, start=start)

    # --- refs: &, &mut (fat or thin) ---
    if tname.startswith("&"):
        try:
            target_name = _display_name(val.type.target())
            if target_name.startswith("[") or target_name == "str":
                pp = gdb.default_visualizer(val)
                if pp is not None and hasattr(pp, "children"):
                    return _read_vec(val, depth, max_items, max_depth, t_label=target_name)
                try:
                    return _d_str(_read_string(val), "&str") if target_name == "str" else {"k": "raw", "text": str(val)}
                except Exception:
                    return {"k": "raw", "text": str(val)}
            if int(val) == 0:
                return {"k": "null", "t": "null"}
            return _serialize(val.referenced_value(), depth + 1, max_items, max_depth)
        except Exception:
            return {"k": "raw", "text": str(val)}

    # --- Rc / Arc / Box / RefCell / Ref / RefMut: transparent deref ---
    if tname.startswith("MaybeDangling<"):
        try:
            return _serialize(val[val.type.fields()[0]], depth, max_items, max_depth)
        except Exception:
            return {"k": "raw", "text": str(val)}
    if tname.startswith("Ref<") or tname.startswith("RefMut<"):
        try:
            return _serialize(_ref_deref(val), depth + 1, max_items, max_depth)
        except Exception:
            return {"k": "raw", "text": str(val)}
    if tname.startswith("Rc<") or tname.startswith("Arc<"):
        try:
            return _serialize(_rc_inner_value(val), depth + 1, max_items, max_depth)
        except Exception:
            return {"k": "raw", "text": str(val)}
    if tname.startswith("Box<"):
        try:
            return _serialize(_box_deref(val), depth + 1, max_items, max_depth)
        except Exception:
            return {"k": "raw", "text": str(val)}
    if tname.startswith("RefCell<"):
        try:
            return _serialize(_refcell_deref(val), depth + 1, max_items, max_depth)
        except Exception:
            return {"k": "raw", "text": str(val)}

    # --- structs/unions/enums (Option, tuples, user types) ---
    if code == gdb.TYPE_CODE_STRUCT or code == gdb.TYPE_CODE_UNION:
        if "TreeNode" in tname and tname.startswith("Option<"):
            try:
                return _serialize_tree(val)
            except Exception:
                return {"k": "raw", "t": "TreeNode", "text": "<tree error>"}
        if "ListNode" in tname and tname.startswith("Option<"):
            try:
                return _serialize_list(val)
            except Exception:
                return {"k": "raw", "t": "ListNode", "text": "<list error>"}

        named = [f.name for f in val.type.fields() if f.name]
        fields_all = val.type.fields()

        if (
            fields_all
            and named
            and all(n.startswith("__") for n in named)
            and len(named) == len(fields_all)
        ):
            items = [_serialize(val[f], depth + 1, max_items, max_depth) for f in fields_all]
            return {"k": "seq", "sub": "tuple", "t": "tuple", "len": len(items), "items": items}

        is_enum = (
            len(fields_all) >= 2
            and fields_all[0].name is None
            and bool(getattr(fields_all[0], "artificial", False))
        )
        if is_enum and named:
            name, payload = _variant(val, named)
            if name is None:
                return {"k": "raw", "t": _short_type(tname), "text": str(val)}
            if name == "None":
                return {"k": "null", "t": "None"}
            try:
                pf = payload.type.fields()
                if len(pf) == 1 and pf[0].name in (None, "__0"):
                    payload = payload[pf[0]]
            except Exception:
                pass
            if name == "Some":
                return _serialize(payload, depth + 1, max_items, max_depth)
            try:
                inner = _serialize(payload, depth + 1, max_items, max_depth)
            except Exception:
                inner = {"k": "null"}
            return {"k": "enum", "t": _short_type(tname), "variant": name, "payload": inner}

        if tname.endswith("TreeNode") and "TreeNode" in tname:
            try:
                return _serialize_tree_struct(val)
            except Exception:
                pass
        f_out = []
        for f in fields_all:
            if f.name is None:
                continue
            try:
                f_out.append([f.name, _serialize(val[f], depth + 1, max_items, max_depth)])
            except Exception as e:
                f_out.append([f.name, {"k": "unavail", "reason": str(e)}])
        return {"k": "struct", "t": _short_type(tname) or "struct", "fields": f_out}

    if code == gdb.TYPE_CODE_PTR:
        try:
            addr = int(val)
            if addr == 0:
                return {"k": "null", "t": "null"}
            return {"k": "ptr", "addr": hex(addr)}
        except Exception:
            return {"k": "raw", "text": str(val)}

    return {"k": "raw", "t": _short_type(tname), "text": str(val)}


def _short_type(tname: str) -> str:
    """Option<i32> / Shape (strip ::<variant> suffixes gdb appends)."""
    return tname.split("::")[-1] if tname and "::" in tname and "{" not in tname else tname


def _get_locals(frame):
    """Visible locals + args of a frame, walking to the function block."""
    variables = {}
    block = frame.block()
    sal = frame.find_sal()
    while block is not None and not block.is_global and not block.is_static:
        for sym in block:
            if not (sym.is_argument or sym.is_variable):
                continue
            name = sym.name
            if name in variables or not name:
                continue
            # Skip compiler temporaries (__0 in some layouts) and self
            if name.startswith("__") or name in ("self", "_tmp"):
                continue
            try:
                val = sym.value(frame)
                variables[name] = _serialize(val)
            except Exception as e:
                variables[name] = {"k": "unavail", "reason": str(e)}
        if block.function is not None:
            break
        block = block.superblock
    return variables


def _clean_func_name(raw_name):
    if not raw_name:
        return ""
    name = raw_name.strip()
    # solution::Solution::two_sum -> two_sum  (crate name varies)
    m = re.match(r"^(?:[a-z_][a-z0-9_]*::)?Solution::(\w+)", name)
    if m:
        return m.group(1)
    # main / main::{closure#0}
    m = re.match(r"^(?:[a-z_][a-z0-9_]*::)?main$", name)
    if m:
        return "main"
    return name


class LcLocalsCommand(gdb.Command):
    """Print current frame locals and args as compact JSON prefixed with LC_JSON:"""

    def __init__(self):
        super().__init__("lc-locals", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        global _REF_TABLE
        _REF_TABLE = [None]
        frame = gdb.selected_frame()
        sal = frame.find_sal()
        try:
            variables = _get_locals(frame)
        except Exception as e:
            variables = {"<error>": f"locals walk failed: {e}"}
        payload = {
            "func": _clean_func_name(frame.name()),
            "file": sal.symtab.filename if sal.symtab else None,
            "line": sal.line,
            "printers": _printers_loaded,
            "locals": variables,
        }
        gdb.write("LC_JSON:" + json.dumps(payload, separators=(",", ":")) + "\n")


class LcEvalCommand(gdb.Command):
    """Evaluate a Rust expression in the selected frame and print LC_EVAL:<json>."""

    def __init__(self):
        super().__init__("lc-eval", gdb.COMMAND_DATA)

    def invoke(self, arg, from_tty):
        expr = arg.strip()
        try:
            val = gdb.parse_and_eval(expr)
            res = _serialize(val)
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
            res = _serialize(_REF_TABLE[ref], depth=0, max_items=count, max_depth=3, start=start)
            gdb.write("LC_EXPAND:" + json.dumps(res, separators=(",", ":")) + "\n")
        except Exception as e:
            gdb.write("LC_EXPAND_ERR:" + json.dumps(str(e), separators=(",", ":")) + "\n")


LcLocalsCommand()
LcEvalCommand()
LcExpandCommand()
