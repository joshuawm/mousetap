#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""LeetCode Swift harness generator with 1:1 user-line-preserving layout (line_offset == 0).

Layout of the generated sol_<hash>.swift:
    <user code>                 <- line 1 of the user's editor buffer (line_offset = 0)
    // --- LC_HARNESS_BELOW ---
    ListNode / TreeNode definitions (pure Swift, zero Foundation dependency)
    Minimal JSON parser/serializer + stdout redirection + _lcMain()
"""

import json
import os
import re
from typing import Any, Dict, List, Optional, Tuple

LINE_OFFSET = 0


def _find_harness_module() -> Optional[str]:
    env = (os.environ.get("LC_SWIFT_HARNESS_DIR") or "").strip()
    if env == "0":
        return None
    if env and os.path.isfile(os.path.join(env, "LcHarness.swiftmodule")):
        return env
    for d in ("/opt/lc-debug/swift", "/tmp"):
        if os.path.isfile(os.path.join(d, "LcHarness.swiftmodule")) and os.path.isfile(
            os.path.join(d, "LcHarness.o")
        ):
            return d
    return None


def emit_module_source() -> str:
    """Return standalone Swift source to precompile LcHarness.swiftmodule + LcHarness.o."""
    return SWIFT_RUNTIME


def _swift_string_literal(s: str) -> str:
    esc = (
        s.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")
    )
    return f'"{esc}"'


def _design_members(code: str, name: str) -> str:
    code = re.sub(r'//[^\n]*|/\*.*?\*/|""".*?"""|"(?:\\.|[^"\\])*"', " ", code, flags=re.S)
    declaration = rf"\b(?:class|struct|extension)\s+{re.escape(name)}\b[^{{]*{{"
    members = []
    for match in re.finditer(declaration, code):
        start = match.end()
        depth = 1
        for brace in re.compile(r"[{}]").finditer(code, start):
            if depth == 1:
                members.append(code[start:brace.start()])
            depth += 1 if brace[0] == "{" else -1
            if depth == 0:
                break
            start = brace.end()
    return "\n".join(members)


def _parse_user_params(user_code: str, fn_name: str) -> Optional[List[Tuple[str, bool]]]:
    """Return list of (external_label_or_empty, is_inout) for `func <fn_name>(...)`."""
    declaration = r"\binit" if fn_name == "init" else rf"\bfunc\s+{re.escape(fn_name)}"
    m = re.search(rf"{declaration}\s*\(([^)]*)\)", user_code)
    if not m:
        return None
    raw = m.group(1).strip()
    if not raw:
        return []
    # Split top-level commas
    parts: List[str] = []
    depth = 0
    cur: List[str] = []
    for ch in raw:
        if ch in "([<":
            depth += 1
        elif ch in ")]>":
            depth -= 1
        if ch == "," and depth == 0:
            parts.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    if cur:
        parts.append("".join(cur).strip())

    out: List[Tuple[str, bool]] = []
    for p in parts:
        if ":" not in p:
            continue
        lhs, rhs = p.split(":", 1)
        tokens = lhs.strip().split()
        label = "" if (tokens and tokens[0] == "_") else (tokens[0] if tokens else "")
        is_inout = rhs.strip().startswith("inout ")
        out.append((label, is_inout))
    return out


def _deser_expr(lc_type: str, idx: int) -> str:
    mapping = {
        "integer": f"_lcAsInt(_lcParseJson(_lcLines[{idx}]))",
        "long": f"_lcAsInt(_lcParseJson(_lcLines[{idx}]))",
        "double": f"_lcAsDouble(_lcParseJson(_lcLines[{idx}]))",
        "boolean": f"_lcAsBool(_lcParseJson(_lcLines[{idx}]))",
        "string": f"_lcAsString(_lcParseJson(_lcLines[{idx}]))",
        "character": f"Character(_lcAsString(_lcParseJson(_lcLines[{idx}])))",
        "integer[]": f"_lcAsIntArray(_lcParseJson(_lcLines[{idx}]))",
        "double[]": f"_lcAsDoubleArray(_lcParseJson(_lcLines[{idx}]))",
        "string[]": f"_lcAsStringArray(_lcParseJson(_lcLines[{idx}]))",
        "integer[][]": f"_lcAsInt2D(_lcParseJson(_lcLines[{idx}]))",
        "string[][]": f"_lcAsString2D(_lcParseJson(_lcLines[{idx}]))",
        "character[][]": f"_lcAsChar2D(_lcParseJson(_lcLines[{idx}]))",
        "ListNode": f"_lcAsListNode(_lcParseJson(_lcLines[{idx}]))",
        "TreeNode": f"_lcAsTreeNode(_lcParseJson(_lcLines[{idx}]))",
    }
    if lc_type not in mapping:
        raise ValueError(f"Unsupported Swift parameter type: {lc_type}")
    return mapping[lc_type]


def _ser_expr(lc_type: str, var_name: str) -> str:
    mapping = {
        "integer": f"String({var_name})",
        "long": f"String({var_name})",
        "double": f"String({var_name})",
        "boolean": f"({var_name} ? \"true\" : \"false\")",
        "string": f"_lcEscapeJson({var_name})",
        "character": f"_lcEscapeJson(String({var_name}))",
        "integer[]": f"_lcSerIntArray({var_name})",
        "double[]": f"_lcSerDoubleArray({var_name})",
        "string[]": f"_lcSerStringArray({var_name})",
        "integer[][]": f"_lcSerInt2D({var_name})",
        "string[][]": f"_lcSerString2D({var_name})",
        "character[][]": f"_lcSerChar2D({var_name})",
        "ListNode": f"_lcSerListNode({var_name})",
        "TreeNode": f"_lcSerTreeNode({var_name})",
    }
    if lc_type not in mapping:
        raise ValueError(f"Unsupported Swift return type: {lc_type}")
    return mapping[lc_type]


SWIFT_RUNTIME = r"""
// --- LC_HARNESS_BELOW ---
// Direct libc bindings via @_silgen_name avoid `import Glibc` / Clang module
// builds (~3-4s faster swiftc compiles and zero C header dependencies).
@_silgen_name("getenv") func _lcGetenv(_ name: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>?
@_silgen_name("fopen") func _lcFopen(_ path: UnsafePointer<CChar>, _ mode: UnsafePointer<CChar>) -> UnsafeMutableRawPointer?
@_silgen_name("fputs") func _lcFputs(_ s: UnsafePointer<CChar>, _ fp: UnsafeMutableRawPointer) -> Int32
@_silgen_name("fclose") func _lcFclose(_ fp: UnsafeMutableRawPointer) -> Int32
@_silgen_name("fread") func _lcFread(_ buf: UnsafeMutableRawPointer, _ sz: Int, _ n: Int, _ fp: UnsafeMutableRawPointer) -> Int
@_silgen_name("open") func _lcOpen(_ path: UnsafePointer<CChar>, _ flags: Int32, _ mode: UInt32) -> Int32
@_silgen_name("dup2") func _lcDup2(_ oldfd: Int32, _ newfd: Int32) -> Int32
@_silgen_name("close") func _lcClose(_ fd: Int32) -> Int32
@_silgen_name("fflush") func _lcFflush(_ fp: UnsafeMutableRawPointer?) -> Int32

public class ListNode {
    public var val: Int
    public var next: ListNode?
    public init() { self.val = 0; self.next = nil }
    public init(_ val: Int) { self.val = val; self.next = nil }
    public init(_ val: Int, _ next: ListNode?) { self.val = val; self.next = next }
}

public class TreeNode {
    public var val: Int
    public var left: TreeNode?
    public var right: TreeNode?
    public init() { self.val = 0; self.left = nil; self.right = nil }
    public init(_ val: Int) { self.val = val; self.left = nil; self.right = nil }
    public init(_ val: Int, _ left: TreeNode?, _ right: TreeNode?) {
        self.val = val; self.left = left; self.right = right
    }
}

public enum _LcJson {
    case null
    case bool(Bool)
    case num(Double)
    case str(String)
    case arr([_LcJson])
}

struct _LcJsonParser {
    let chars: [UInt8]
    var i: Int = 0
    init(_ s: String) { self.chars = Array(s.utf8) }
    mutating func skipWs() {
        while i < chars.count && (chars[i] == 32 || chars[i] == 9 || chars[i] == 10 || chars[i] == 13) { i += 1 }
    }
    mutating func parse() -> _LcJson {
        skipWs()
        if i >= chars.count { return .null }
        switch chars[i] {
        case 91: return parseArr()
        case 34: return .str(parseStr())
        case 116: i += 4; return .bool(true)
        case 102: i += 5; return .bool(false)
        case 110: i += 4; return .null
        default: return parseNum()
        }
    }
    mutating func parseArr() -> _LcJson {
        i += 1; skipWs()
        var out: [_LcJson] = []
        if i < chars.count && chars[i] == 93 { i += 1; return .arr(out) }
        while i < chars.count {
            out.append(parse()); skipWs()
            if i < chars.count && chars[i] == 44 { i += 1; continue }
            if i < chars.count && chars[i] == 93 { i += 1; break }
            break
        }
        return .arr(out)
    }
    mutating func parseStr() -> String {
        i += 1
        var bytes: [UInt8] = []
        while i < chars.count {
            let c = chars[i]; i += 1
            if c == 34 { break }
            if c == 92 && i < chars.count {
                let e = chars[i]; i += 1
                switch e {
                case 110: bytes.append(10)
                case 114: bytes.append(13)
                case 116: bytes.append(9)
                default: bytes.append(e)
                }
            } else {
                bytes.append(c)
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }
    mutating func parseNum() -> _LcJson {
        let st = i
        while i < chars.count {
            let c = chars[i]
            if (c >= 48 && c <= 57) || c == 45 || c == 43 || c == 46 || c == 101 || c == 69 { i += 1 }
            else { break }
        }
        let s = String(decoding: chars[st..<i], as: UTF8.self)
        return .num(Double(s) ?? 0.0)
    }
}

public func _lcParseJson(_ s: String) -> _LcJson {
    var p = _LcJsonParser(s)
    return p.parse()
}
public func _lcAsInt(_ j: _LcJson) -> Int { if case .num(let d) = j { return Int(d) }; return 0 }
public func _lcAsDouble(_ j: _LcJson) -> Double { if case .num(let d) = j { return d }; return 0.0 }
public func _lcAsBool(_ j: _LcJson) -> Bool { if case .bool(let b) = j { return b }; return false }
public func _lcAsString(_ j: _LcJson) -> String { if case .str(let s) = j { return s }; return "" }
public func _lcAsIntArray(_ j: _LcJson) -> [Int] { if case .arr(let a) = j { return a.map(_lcAsInt) }; return [] }
public func _lcAsDoubleArray(_ j: _LcJson) -> [Double] { if case .arr(let a) = j { return a.map(_lcAsDouble) }; return [] }
public func _lcAsStringArray(_ j: _LcJson) -> [String] { if case .arr(let a) = j { return a.map(_lcAsString) }; return [] }
public func _lcAsInt2D(_ j: _LcJson) -> [[Int]] { if case .arr(let a) = j { return a.map(_lcAsIntArray) }; return [] }
public func _lcAsString2D(_ j: _LcJson) -> [[String]] { if case .arr(let a) = j { return a.map(_lcAsStringArray) }; return [] }
public func _lcAsChar2D(_ j: _LcJson) -> [[Character]] {
    if case .arr(let a) = j { return a.map { _lcAsStringArray($0).map { Character($0) } } }
    return []
}
public func _lcAsListNode(_ j: _LcJson) -> ListNode? {
    guard case .arr(let a) = j, !a.isEmpty else { return nil }
    let dummy = ListNode(0)
    var cur = dummy
    for x in a { cur.next = ListNode(_lcAsInt(x)); cur = cur.next! }
    return dummy.next
}
public func _lcAsTreeNode(_ j: _LcJson) -> TreeNode? {
    guard case .arr(let a) = j, !a.isEmpty else { return nil }
    if case .null = a[0] { return nil }
    let root = TreeNode(_lcAsInt(a[0]))
    var q: [TreeNode] = [root]
    var head = 0
    var idx = 1
    while head < q.count && idx < a.count {
        let cur = q[head]; head += 1
        if idx < a.count {
            if case .null = a[idx] {} else { cur.left = TreeNode(_lcAsInt(a[idx])); q.append(cur.left!) }
        }
        idx += 1
        if idx < a.count {
            if case .null = a[idx] {} else { cur.right = TreeNode(_lcAsInt(a[idx])); q.append(cur.right!) }
        }
        idx += 1
    }
    return root
}

public func _lcEscapeJson(_ s: String) -> String {
    var out = "\""
    for ch in s {
        switch ch {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default: out.append(ch)
        }
    }
    out += "\""
    return out
}
public func _lcSerIntArray(_ a: [Int]) -> String { "[" + a.map { String($0) }.joined(separator: ",") + "]" }
public func _lcSerDoubleArray(_ a: [Double]) -> String { "[" + a.map { String($0) }.joined(separator: ",") + "]" }
public func _lcSerStringArray(_ a: [String]) -> String { "[" + a.map(_lcEscapeJson).joined(separator: ",") + "]" }
public func _lcSerInt2D(_ a: [[Int]]) -> String { "[" + a.map(_lcSerIntArray).joined(separator: ",") + "]" }
public func _lcSerString2D(_ a: [[String]]) -> String { "[" + a.map(_lcSerStringArray).joined(separator: ",") + "]" }
public func _lcSerChar2D(_ a: [[Character]]) -> String {
    "[" + a.map { "[" + $0.map { _lcEscapeJson(String($0)) }.joined(separator: ",") + "]" }.joined(separator: ",") + "]"
}
public func _lcSerListNode(_ head: ListNode?) -> String {
    var out: [String] = []
    var cur = head
    var seen = Set<ObjectIdentifier>()
    while let node = cur {
        guard seen.insert(ObjectIdentifier(node)).inserted else {
            out.append(_lcEscapeJson("<cycle>"))
            break
        }
        precondition(seen.count <= 100000, "ListNode result exceeds node limit")
        out.append(String(node.val))
        cur = node.next
    }
    return "[" + out.joined(separator: ",") + "]"
}
public func _lcSerTreeNode(_ root: TreeNode?) -> String {
    guard let root = root else { return "[]" }
    var out: [String] = []
    var q: [TreeNode?] = [root]
    var head = 0
    var seen = Set<ObjectIdentifier>()
    while head < q.count {
        let cur = q[head]; head += 1
        if let node = cur {
            guard seen.insert(ObjectIdentifier(node)).inserted else {
                out.append(_lcEscapeJson("<cycle>"))
                continue
            }
            precondition(seen.count <= 100000, "TreeNode result exceeds node limit")
            out.append(String(node.val))
            q.append(node.left); q.append(node.right)
        } else {
            out.append("null")
        }
    }
    while out.last == "null" { out.removeLast() }
    return "[" + out.joined(separator: ",") + "]"
}

public func _lcRedirectStdout() {
    if let p = _lcGetenv("LC_STDOUT_FILE") {
        // O_WRONLY (1) | O_CREAT (64) | O_TRUNC (512) = 577 on Linux
        let fd = _lcOpen(p, 577, 0o644)
        if fd >= 0 { _ = _lcDup2(fd, 1); _ = _lcClose(fd) }
    }
}

func _lcTrim(_ s: Substring) -> String {
    var a = s.startIndex, b = s.endIndex
    while a < b && (s[a] == " " || s[a] == "\r" || s[a] == "\t") { a = s.index(after: a) }
    while b > a {
        let p = s.index(before: b)
        if s[p] == " " || s[p] == "\r" || s[p] == "\t" { b = p } else { break }
    }
    return String(s[a..<b])
}

public func _lcLoadLines(_ defaults: [String]) -> [String] {
    guard let p = _lcGetenv("LC_TESTCASE_FILE") else { return defaults }
    guard let fp = _lcFopen(p, "r") else { return defaults }
    defer { _ = _lcFclose(fp) }
    var bytes: [UInt8] = []
    var buf = [UInt8](repeating: 0, count: 4096)
    while true {
        let n = _lcFread(&buf, 1, buf.count, fp)
        if n > 0 { bytes.append(contentsOf: buf[0..<n]) }
        if n < buf.count { break }
    }
    let content = String(decoding: bytes, as: UTF8.self)
    let lines = content.split(separator: "\n").map(_lcTrim).filter { !$0.isEmpty }
    return lines.isEmpty ? defaults : lines
}

public func _lcEmitReturn(_ json: String) {
    _ = _lcFflush(nil)
    let path = _lcGetenv("LC_RET_FILE").map { String(cString: $0) } ?? "/tmp/lc_ret.json"
    if let fp = _lcFopen(path, "w") {
        _ = json.withCString { _lcFputs($0, fp) }
        _ = _lcFclose(fp)
    }
}
"""


def _design_driver(plan, code):
    lines = ["    var _results = [String]()"]
    members = _design_members(code, plan["className"])
    signatures = {}
    for index, call in enumerate(plan["calls"]):
        method = call["method"]
        name = "init" if call["ctor"] else method
        if name not in signatures:
            signatures[name] = _parse_user_params(members, name)
        sig = signatures[name]
        args = []
        for position, arg in enumerate(call["args"]):
            label, inout = sig[position] if sig and position < len(sig) else ("", False)
            value = _deser_expr(arg["type"], 0).replace("_lcLines[0]", _swift_string_literal(arg["raw"]))
            if inout:
                local = f"_arg_{index}_{position}"
                lines.append(f"    var {local} = {value}")
                value = f"&{local}"
            args.append(f"{label}: {value}" if label else value)
        invocation = f"{method}({', '.join(args)})"
        if call["ctor"]:
            declaration = "var " if not index else ""
            lines.append(f"    {declaration}_instance = {invocation}")
        else:
            invocation = "_instance." + invocation
            if call["returns"] != "void":
                lines.append(f'    _results.append({_ser_expr(call["returns"], invocation)})')
                continue
            lines.append("    " + invocation)
        lines.append('    _results.append("null")')
    lines.append('    _lcEmitReturn("[" + _results.joined(separator: ",") + "]")')
    return "\n".join(lines)


def generate_harness(meta: Dict[str, Any], code: str, test_case: Any) -> Dict[str, Any]:
    if not meta or not ("name" in meta or "design" in meta):
        raise ValueError("metaData missing function name")
    fn_name = str(meta.get("name", "_lcDesign"))
    params = meta.get("params") or []
    ret_type = (meta.get("return") or {}).get("type", "void")

    user_code = code.replace("\r\n", "\n").replace("\r", "\n")
    if not user_code.endswith("\n"):
        user_code += "\n"
    user_line_count = user_code.count("\n")

    raw_lines = parse_test_case_lines(test_case)
    defaults_swift = ", ".join(_swift_string_literal(ln) for ln in raw_lines)

    parsed_sig = _parse_user_params(user_code, fn_name)
    deser_lines: List[str] = []
    call_args: List[str] = []
    for idx, p in enumerate(params):
        p_type = str(p.get("type", "integer"))
        label = ""
        is_inout = False
        if parsed_sig is not None and idx < len(parsed_sig):
            label, is_inout = parsed_sig[idx]
        kw = "var" if is_inout else "let"
        deser_lines.append(f"    {kw} _arg_{idx} = {_deser_expr(p_type, idx)}")
        arg_ref = f"&_arg_{idx}" if is_inout else f"_arg_{idx}"
        call_args.append(f"{label}: {arg_ref}" if label else arg_ref)

    call_str = f"Solution().{fn_name}({', '.join(call_args)})"
    if ret_type == "void":
        pidx = (meta.get("output") or {}).get("paramindex")
        if pidx is not None:
            p_type = str(params[int(pidx)].get("type", "integer"))
            call_block = f"    {call_str}\n    _lcEmitReturn({_ser_expr(p_type, f'_arg_{int(pidx)}')})"
        else:
            call_block = f"    {call_str}\n    _lcEmitReturn(\"null\")"
    else:
        call_block = f"    let _res = {call_str}\n    _lcEmitReturn({_ser_expr(ret_type, '_res')})"

    if "design" in meta:
        call_block = _design_driver(meta["design"], user_code)
    main_fn = f"""
func _lcMain() {{
    _lcRedirectStdout()
    let _lcLines = _lcLoadLines([{defaults_swift}])
{chr(10).join(deser_lines)}
{call_block}
}}
_lcMain()
"""

    if _find_harness_module() is not None:
        source = "import LcHarness\n" + user_code + main_fn
        line_offset = 1
    else:
        source = user_code + SWIFT_RUNTIME + main_fn
        line_offset = LINE_OFFSET

    return {
        "source": source,
        "line_offset": line_offset,
        "user_line_count": user_line_count,
        "entry_name": fn_name,
        "error": None,
    }


def parse_test_case_lines(test_case: Any) -> List[str]:
    if isinstance(test_case, list):
        return [str(x).strip() for x in test_case if str(x).strip() != ""]
    if isinstance(test_case, str):
        return [ln.strip() for ln in test_case.splitlines() if ln.strip() != ""]
    raise TypeError(f"Unsupported test_case type: {type(test_case).__name__}")
