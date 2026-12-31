# SPDX-License-Identifier: Apache-2.0
"""Python runtime for call plans built by src/protocol/problem_spec.js.

The plan already carries parsed values and a type tree for every argument and
return value, so this module only maps JSON values to/from Python objects and
drives the calls. It mirrors src/protocol/lc_runtime.js; keep the wire formats of
the two in sync (compat sweeps cover both).
"""

from __future__ import annotations

import json
from collections import deque
from typing import Any, Callable, Dict, List, Optional

MAX_NODES = 100_000


# ---------------------------------------------------------------------------
# LeetCode custom Node classes (constructor signatures follow the templates)
# ---------------------------------------------------------------------------
class _NaryNode:
    def __init__(self, val: Any = None, children: Optional[List[Any]] = None):
        self.val = val
        self.children = children if children is not None else []

    def __repr__(self) -> str:
        return f"Node(val={self.val!r}, children={len(self.children or [])})"


class _GraphNode:
    def __init__(self, val: Any = 0, neighbors: Optional[List[Any]] = None):
        self.val = val
        self.neighbors = neighbors if neighbors is not None else []

    def __repr__(self) -> str:
        return f"Node(val={self.val!r}, neighbors={[getattr(n, 'val', n) for n in self.neighbors or []]})"


class _RandomListNode:
    def __init__(self, x: Any = 0, next: Any = None, random: Any = None):
        self.val = int(x) if isinstance(x, (int, float)) and not isinstance(x, bool) else x
        self.next = next
        self.random = random

    def __repr__(self) -> str:
        return f"Node(val={self.val!r}, random={getattr(self.random, 'val', None)!r})"


class _TreeNextNode:
    def __init__(self, val: Any = 0, left: Any = None, right: Any = None, next: Any = None):
        self.val = val
        self.left = left
        self.right = right
        self.next = next

    def __repr__(self) -> str:
        return f"Node(val={self.val!r}, next={getattr(self.next, 'val', None)!r})"


_NODE_BASES = {
    "nary": _NaryNode,
    "graph": _GraphNode,
    "random_list": _RandomListNode,
    "tree_next": _TreeNextNode,
}


def make_node_class(shape: str) -> type:
    """Fresh `Node` class per run so user monkey-patching cannot leak."""
    base = _NODE_BASES.get(shape)
    if base is None:
        raise ValueError(f"Unknown Node shape: {shape}")
    return type("Node", (base,), {})


# ---------------------------------------------------------------------------
# Codecs
# ---------------------------------------------------------------------------
def _build_tree(arr: Any, make: Callable[[Any], Any]) -> Any:
    if not isinstance(arr, list) or not arr or arr[0] is None:
        return None
    root = make(arr[0])
    q = deque([root])
    i, n = 1, len(arr)
    while q and i < n:
        node = q.popleft()
        if i < n and arr[i] is not None:
            node.left = make(arr[i])
            q.append(node.left)
        i += 1
        if i < n and arr[i] is not None:
            node.right = make(arr[i])
            q.append(node.right)
        i += 1
    return root


def _encode_tree(root: Any) -> List[Any]:
    if root is None:
        return []
    out: List[Any] = []
    q = deque([root])
    seen = set()
    while q:
        node = q.popleft()
        if node is None:
            out.append(None)
            continue
        if id(node) in seen:
            out.append("<cycle>")
            continue
        if len(seen) >= MAX_NODES:
            raise ValueError("TreeNode result exceeds node limit")
        seen.add(id(node))
        out.append(node.val)
        q.append(getattr(node, "left", None))
        q.append(getattr(node, "right", None))
    while out and out[-1] is None:
        out.pop()
    return out


def _encode_tree_next(root: Any) -> List[Any]:
    """[1,'#',2,3,'#',...]: levels from left/right, values via user `next` links."""
    if root is None:
        return []
    out: List[Any] = []
    level = [root]
    seen = set()
    emitted = 0
    while level:
        cur = level[0]
        visited = set()
        while cur is not None and id(cur) not in visited:
            if emitted >= MAX_NODES:
                raise ValueError("Tree result exceeds node limit")
            emitted += 1
            visited.add(id(cur))
            out.append(cur.val)
            cur = getattr(cur, "next", None)
        out.append("#")
        nxt = []
        for node in level:
            if id(node) in seen:
                continue
            if len(seen) >= MAX_NODES:
                raise ValueError("Tree result exceeds node limit")
            seen.add(id(node))
            if getattr(node, "left", None) is not None:
                nxt.append(node.left)
            if getattr(node, "right", None) is not None:
                nxt.append(node.right)
        level = nxt
    return out


def _build_list(arr: Any, list_cls: type) -> Any:
    if not isinstance(arr, list) or not arr:
        return None
    dummy = list_cls(0)
    cur = dummy
    for v in arr:
        cur.next = list_cls(v)
        cur = cur.next
    return dummy.next


def _encode_list(head: Any) -> List[Any]:
    out: List[Any] = []
    seen = set()
    node = head
    while node is not None:
        if len(out) >= MAX_NODES:
            raise ValueError("ListNode result exceeds node limit")
        if id(node) in seen:
            out.append("<cycle>")
            break
        seen.add(id(node))
        out.append(node.val)
        node = getattr(node, "next", None)
    return out


def _build_random_list(arr: Any, node_cls: type) -> Any:
    if not isinstance(arr, list) or not arr:
        return None
    nodes = [node_cls(pair[0] if isinstance(pair, list) else pair) for pair in arr]
    for i, node in enumerate(nodes):
        node.next = nodes[i + 1] if i + 1 < len(nodes) else None
        r = arr[i][1] if isinstance(arr[i], list) and len(arr[i]) > 1 else None
        node.random = nodes[r] if isinstance(r, int) and 0 <= r < len(nodes) else None
    return nodes[0]


def _encode_random_list(head: Any) -> List[Any]:
    nodes: List[Any] = []
    index: Dict[int, int] = {}
    node = head
    while node is not None and id(node) not in index:
        if len(nodes) >= MAX_NODES:
            raise ValueError("List result exceeds node limit")
        index[id(node)] = len(nodes)
        nodes.append(node)
        node = getattr(node, "next", None)
    out = []
    for n in nodes:
        r = getattr(n, "random", None)
        out.append([n.val, None if r is None else index.get(id(r))])
    return out


def _build_nary(arr: Any, node_cls: type) -> Any:
    if not isinstance(arr, list) or not arr or arr[0] is None:
        return None
    root = node_cls(arr[0], [])
    q = deque([root])
    i, n = 2, len(arr)  # arr[1] is the null closing the root level
    while q and i < n:
        parent = q.popleft()
        while i < n and arr[i] is not None:
            child = node_cls(arr[i], [])
            parent.children.append(child)
            q.append(child)
            i += 1
        i += 1
    return root


def _encode_nary(root: Any) -> List[Any]:
    if root is None:
        return []
    out: List[Any] = [root.val, None]
    q = deque([root])
    seen = {id(root)}
    while q:
        node = q.popleft()
        for c in getattr(node, "children", None) or []:
            if c is None or id(c) in seen:
                continue
            if len(seen) >= MAX_NODES:
                raise ValueError("Tree result exceeds node limit")
            seen.add(id(c))
            out.append(c.val)
            q.append(c)
        out.append(None)
    while out and out[-1] is None:
        out.pop()
    return out


def _build_graph(adj: Any, node_cls: type) -> Any:
    if not isinstance(adj, list) or not adj:
        return None
    nodes = [node_cls(i + 1, []) for i in range(len(adj))]
    for i, nbrs in enumerate(adj):
        nodes[i].neighbors = [nodes[j - 1] for j in (nbrs or []) if isinstance(j, int) and 1 <= j <= len(nodes)]
    return nodes[0]


def _encode_graph(start: Any) -> List[Any]:
    if start is None:
        return []
    by_val: Dict[Any, Any] = {}
    q = deque([start])
    seen = {id(start)}
    while q:
        node = q.popleft()
        by_val[node.val] = node
        for nb in getattr(node, "neighbors", None) or []:
            if nb is not None and id(nb) not in seen:
                if len(seen) >= MAX_NODES:
                    raise ValueError("Graph result exceeds node limit")
                seen.add(id(nb))
                q.append(nb)
    max_val = max(v for v in by_val if isinstance(v, int)) if by_val else 0
    out = []
    if max_val > MAX_NODES:
        raise ValueError("Graph result exceeds node limit")
    for v in range(1, max_val + 1):
        node = by_val.get(v)
        out.append([nb.val for nb in (getattr(node, "neighbors", None) or []) if nb is not None] if node else [])
    return out


class PlanRuntime:
    """Codecs bound to the ListNode/TreeNode/Node classes the user code sees."""

    def __init__(self, ns: Dict[str, Any], node_shape: Optional[str]):
        self.list_cls = ns.get("ListNode")
        self.tree_cls = ns.get("TreeNode")
        self.node_shape = node_shape
        self.node_cls = ns.get("Node") if node_shape else None

    def encode_any(self, v: Any, depth: int = 0) -> Any:
        if v is None or isinstance(v, (bool, int, float, str)):
            return v
        if self.tree_cls is not None and isinstance(v, self.tree_cls):
            return _encode_tree(v)
        if self.list_cls is not None and isinstance(v, self.list_cls):
            return _encode_list(v)
        if depth < 64 and isinstance(v, (list, tuple)):
            return [self.encode_any(x, depth + 1) for x in v]
        if depth < 64 and isinstance(v, dict):
            return {str(k): self.encode_any(x, depth + 1) for k, x in v.items()}
        r = repr(v)
        return r[:160] + "..." if len(r) > 160 else r

    def decode(self, t: Optional[Dict[str, Any]], v: Any) -> Any:
        if not t or v is None:
            return v
        kind = t.get("kind")
        if kind == "array":
            return [self.decode(t.get("of"), x) for x in v] if isinstance(v, list) else v
        if kind == "ListNode":
            return _build_list(v, self.list_cls)
        if kind == "TreeNode":
            return _build_tree(v, self.tree_cls)
        if kind == "node":
            shape = t.get("shape")
            if shape == "nary":
                return _build_nary(v, self.node_cls)
            if shape == "graph":
                return _build_graph(v, self.node_cls)
            if shape == "random_list":
                return _build_random_list(v, self.node_cls)
            if shape == "tree_next":
                return _build_tree(v, self.node_cls)
            raise ValueError(f"Unknown Node shape: {shape}")
        if kind == "scalar" and t.get("name") == "double" and isinstance(v, int) and not isinstance(v, bool):
            return float(v)
        return v

    def encode(self, t: Optional[Dict[str, Any]], v: Any) -> Any:
        if not t:
            return self.encode_any(v)
        kind = t.get("kind")
        if kind == "void":
            return None
        if kind == "array":
            if isinstance(v, (list, tuple)):
                return [self.encode(t.get("of"), x) for x in v]
            return self.encode_any(v)
        if kind == "ListNode":
            return _encode_list(v)
        if kind == "TreeNode":
            return _encode_tree(v)
        if kind == "node":
            shape = t.get("shape")
            if shape == "nary":
                return _encode_nary(v)
            if shape == "graph":
                return _encode_graph(v)
            if shape == "random_list":
                return _encode_random_list(v)
            if shape == "tree_next":
                return _encode_tree_next(v)
            raise ValueError(f"Unknown Node shape: {shape}")
        return self.encode_any(v)


def _exact_values(plan: Dict[str, Any]) -> List[Dict[str, Any]]:
    """plan.calls with argument values re-parsed from plan.inputLines.

    The planner parses JSON in JavaScript, which rounds integers beyond 2**53;
    the raw lines keep them exact. Falls back to the plan values on mismatch.
    """
    calls = plan.get("calls") or []
    lines = plan.get("inputLines")
    if not isinstance(lines, list):
        return calls
    try:
        if plan.get("kind") == "design":
            arg_lists = json.loads(lines[1])
            per_call = [a if isinstance(a, list) else [] for a in arg_lists]
        else:
            per_call = [[json.loads(ln) for ln in lines]]
        if len(per_call) != len(calls):
            return calls
        out = []
        for call, values in zip(calls, per_call):
            args = call.get("args") or []
            if len(values) < len(args):
                return calls
            out.append({**call, "args": [{**a, "value": values[k]} for k, a in enumerate(args)]})
        return out
    except (ValueError, IndexError, TypeError):
        return calls


def run_plan(
    plan: Dict[str, Any],
    ns: Dict[str, Any],
    invoke: Callable[[Callable[..., Any], List[Any]], Any],
) -> Any:
    """Execute a call plan against user code already exec'd into `ns`.

    `invoke(fn, args)` performs the actual (traced) user call, so the debugger
    only traces user code, never decoding/encoding.
    """
    rt = PlanRuntime(ns, plan.get("nodeShape"))
    calls = _exact_values(plan)

    if plan.get("kind") == "design":
        class_name = plan.get("className")
        cls = ns.get(class_name)
        if not isinstance(cls, type):
            raise NameError(f"Class '{class_name}' not found in code.")
        results: List[Any] = []
        instance = None
        for call in calls:
            args = [rt.decode(a.get("type"), a.get("value")) for a in call.get("args") or []]
            if call.get("ctor"):
                instance = invoke(cls, args)
                results.append(None)
            else:
                name = call.get("method")
                fn = getattr(instance, name, None)
                if not callable(fn):
                    raise AttributeError(f"Method '{name}' not found on {class_name}.")
                results.append(rt.encode(call.get("returns"), invoke(fn, args)))
        return results

    call = calls[0]
    args = [rt.decode(a.get("type"), a.get("value")) for a in call.get("args") or []]
    sol_cls = ns.get("Solution")
    if not isinstance(sol_cls, type):
        raise NameError("class Solution not found in code.")
    sol = sol_cls()
    entry = plan.get("entry")
    if not entry:
        # No metaData name: use the only public Solution method.
        public = [k for k, v in vars(sol_cls).items() if callable(v) and not k.startswith("_")]
        entry = public[0] if len(public) == 1 else None
    fn = getattr(sol, entry, None) if entry else None
    if not callable(fn):
        raise AttributeError(f"Solution has no method '{entry}'.")
    result = invoke(fn, args)
    output = plan.get("output")
    if output:
        idx = output["paramIndex"]
        return rt.encode(call["args"][idx].get("type"), args[idx])
    return rt.encode(call.get("returns"), result)
