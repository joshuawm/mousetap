#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""LeetCode C harness generator with user-source line preservation."""

import json
import re
import sys
from typing import Any, Dict, List


PREAMBLE = """#include <assert.h>
#include <ctype.h>
#include <limits.h>
#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#if __has_include(<uthash.h>)
#include <uthash.h>
#endif
struct ListNode { int val; struct ListNode *next; };
struct TreeNode { int val; struct TreeNode *left, *right; };
"""

LINE_OFFSET = PREAMBLE.count("\n")

RUNTIME = r"""
typedef char *_lc_string;
static FILE *_lc_design;
static void _lc_close(FILE *out) {
    if (out != stdout && !_lc_design) fclose(out);
}

static FILE *_lc_return_stream(void) {
    if (_lc_design) return _lc_design;
    const char *path = getenv("LC_RET_FILE");
    if (path && *path) {
        return fopen(path, "w");
    }
    return stdout;
}

static void _lc_emit_int(long long value) {
    FILE *out = _lc_return_stream();
    if (!out) return;
    fprintf(out, "%lld", value);
    _lc_close(out);
}

static void _lc_emit_double(double value) {
    FILE *out = _lc_return_stream();
    if (!out) return;
    fprintf(out, "%.17g", value);
    _lc_close(out);
}

static void _lc_emit_bool(bool value) {
    FILE *out = _lc_return_stream();
    if (!out) return;
    fputs(value ? "true" : "false", out);
    _lc_close(out);
}

static void _lc_emit_string(const char *value) {
    FILE *out = _lc_return_stream();
    if (!out) return;
    if (!value) {
        fputs("null", out);
        _lc_close(out);
        return;
    }
    fputc('"', out);
    if (value) {
        for (const unsigned char *p = (const unsigned char *)value; *p; ++p) {
            switch (*p) {
                case '\\': fputs("\\\\", out); break;
                case '"': fputs("\\\"", out); break;
                case '\n': fputs("\\n", out); break;
                case '\r': fputs("\\r", out); break;
                case '\t': fputs("\\t", out); break;
                default:
                    if (*p < 0x20) fprintf(out, "\\u%04x", *p);
                    else fputc(*p, out);
            }
        }
    }
    fputc('"', out);
    _lc_close(out);
}

static void _lc_emit_int_array(const int *values, int size) {
    FILE *out = _lc_return_stream();
    if (!out) return;
    fputc('[', out);
    for (int i = 0; i < size; ++i) {
        if (i) fputc(',', out);
        fprintf(out, "%d", values[i]);
    }
    fputc(']', out);
    _lc_close(out);
}

static void _lc_emit_list(struct ListNode *node) {
    FILE *out = _lc_return_stream();
    if (!out) return;
    fputc('[', out);
    for (size_t count = 0; node; ++count, node = node->next) {
        if (count >= 100000) {
            fputs("List result exceeds 100000 nodes or contains a cycle\n", stderr);
            exit(1);
        }
        if (count) fputc(',', out);
        fprintf(out, "%d", node->val);
    }
    fputc(']', out);
    _lc_close(out);
}

static void _lc_emit_tree(struct TreeNode *root) {
    FILE *out = _lc_return_stream();
    if (!out) return;
    size_t head = 0, tail = 0, missing = 0;
    struct TreeNode **queue = calloc(200001, sizeof(*queue));
    if (!queue) exit(1);
    if (root) queue[tail++] = root;
    fputc('[', out);
    while (head < tail) {
        struct TreeNode *node = queue[head++];
        if (head > 1) fputc(',', out);
        while (missing) {
            fputs("null,", out);
            --missing;
        }
        fprintf(out, "%d", node->val);
        struct TreeNode *children[] = {node->left, node->right};
        for (int index = 0; index < 2; ++index) {
            if (tail >= 200001) {
                fputs("Tree result exceeds 100000 nodes or contains a cycle\n", stderr);
                exit(1);
            }
            queue[tail++] = children[index];
        }
        while (head < tail && !queue[head]) {
            ++head;
            ++missing;
        }
    }
    free(queue);
    fputc(']', out);
    _lc_close(out);
}
"""


def parse_test_case_lines(test_case: Any) -> List[str]:
    if isinstance(test_case, list):
        return [str(x).strip() for x in test_case if str(x).strip()]
    if isinstance(test_case, str):
        return [line.strip() for line in test_case.splitlines() if line.strip()]
    raise TypeError(f"Unsupported test_case type: {type(test_case).__name__}")


def _c_string(value: str) -> str:
    # Fixed-width byte escapes also represent non-BMP and control characters
    # that C does not accept as JSON-style universal character names.
    return '"' + "".join(
        chr(b) if 32 <= b < 127 and b not in (34, 92) else f"\\{b:03o}"
        for b in value.encode("utf-8")
    ) + '"'


def _scalar_decl(name: str, type_name: str, value: Any) -> str:
    if type_name in ("integer", "int"):
        return f"    int {name} = {int(value)};"
    if type_name == "long":
        return f"    long long {name} = {int(value)}LL;"
    if type_name in ("double", "float"):
        return f"    double {name} = {float(value)!r};"
    if type_name in ("boolean", "bool"):
        return f"    bool {name} = {'true' if value else 'false'};"
    if type_name in ("character", "char"):
        raw = str(value)
        if len(raw) != 1:
            raise ValueError(f"Expected one character for {name}")
        return f"    char {name} = {_c_string(raw)}[0];"
    if type_name == "string":
        return f"    char {name}[] = {_c_string(str(value))};"
    raise ValueError(f"Unsupported LeetCode C type: {type_name!r}")


def _array_decl(name: str, elem_type: str, value: Any) -> List[str]:
    if not isinstance(value, list):
        raise ValueError(f"Expected JSON array for {name}")
    if elem_type == "string":
        if not value:
            return [f"    char **{name} = NULL;", f"    int {name}Size = 0;"]
        # Each literal has independent writable storage, including duplicates.
        items = ", ".join(f"(char[]){{{_c_string(item)}}}" for item in value)
        return [
            f"    _lc_string {name}_storage[] = {{{items}}};",
            f"    char **{name} = {name}_storage;",
            f"    int {name}Size = {len(value)};",
        ]
    if elem_type not in ("integer", "int"):
        raise ValueError(f"Unsupported LeetCode C array type: {elem_type!r}[]")
    if value:
        items = ", ".join(str(int(item)) for item in value)
        return [
            f"    int {name}_storage[] = {{{items}}};",
            f"    int *{name} = {name}_storage;",
            f"    int {name}Size = {len(value)};",
        ]
    return [
        f"    int *{name} = NULL;",
        f"    int {name}Size = 0;",
    ]


def _node_decl(name, kind, values):
    if values is None or values == []:
        return [f"    struct {kind} *{name} = NULL;"]
    if not isinstance(values, list) or values[0] is None:
        raise ValueError(f"Invalid {kind} input")
    fields = ("next",) if kind == "ListNode" else ("left", "right")
    rows = []
    child = 1
    for index, value in enumerate(values):
        if value is None:
            if kind == "ListNode":
                raise ValueError("Invalid null list item")
            continue
        if index >= child:
            raise ValueError("Unreachable tree node")
        links = []
        for field in fields:
            if child < len(values) and values[child] is not None:
                links.append(f".{field} = &{name}[{child}]")
            child += 1
        rows.append(f"        [{index}] = {{" + ", ".join([str(int(value)), *links]) + "},")
    return [f"    static struct {kind} {name}[] = {{", *rows, "    };"]


def _emit_call(entry_name: str, params: List[Dict[str, Any]], return_type: str, receiver=False) -> str:
    args: List[str] = ["_instance"] if receiver else []
    for idx, param in enumerate(params):
        name = f"_arg_{idx}"
        type_name = str(param.get("type", "")).strip()
        args.append(name)
        if type_name.endswith("[]"):
            args.append(f"{name}Size")

    if return_type.endswith("[]"):
        elem_type = return_type[:-2]
        if elem_type not in ("integer", "int"):
            raise ValueError(f"Unsupported LeetCode C return type: {return_type!r}")
        args.append("&_returnSize")
        return (
            "    int _returnSize = 0;\n"
            f"    int *_result = {entry_name}({', '.join(args)});\n"
            "    _lc_emit_int_array(_result, _returnSize);"
        )

    call = f"{entry_name}({', '.join(args)})"
    if return_type == "ListNode":
        return f"    _lc_emit_list({call});"
    if return_type == "TreeNode":
        return f"    _lc_emit_tree({call});"
    if return_type in ("integer", "int", "long", "character", "char"):
        return f"    _lc_emit_int((long long){call});"
    if return_type in ("double", "float"):
        return f"    _lc_emit_double((double){call});"
    if return_type in ("boolean", "bool"):
        return f"    _lc_emit_bool({call});"
    if return_type == "string":
        return f"    _lc_emit_string({call});"
    if return_type == "void":
        return f"    {call};\n    _lc_emit_string(NULL);"
    raise ValueError(f"Unsupported LeetCode C return type: {return_type!r}")


def _design_driver(plan, code):
    class_name = plan["className"]
    prefix = class_name[0].lower() + class_name[1:]
    identifiers = {name.lower(): name for name in re.findall(r"\b([a-zA-Z_]\w*)\s*\(", code)}
    def symbol(suffix):
        name = prefix + suffix[0].upper() + suffix[1:]
        return identifiers.get(name.lower(), name)

    lines = ["    _lc_design = _lc_return_stream();", "    if (!_lc_design) return 1;",
             "    fputc('[', _lc_design);", f"    {class_name} *_instance = NULL;"]
    release = symbol("free")
    for index, call in enumerate(plan["calls"]):
        if index:
            lines.append("    fputc(',', _lc_design);")
        lines.append("    {")
        args = []
        for position, param in enumerate(call["args"]):
            name = f"_arg_{position}"
            kind = param["type"]
            value = json.loads(param["raw"])
            args.append(name)
            if kind.endswith("[]"):
                lines.extend(_array_decl(name, kind[:-2], value))
                args.append(name + "Size")
            elif kind in ("ListNode", "TreeNode"):
                lines.extend(_node_decl(name, kind, value))
            else:
                lines.append(_scalar_decl(name, kind, value))
        if call["ctor"]:
            if index and release.lower() in identifiers:
                lines.append(f"    {release}(_instance);")
            lines.append(f"    _instance = {symbol('create')}({', '.join(args)});")
            lines.append('    fputs("null", _lc_design);')
        else:
            lines.append(_emit_call(symbol(call["method"]), call["args"], call["returns"], True))
        lines.append("    }")
    if release.lower() in identifiers:
        lines.append(f"    {release}(_instance);")
    lines.extend(["    fputc(']', _lc_design);", "    if (_lc_design != stdout) fclose(_lc_design);"])
    return "\n".join(lines)


def generate_harness(meta_data: Any, user_code: str, test_case: Any) -> Dict[str, Any]:
    if isinstance(meta_data, str):
        meta = json.loads(meta_data)
    elif isinstance(meta_data, dict):
        meta = meta_data
    else:
        raise TypeError("meta_data must be a JSON string or dict")

    normalized_code = user_code.replace("\r\n", "\n").replace("\r", "\n")
    user_lines = normalized_code.split("\n")
    user_line_count = len(user_lines) - 1 if normalized_code.endswith("\n") else len(user_lines)
    code_block = normalized_code if normalized_code.endswith("\n") else normalized_code + "\n"

    params = meta.get("params") or []
    raw_lines = parse_test_case_lines(test_case)
    if len(raw_lines) < len(params):
        raise ValueError(f"Expected {len(params)} testcase values, got {len(raw_lines)}")

    declarations: List[str] = []
    for idx, param in enumerate(params):
        name = f"_arg_{idx}"
        type_name = str(param.get("type", "")).strip()
        try:
            value = json.loads(raw_lines[idx])
        except json.JSONDecodeError as exc:
            raise ValueError(f"Invalid JSON testcase value {idx + 1}: {exc}") from exc
        if type_name in ("ListNode", "TreeNode"):
            declarations.extend(_node_decl(name, type_name, value))
        elif type_name.endswith("[]"):
            declarations.extend(_array_decl(name, type_name[:-2], value))
        else:
            declarations.append(_scalar_decl(name, type_name, value))

    entry_name = str(meta.get("name", "main"))
    return_type = str((meta.get("return") or {}).get("type", "void")).strip()
    call_block = (_design_driver(meta["design"], normalized_code) if "design" in meta
                  else _emit_call(entry_name, params, return_type))
    main_fn = (
        "\nint main(void) {\n"
        '    const char *_stdout_path = getenv("LC_STDOUT_FILE");\n'
        '    if (_stdout_path && *_stdout_path) freopen(_stdout_path, "w", stdout);\n'
        "    setvbuf(stdout, NULL, _IONBF, 0);\n"
        '    const char *_stderr_path = getenv("LC_STDERR_FILE");\n'
        '    if (_stderr_path && *_stderr_path) freopen(_stderr_path, "w", stderr);\n'
        "    setvbuf(stderr, NULL, _IONBF, 0);\n"
        + "\n".join(declarations)
        + ("\n" if declarations else "")
        + call_block
        + "\n    return 0;\n}\n"
    )

    return {
        "source": PREAMBLE + code_block + RUNTIME + main_fn,
        "line_offset": LINE_OFFSET,
        "user_line_count": user_line_count,
        "entry_name": entry_name,
    }


def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: harness_c.py <input.json>", file=sys.stderr)
        raise SystemExit(2)
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        req = json.load(handle)
    print(json.dumps(generate_harness(req["metaData"], req["code"], req["testCase"])))


if __name__ == "__main__":
    main()
