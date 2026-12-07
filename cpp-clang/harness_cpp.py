#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""LeetCode C++ harness generator with exact line-offset preservation."""

import json
import sys
from typing import Any, Dict, List


PREAMBLE = """\
#include <algorithm>
#include <array>
#include <bitset>
#include <climits>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <fstream>
#include <functional>
#include <iostream>
#include <limits>
#include <list>
#include <map>
#include <numeric>
#include <queue>
#include <set>
#include <sstream>
#include <stack>
#include <stdexcept>
#include <string>
#include <tuple>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>
using namespace std;

struct ListNode {
    int val;
    ListNode *next;
    ListNode() : val(0), next(nullptr) {}
    ListNode(int x) : val(x), next(nullptr) {}
    ListNode(int x, ListNode *next) : val(x), next(next) {}
};

struct TreeNode {
    int val;
    TreeNode *left;
    TreeNode *right;
    TreeNode() : val(0), left(nullptr), right(nullptr) {}
    TreeNode(int x) : val(x), left(nullptr), right(nullptr) {}
    TreeNode(int x, TreeNode *left, TreeNode *right) : val(x), left(left), right(right) {}
};
"""

assert PREAMBLE.endswith("\n")
LINE_OFFSET = PREAMBLE.count("\n")


EPILOGUE_RUNTIME = r"""
namespace _lc {

struct Json {
    enum Kind { Null, Bool, Int, Double, String, Array } kind = Null;
    bool b = false;
    long long i = 0;
    double d = 0.0;
    std::string s;
    std::vector<Json> arr;
};

struct Parser {
    const std::string &src;
    size_t pos = 0;

    void skip_ws() {
        while (pos < src.size() && (src[pos] == ' ' || src[pos] == '\t' || src[pos] == '\r' || src[pos] == '\n'))
            ++pos;
    }

    Json parse() {
        skip_ws();
        if (pos >= src.size()) throw std::runtime_error("unexpected EOF in JSON");
        char c = src[pos];
        if (c == 'n') return parse_null();
        if (c == 't' || c == 'f') return parse_bool();
        if (c == '"') return parse_string();
        if (c == '[') return parse_array();
        if (c == '-' || (c >= '0' && c <= '9')) return parse_number();
        throw std::runtime_error(std::string("unexpected char in JSON: ") + c);
    }

    Json parse_null() {
        if (src.compare(pos, 4, "null") != 0) throw std::runtime_error("invalid null");
        pos += 4;
        return Json{};
    }

    Json parse_bool() {
        Json j;
        j.kind = Json::Bool;
        if (src.compare(pos, 4, "true") == 0) {
            pos += 4;
            j.b = true;
            return j;
        }
        if (src.compare(pos, 5, "false") == 0) {
            pos += 5;
            j.b = false;
            return j;
        }
        throw std::runtime_error("invalid bool");
    }

    Json parse_string() {
        ++pos; // opening '"'
        std::string out;
        while (pos < src.size()) {
            char c = src[pos++];
            if (c == '"') {
                Json j;
                j.kind = Json::String;
                j.s = std::move(out);
                return j;
            }
            if (c == '\\') {
                if (pos >= src.size()) throw std::runtime_error("unterminated escape");
                char e = src[pos++];
                switch (e) {
                    case '"': out.push_back('"'); break;
                    case '\\': out.push_back('\\'); break;
                    case '/': out.push_back('/'); break;
                    case 'b': out.push_back('\b'); break;
                    case 'f': out.push_back('\f'); break;
                    case 'n': out.push_back('\n'); break;
                    case 'r': out.push_back('\r'); break;
                    case 't': out.push_back('\t'); break;
                    default: out.push_back(e); break;
                }
            } else {
                out.push_back(c);
            }
        }
        throw std::runtime_error("unterminated string");
    }

    Json parse_number() {
        size_t start = pos;
        bool is_float = false;
        if (src[pos] == '-') ++pos;
        while (pos < src.size() && src[pos] >= '0' && src[pos] <= '9') ++pos;
        if (pos < src.size() && src[pos] == '.') {
            is_float = true;
            ++pos;
            while (pos < src.size() && src[pos] >= '0' && src[pos] <= '9') ++pos;
        }
        if (pos < src.size() && (src[pos] == 'e' || src[pos] == 'E')) {
            is_float = true;
            ++pos;
            if (pos < src.size() && (src[pos] == '+' || src[pos] == '-')) ++pos;
            while (pos < src.size() && src[pos] >= '0' && src[pos] <= '9') ++pos;
        }
        std::string tok = src.substr(start, pos - start);
        Json j;
        if (is_float) {
            j.kind = Json::Double;
            j.d = std::stod(tok);
        } else {
            j.kind = Json::Int;
            j.i = std::stoll(tok);
            j.d = static_cast<double>(j.i);
        }
        return j;
    }

    Json parse_array() {
        ++pos; // '['
        Json j;
        j.kind = Json::Array;
        skip_ws();
        if (pos < src.size() && src[pos] == ']') {
            ++pos;
            return j;
        }
        while (pos < src.size()) {
            j.arr.push_back(parse());
            skip_ws();
            if (pos < src.size() && src[pos] == ',') {
                ++pos;
                continue;
            }
            if (pos < src.size() && src[pos] == ']') {
                ++pos;
                return j;
            }
            throw std::runtime_error("expected ',' or ']' in array");
        }
        throw std::runtime_error("unterminated array");
    }
};

static inline Json parse_json(const std::string &s) {
    Parser p{s, 0};
    return p.parse();
}

template <typename T>
struct Deser;

template <>
struct Deser<int> {
    static int from(const Json &j) { return static_cast<int>(j.i); }
};

template <>
struct Deser<long long> {
    static long long from(const Json &j) { return j.i; }
};

template <>
struct Deser<double> {
    static double from(const Json &j) { return j.kind == Json::Int ? static_cast<double>(j.i) : j.d; }
};

template <>
struct Deser<bool> {
    static bool from(const Json &j) { return j.b; }
};

template <>
struct Deser<char> {
    static char from(const Json &j) { return j.s.empty() ? '\0' : j.s[0]; }
};

template <>
struct Deser<std::string> {
    static std::string from(const Json &j) { return j.s; }
};

static inline ListNode *deser_list_node(const Json &j) {
    if (j.kind != Json::Array || j.arr.empty()) return nullptr;
    ListNode dummy(0);
    ListNode *cur = &dummy;
    for (const auto &el : j.arr) {
        cur->next = new ListNode(static_cast<int>(el.i));
        cur = cur->next;
    }
    return dummy.next;
}

template <>
struct Deser<ListNode *> {
    static ListNode *from(const Json &j) { return deser_list_node(j); }
};

static inline TreeNode *deser_tree_node(const Json &j) {
    if (j.kind != Json::Array || j.arr.empty() || j.arr[0].kind == Json::Null) return nullptr;
    TreeNode *root = new TreeNode(static_cast<int>(j.arr[0].i));
    std::queue<TreeNode *> q;
    q.push(root);
    size_t i = 1;
    size_t n = j.arr.size();
    while (!q.empty() && i < n) {
        TreeNode *node = q.front();
        q.pop();
        if (i < n && j.arr[i].kind != Json::Null) {
            node->left = new TreeNode(static_cast<int>(j.arr[i].i));
            q.push(node->left);
        }
        ++i;
        if (i < n && j.arr[i].kind != Json::Null) {
            node->right = new TreeNode(static_cast<int>(j.arr[i].i));
            q.push(node->right);
        }
        ++i;
    }
    return root;
}

template <>
struct Deser<TreeNode *> {
    static TreeNode *from(const Json &j) { return deser_tree_node(j); }
};

template <typename T>
struct Deser<std::vector<T>> {
    static std::vector<T> from(const Json &j) {
        std::vector<T> out;
        out.reserve(j.arr.size());
        for (const auto &el : j.arr) out.push_back(Deser<T>::from(el));
        return out;
    }
};

static inline std::string escape_json_str(const std::string &s) {
    std::string out = "\"";
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
        }
    }
    out.push_back('"');
    return out;
}

static inline std::string ser(int v) { return std::to_string(v); }
static inline std::string ser(long long v) { return std::to_string(v); }
static inline std::string ser(bool v) { return v ? "true" : "false"; }
static inline std::string ser(char v) { return escape_json_str(std::string(1, v)); }
static inline std::string ser(const std::string &v) { return escape_json_str(v); }

// Shortest round-trip decimal form: start from %.17g and drop trailing digits
// while the value still parses back to the exact same double (strtod check).
// NaN and +-Inf are not representable in JSON, so they serialize to null
// (matching LeetCode, whose own JSON encoder emits null for them).
static inline std::string ser(double v) {
    if (v != v || v == std::numeric_limits<double>::infinity() || v == -std::numeric_limits<double>::infinity())
        return "null";
    char buf[64];
    std::snprintf(buf, sizeof(buf), "%.17g", v);
    std::string s(buf);
    for (size_t len = s.size(); len > 1; --len) {
        std::string cand = s.substr(0, len);
        char *end = nullptr;
        double back = std::strtod(cand.c_str(), &end);
        if (end && *end == '\0' && back == v) {
            s = cand;
        } else {
            break;
        }
    }
    return s;
}

static inline std::string ser(ListNode *head) {
    std::string out = "[";
    std::unordered_set<uintptr_t> seen;
    ListNode *cur = head;
    int count = 0;
    while (cur != nullptr && count < 1000) {
        if (count > 0) out += ",";
        uintptr_t addr = reinterpret_cast<uintptr_t>(cur);
        if (seen.count(addr)) {
            out += "\"<cycle>\"";
            break;
        }
        seen.insert(addr);
        out += std::to_string(cur->val);
        cur = cur->next;
        ++count;
    }
    out += "]";
    return out;
}

static inline std::string ser(TreeNode *root) {
    if (root == nullptr) return "[]";
    std::vector<std::string> items;
    std::queue<TreeNode *> q;
    std::unordered_set<uintptr_t> seen;
    q.push(root);
    int count = 0;
    while (!q.empty() && count < 1000) {
        TreeNode *node = q.front();
        q.pop();
        if (node == nullptr) {
            items.push_back("null");
        } else {
            uintptr_t addr = reinterpret_cast<uintptr_t>(node);
            if (seen.count(addr)) {
                items.push_back("\"<cycle>\"");
                continue;
            }
            seen.insert(addr);
            items.push_back(std::to_string(node->val));
            ++count;
            q.push(node->left);
            q.push(node->right);
        }
    }
    while (!items.empty() && items.back() == "null") items.pop_back();
    std::string out = "[";
    for (size_t i = 0; i < items.size(); ++i) {
        if (i > 0) out += ",";
        out += items[i];
    }
    out += "]";
    return out;
}

template <typename T>
static inline std::string ser(const std::vector<T> &vec) {
    std::string out = "[";
    for (size_t i = 0; i < vec.size(); ++i) {
        if (i > 0) out += ",";
        out += ser(vec[i]);
    }
    out += "]";
    return out;
}

static inline std::vector<std::string> load_lines(const std::vector<std::string> &defaults) {
    const char *tc_path = std::getenv("LC_TESTCASE_FILE");
    if (!tc_path || !*tc_path) return defaults;
    std::ifstream ifs(tc_path);
    if (!ifs) return defaults;
    std::vector<std::string> lines;
    std::string ln;
    while (std::getline(ifs, ln)) {
        while (!ln.empty() && (ln.back() == '\r' || ln.back() == '\n' || ln.back() == ' ' || ln.back() == '\t'))
            ln.pop_back();
        size_t start = 0;
        while (start < ln.size() && (ln[start] == ' ' || ln[start] == '\t')) ++start;
        if (start < ln.size()) lines.push_back(ln.substr(start));
    }
    return lines;
}

static inline void emit_return(const std::string &ret_json) {
    std::cout.flush();
    std::fflush(stdout);
    const char *ret_path = std::getenv("LC_RET_FILE");
    if (ret_path && *ret_path) {
        std::ofstream ofs(ret_path, std::ios::trunc);
        ofs << ret_json;
        ofs.flush();
    } else {
        std::printf("\n__LC_RETURN__:%s\n", ret_json.c_str());
        std::fflush(stdout);
    }
}

} // namespace _lc
"""


EPILOGUE_DECLS = r"""
namespace _lc {

struct Json {
    enum Kind { Null, Bool, Int, Double, String, Array } kind = Null;
    bool b = false;
    long long i = 0;
    double d = 0.0;
    std::string s;
    std::vector<Json> arr;
};

Json parse_json(const std::string &s);
ListNode *deser_list_node(const Json &j);
TreeNode *deser_tree_node(const Json &j);

template <typename T>
struct Deser;

template <> struct Deser<int> { static int from(const Json &j) { return static_cast<int>(j.i); } };
template <> struct Deser<long long> { static long long from(const Json &j) { return j.i; } };
template <> struct Deser<double> { static double from(const Json &j) { return j.kind == Json::Int ? static_cast<double>(j.i) : j.d; } };
template <> struct Deser<bool> { static bool from(const Json &j) { return j.b; } };
template <> struct Deser<char> { static char from(const Json &j) { return j.s.empty() ? '\0' : j.s[0]; } };
template <> struct Deser<std::string> { static std::string from(const Json &j) { return j.s; } };
template <> struct Deser<ListNode *> { static ListNode *from(const Json &j) { return deser_list_node(j); } };
template <> struct Deser<TreeNode *> { static TreeNode *from(const Json &j) { return deser_tree_node(j); } };

template <typename T>
struct Deser<std::vector<T>> {
    static std::vector<T> from(const Json &j) {
        std::vector<T> out;
        out.reserve(j.arr.size());
        for (const auto &el : j.arr) out.push_back(Deser<T>::from(el));
        return out;
    }
};

std::string ser(int v);
std::string ser(long long v);
std::string ser(bool v);
std::string ser(char v);
std::string ser(const std::string &v);
std::string ser(double v);
std::string ser(ListNode *head);
std::string ser(TreeNode *root);

template <typename T>
inline std::string ser(const std::vector<T> &vec) {
    std::string out = "[";
    for (size_t i = 0; i < vec.size(); ++i) {
        if (i > 0) out += ",";
        out += ser(vec[i]);
    }
    out += "]";
    return out;
}

std::vector<std::string> load_lines(const std::vector<std::string> &defaults);
void emit_return(const std::string &ret_json);

} // namespace _lc
"""

PCH_HEADER = PREAMBLE + EPILOGUE_DECLS


def build_runtime_cpp() -> str:
    """Return a standalone C++ translation unit implementing EPILOGUE_DECLS
    for precompilation into /opt/lc-debug/lc_runtime.o."""
    impl = EPILOGUE_RUNTIME
    impl = impl.replace("static inline Json parse_json", "Json parse_json")
    impl = impl.replace("static inline ListNode *deser_list_node", "ListNode *deser_list_node")
    impl = impl.replace("static inline TreeNode *deser_tree_node", "TreeNode *deser_tree_node")
    impl = impl.replace("static inline std::string ser(", "std::string ser(")
    impl = impl.replace("static inline std::vector<std::string> load_lines", "std::vector<std::string> load_lines")
    impl = impl.replace("static inline void emit_return", "void emit_return")
    return PREAMBLE + impl


def lc_type_to_cpp(type_name: str) -> str:
    t = type_name.strip()
    if t.endswith("[]"):
        return f"std::vector<{lc_type_to_cpp(t[:-2])}>"
    if t.startswith("list<") and t.endswith(">"):
        return f"std::vector<{lc_type_to_cpp(t[5:-1])}>"
    mapping = {
        "integer": "int",
        "int": "int",
        "long": "long long",
        "double": "double",
        "float": "double",
        "boolean": "bool",
        "bool": "bool",
        "character": "char",
        "char": "char",
        "string": "std::string",
        "ListNode": "ListNode *",
        "TreeNode": "TreeNode *",
        "void": "void",
    }
    if t in mapping:
        return mapping[t]
    raise ValueError(f"Unsupported LeetCode C++ type: {type_name!r}")


def parse_test_case_lines(test_case: Any) -> List[str]:
    if isinstance(test_case, list):
        return [str(x).strip() for x in test_case if str(x).strip() != ""]
    if isinstance(test_case, str):
        return [ln.strip() for ln in test_case.splitlines() if ln.strip() != ""]
    raise TypeError(f"Unsupported test_case type: {type(test_case).__name__}")


def _cpp_string_literal(s: str) -> str:
    escaped = (
        s.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")
    )
    return f'"{escaped}"'


def generate_harness(
    meta_data: Any,
    user_code: str,
    test_case: Any,
) -> Dict[str, Any]:
    """Generate a C++17 source file wrapping LeetCode user_code.

    Returns a dict with:
      - source: full C++ source string
      - line_offset: number of preamble lines before user_code line 1
                     (cpp_line = user_line + line_offset)
      - user_line_count: number of lines in user_code
      - entry_name: Solution method name from metaData
    """
    if isinstance(meta_data, str):
        meta = json.loads(meta_data)
    elif isinstance(meta_data, dict):
        meta = meta_data
    else:
        raise TypeError("meta_data must be a JSON string or dict")

    normalized_code = user_code.replace("\r\n", "\n").replace("\r", "\n")
    user_lines = normalized_code.split("\n")
    if normalized_code.endswith("\n"):
        user_line_count = len(user_lines) - 1
        code_block = normalized_code
    else:
        user_line_count = len(user_lines)
        code_block = normalized_code + "\n"

    raw_lines = parse_test_case_lines(test_case)
    params = meta.get("params", [])
    entry_name = meta["name"]
    ret_type_lc = (meta.get("return") or {}).get("type", "void")

    defaults_init = ", ".join(_cpp_string_literal(ln) for ln in raw_lines)

    arg_decls: List[str] = []
    arg_names: List[str] = []
    for idx, p in enumerate(params):
        cpp_ty = lc_type_to_cpp(p.get("type", ""))
        vname = f"_arg_{idx}"
        arg_decls.append(
            f"    {cpp_ty} {vname} = _lc::Deser<{cpp_ty}>::from(_lc::parse_json(_lines.at({idx})));"
        )
        arg_names.append(vname)

    call_args = ", ".join(arg_names)
    if ret_type_lc == "void":
        out_spec = meta.get("output") or {}
        if "paramindex" in out_spec:
            pidx = int(out_spec["paramindex"])
            call_block = (
                f"    _sol.{entry_name}({call_args});\n"
                f"    _lc::emit_return(_lc::ser(_arg_{pidx}));"
            )
        else:
            call_block = (
                f"    _sol.{entry_name}({call_args});\n"
                f'    _lc::emit_return("null");'
            )
    else:
        call_block = (
            f"    auto _res = _sol.{entry_name}({call_args});\n"
            f"    _lc::emit_return(_lc::ser(_res));"
        )

    main_fn = (
        "\nint main() {\n"
        '    if (const char *_out = std::getenv("LC_STDOUT_FILE"); _out && *_out) {\n'
        '        std::freopen(_out, "w", stdout);\n'
        "    }\n"
        "    std::setvbuf(stdout, nullptr, _IONBF, 0);\n"
        "    std::cout.setf(std::ios::unitbuf);\n"
        f"    std::vector<std::string> _defaults = {{{defaults_init}}};\n"
        "    auto _lines = _lc::load_lines(_defaults);\n"
        + "\n".join(arg_decls)
        + ("\n" if arg_decls else "")
        + "    Solution _sol;\n"
        + call_block
        + "\n    return 0;\n}\n"
    )

    source = PREAMBLE + code_block + EPILOGUE_RUNTIME + main_fn
    return {
        "source": source,
        "source_with_pch": code_block + main_fn,
        "line_offset": LINE_OFFSET,
        "user_line_count": user_line_count,
        "entry_name": entry_name,
    }


def main() -> None:
    if len(sys.argv) < 2:
        print(
            "Usage: harness_cpp.py <input.json>  (keys: metaData, code, testCase)",
            file=sys.stderr,
        )
        sys.exit(2)
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        req = json.load(f)
    out = generate_harness(req["metaData"], req["code"], req["testCase"])
    print(json.dumps(out))


if __name__ == "__main__":
    main()
