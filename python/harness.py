#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""LeetCode Python harness generator with exact line-offset preservation."""

import json
import sys
from typing import Any, Dict, List, Optional, Tuple


PREAMBLE = '''\
import bisect
import collections
import copy
import decimal
import fractions
import functools
import heapq
import itertools
import json as _lc_json
import math
import operator
import random
import re
import string
import sys
from bisect import bisect_left, bisect_right, insort, insort_left, insort_right
from collections import Counter, OrderedDict, defaultdict, deque, namedtuple
from functools import cache, cmp_to_key, lru_cache, partial, reduce
from heapq import heapify, heappop, heappush, heappushpop, heapreplace, nlargest, nsmallest
from itertools import (
    accumulate,
    chain,
    combinations,
    combinations_with_replacement,
    count,
    cycle,
    groupby,
    islice,
    pairwise,
    permutations,
    product,
    repeat,
    zip_longest,
)
from math import ceil, comb, factorial, floor, gcd, inf, isqrt, lcm, log, log2, log10, nan, perm, sqrt
from typing import Any, Callable, Dict, Iterable, Iterator, List, Mapping, Optional, Sequence, Set, Tuple, Union

try:
    import sortedcontainers
    from sortedcontainers import SortedDict, SortedList, SortedSet
except ImportError:
    pass


class ListNode:
    def __init__(self, val: int = 0, next: Optional["ListNode"] = None):
        self.val = val
        self.next = next

    def __repr__(self) -> str:
        vals = []
        seen = set()
        cur = self
        while cur is not None and len(vals) < 32:
            if id(cur) in seen:
                vals.append("...")
                break
            seen.add(id(cur))
            vals.append(repr(cur.val))
            cur = cur.next
        if cur is not None and len(vals) >= 32:
            vals.append("...")
        return f"ListNode([{' -> '.join(vals)}])"


class TreeNode:
    def __init__(
        self,
        val: int = 0,
        left: Optional["TreeNode"] = None,
        right: Optional["TreeNode"] = None,
    ):
        self.val = val
        self.left = left
        self.right = right

    def __repr__(self) -> str:
        return f"TreeNode(val={self.val!r})"


def _lc_deserialize_list_node(arr: Any) -> Optional[ListNode]:
    if not arr:
        return None
    dummy = ListNode(0)
    cur = dummy
    for x in arr:
        cur.next = ListNode(x)
        cur = cur.next
    return dummy.next


def _lc_serialize_list_node(node: Optional[ListNode], max_nodes: int = 100_000) -> Any:
    out = []
    seen = set()
    cur = node
    while cur is not None:
        if len(out) >= max_nodes:
            raise ValueError("ListNode result exceeds node limit")
        if id(cur) in seen:
            out.append("<cycle>")
            break
        seen.add(id(cur))
        out.append(cur.val)
        cur = cur.next
    return out


def _lc_deserialize_tree_node(arr: Any) -> Optional[TreeNode]:
    if not arr or arr[0] is None:
        return None
    root = TreeNode(arr[0])
    q = deque([root])
    i = 1
    n = len(arr)
    while q and i < n:
        node = q.popleft()
        if i < n and arr[i] is not None:
            node.left = TreeNode(arr[i])
            q.append(node.left)
        i += 1
        if i < n and arr[i] is not None:
            node.right = TreeNode(arr[i])
            q.append(node.right)
        i += 1
    return root


def _lc_serialize_tree_node(root: Optional[TreeNode], max_nodes: int = 100_000) -> List[Any]:
    if root is None:
        return []
    out: List[Any] = []
    q = deque([root])
    seen = set()
    count = 0
    while q:
        node = q.popleft()
        if node is None:
            out.append(None)
        else:
            if id(node) in seen:
                out.append("<cycle>")
                continue
            if count >= max_nodes:
                raise ValueError("TreeNode result exceeds node limit")
            seen.add(id(node))
            out.append(node.val)
            count += 1
            q.append(node.left)
            q.append(node.right)
    while out and out[-1] is None:
        out.pop()
    return out


def _lc_deserialize_value(val: Any, type_name: str) -> Any:
    t = type_name.strip()
    if t == "ListNode":
        return _lc_deserialize_list_node(val)
    if t == "TreeNode":
        return _lc_deserialize_tree_node(val)
    if t.endswith("[]"):
        inner = t[:-2]
        if inner in ("ListNode", "TreeNode") or inner.endswith("[]"):
            return [_lc_deserialize_value(item, inner) for item in val]
        return val
    if t.startswith("list<") and t.endswith(">"):
        inner = t[5:-1]
        return [_lc_deserialize_value(item, inner) for item in val]
    return val


def _lc_serialize_value(val: Any, type_name: str) -> Any:
    t = type_name.strip()
    if t == "ListNode" or isinstance(val, ListNode):
        return _lc_serialize_list_node(val)
    if t == "TreeNode" or isinstance(val, TreeNode):
        return _lc_serialize_tree_node(val)
    if t.endswith("[]"):
        inner = t[:-2]
        if isinstance(val, list):
            return [_lc_serialize_value(item, inner) for item in val]
    if t.startswith("list<") and t.endswith(">"):
        inner = t[5:-1]
        if isinstance(val, list):
            return [_lc_serialize_value(item, inner) for item in val]
    return val
'''

# Ensure PREAMBLE ends with exactly one newline so line_offset is exact.
assert PREAMBLE.endswith("\n")
LINE_OFFSET = PREAMBLE.count("\n")


EPILOGUE_TEMPLATE = '''\

def __lc_run():
    _meta = {meta_json}
    _raw_lines = {lines_json}
    _params = _meta.get("params", [])
    if len(_raw_lines) < len(_params):
        raise ValueError(
            f"Expected {{len(_params)}} test-case lines, got {{len(_raw_lines)}}"
        )
    _args = []
    for _param, _raw in zip(_params, _raw_lines):
        _parsed = _lc_json.loads(_raw)
        _args.append(_lc_deserialize_value(_parsed, _param.get("type", "")))
    _sol = Solution()
    _fn = getattr(_sol, _meta["name"])
    _res = _fn(*_args)
    _ret_type = (_meta.get("return") or {{}}).get("type", "")
    if _ret_type == "void":
        _out_spec = _meta.get("output") or {{}}
        if "paramindex" in _out_spec:
            _idx = _out_spec["paramindex"]
            return _lc_serialize_value(_args[_idx], _params[_idx].get("type", ""))
        return None
    return _lc_serialize_value(_res, _ret_type)

__lc_result = __lc_run()
'''


def parse_test_case_lines(test_case: Any) -> List[str]:
    if isinstance(test_case, list):
        return [str(x).strip() for x in test_case if str(x).strip() != ""]
    if isinstance(test_case, str):
        return [ln.strip() for ln in test_case.splitlines() if ln.strip() != ""]
    raise TypeError(f"Unsupported test_case type: {type(test_case).__name__}")


def generate_harness(
    meta_data: Any,
    user_code: str,
    test_case: Any,
) -> Dict[str, Any]:
    """Generate an executable Python script wrapping LeetCode user_code.

    Returns a dict with:
      - source: full Python source string
      - line_offset: number of preamble lines before user_code line 1
                     (script_line = user_line + line_offset)
      - user_line_count: number of lines in user_code
      - entry_name: Solution method name from metaData
    """
    if isinstance(meta_data, str):
        meta = json.loads(meta_data)
    elif isinstance(meta_data, dict):
        meta = meta_data
    else:
        raise TypeError("meta_data must be a JSON string or dict")

    # Normalize CRLF to LF so line numbers always match the editor.
    normalized_code = user_code.replace("\r\n", "\n").replace("\r", "\n")
    user_lines = normalized_code.split("\n")
    if normalized_code.endswith("\n"):
        # Trailing newline doesn't add an extra logical line of user code.
        user_line_count = len(user_lines) - 1
        code_block = normalized_code
    else:
        user_line_count = len(user_lines)
        code_block = normalized_code + "\n"

    raw_lines = parse_test_case_lines(test_case)
    epilogue = EPILOGUE_TEMPLATE.format(
        meta_json=repr(meta),
        lines_json=repr(raw_lines),
    )

    source = PREAMBLE + code_block + epilogue
    return {
        "source": source,
        "line_offset": LINE_OFFSET,
        "user_line_count": user_line_count,
        "entry_name": meta["name"],
    }


_CACHED_BASE_GLOBALS: Optional[Dict[str, Any]] = None


def get_base_globals() -> Dict[str, Any]:
    """Execute PREAMBLE once and return a fresh shallow copy of the runtime globals.

    Used by dbg_daemon.py so resident runs do not re-import stdlib modules or
    redefine ListNode/TreeNode on every run.
    """
    global _CACHED_BASE_GLOBALS
    if _CACHED_BASE_GLOBALS is None:
        ns: Dict[str, Any] = {}
        exec(compile(PREAMBLE, "<leetcode_preamble>", "exec"), ns, ns)
        _CACHED_BASE_GLOBALS = ns
    return dict(_CACHED_BASE_GLOBALS)


def deserialize_args(meta: Dict[str, Any], test_case: Any, ns: Dict[str, Any]) -> List[Any]:
    """Parse raw test_case lines into Python arguments using metaData['params']."""
    raw_lines = parse_test_case_lines(test_case)
    params = meta.get("params", [])
    if len(raw_lines) < len(params):
        raise ValueError(
            f"Expected {len(params)} test-case lines, got {len(raw_lines)}"
        )
    deser = ns["_lc_deserialize_value"]
    args = []
    for param, raw in zip(params, raw_lines):
        parsed = json.loads(raw)
        args.append(deser(parsed, param.get("type", "")))
    return args


def serialize_return(
    meta: Dict[str, Any], args: List[Any], result: Any, ns: Dict[str, Any]
) -> Any:
    """Serialize Solution return value (or in-place output param) to JSON-friendly form."""
    ser = ns["_lc_serialize_value"]
    ret_type = (meta.get("return") or {}).get("type", "")
    if ret_type == "void":
        out_spec = meta.get("output") or {}
        if "paramindex" in out_spec:
            idx = out_spec["paramindex"]
            params = meta.get("params", [])
            return ser(args[idx], params[idx].get("type", ""))
        return None
    return ser(result, ret_type)


def main() -> None:
    if len(sys.argv) < 2:
        print(
            "Usage: harness.py <input.json>  (keys: metaData, code, testCase)",
            file=sys.stderr,
        )
        sys.exit(2)
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        req = json.load(f)
    out = generate_harness(req["metaData"], req["code"], req["testCase"])
    print(json.dumps(out))


if __name__ == "__main__":
    main()
