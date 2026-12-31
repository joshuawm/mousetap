// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
//
// JavaScript runtime for call plans (see problem_spec.js): value codecs for
// the plan's type tree plus the generic driver loop.
//
// createLcRuntime must stay self-contained (no references to module scope):
// the CDP backend injects `(${createLcRuntime})(...)` into the debuggee page,
// while the in-browser interpreter calls it directly.

/**
 * @param {object} env
 * @param {Function} env.TreeNode
 * @param {Function} env.ListNode
 * @param {(v: any) => any} [env.encodeAny] JSON-safe conversion for untyped values.
 */
export function createLcRuntime(env) {
  const TreeNode = env.TreeNode;
  const ListNode = env.ListNode;
  const MAX_NODES = 100000;
  const checkNodeLimit = (count) => {
    if (count >= MAX_NODES) throw new RangeError("Result exceeds " + MAX_NODES + " nodes");
  };

  const NODE_CLASSES = {
    nary: class _Node {
      constructor(val, children) {
        this.val = val === undefined ? 0 : val;
        this.children = children === undefined || children === null ? [] : children;
      }
    },
    graph: class _Node {
      constructor(val, neighbors) {
        this.val = val === undefined ? 0 : val;
        this.neighbors = neighbors === undefined || neighbors === null ? [] : neighbors;
      }
    },
    random_list: class _Node {
      constructor(val, next, random) {
        this.val = val === undefined ? 0 : val;
        this.next = next === undefined ? null : next;
        this.random = random === undefined ? null : random;
      }
    },
    tree_next: class _Node {
      constructor(val, left, right, next) {
        this.val = val === undefined ? 0 : val;
        this.left = left === undefined ? null : left;
        this.right = right === undefined ? null : right;
        this.next = next === undefined ? null : next;
      }
    },
  };

  const nodeClass = (shape) => NODE_CLASSES[shape] || null;

  // ---- level-order binary trees (TreeNode, tree_next) ----------------------
  const buildTree = (arr, make) => {
    if (!Array.isArray(arr) || arr.length === 0 || arr[0] == null) return null;
    const root = make(arr[0]);
    const queue = [root];
    let head = 0;
    let i = 1;
    while (head < queue.length && i < arr.length) {
      const node = queue[head++];
      if (i < arr.length) {
        const v = arr[i++];
        if (v != null) { node.left = make(v); queue.push(node.left); }
      }
      if (i < arr.length) {
        const v = arr[i++];
        if (v != null) { node.right = make(v); queue.push(node.right); }
      }
    }
    return root;
  };

  const encodeTree = (root) => {
    if (root == null) return [];
    const out = [];
    const queue = [root];
    const seen = new Set();
    let head = 0;
    while (head < queue.length) {
      const node = queue[head++];
      if (node == null) { out.push(null); continue; }
      if (seen.has(node)) { out.push("<cycle>"); continue; }
      checkNodeLimit(seen.size);
      seen.add(node);
      out.push(node.val);
      queue.push(node.left ?? null, node.right ?? null);
    }
    while (out.length > 0 && out[out.length - 1] === null) out.pop();
    return out;
  };

  // LeetCode prints next-pointer trees level by level: [1,#,2,3,#,...].
  // Levels come from the left/right structure; values follow user `next` links.
  const encodeTreeNext = (root) => {
    if (root == null) return [];
    const out = [];
    let level = [root];
    const seen = new Set();
    let emitted = 0;
    while (level.length > 0) {
      let cur = level[0];
      const visited = new Set();
      while (cur != null && !visited.has(cur)) {
        checkNodeLimit(emitted++);
        visited.add(cur);
        out.push(cur.val);
        cur = cur.next ?? null;
      }
      out.push("#");
      const next = [];
      for (const n of level) {
        if (seen.has(n)) continue;
        checkNodeLimit(seen.size);
        seen.add(n);
        if (n.left != null) next.push(n.left);
        if (n.right != null) next.push(n.right);
      }
      level = next;
    }
    return out;
  };

  // ---- linked lists --------------------------------------------------------
  const buildList = (arr) => {
    if (!Array.isArray(arr) || arr.length === 0) return null;
    const dummy = new ListNode(0);
    let cur = dummy;
    for (const v of arr) { cur.next = new ListNode(v); cur = cur.next; }
    return dummy.next;
  };

  const encodeList = (head) => {
    const out = [];
    const seen = new Set();
    let node = head;
    while (node != null) {
      if (seen.has(node)) { out.push("<cycle>"); break; }
      checkNodeLimit(seen.size);
      seen.add(node);
      out.push(node.val);
      node = node.next ?? null;
    }
    return out;
  };

  // [[val, randomIndex|null], ...]
  const buildRandomList = (arr) => {
    if (!Array.isArray(arr) || arr.length === 0) return null;
    const N = NODE_CLASSES.random_list;
    const nodes = arr.map((pair) => new N(Array.isArray(pair) ? pair[0] : pair));
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].next = nodes[i + 1] || null;
      const r = Array.isArray(arr[i]) ? arr[i][1] : null;
      nodes[i].random = r == null ? null : nodes[r] || null;
    }
    return nodes[0];
  };

  const encodeRandomList = (head) => {
    const nodes = [];
    const index = new Map();
    let node = head;
    while (node != null && !index.has(node)) {
      checkNodeLimit(nodes.length);
      index.set(node, nodes.length);
      nodes.push(node);
      node = node.next ?? null;
    }
    return nodes.map((n) => [n.val, n.random == null ? null : (index.has(n.random) ? index.get(n.random) : null)]);
  };

  // ---- N-ary trees: [1,null,3,2,4,null,5,6] ---------------------------------
  const buildNary = (arr) => {
    if (!Array.isArray(arr) || arr.length === 0 || arr[0] == null) return null;
    const N = NODE_CLASSES.nary;
    const root = new N(arr[0], []);
    const queue = [root];
    let head = 0;
    let i = 2; // arr[1] is the null that closes the root "level"
    while (head < queue.length && i < arr.length) {
      const parent = queue[head++];
      while (i < arr.length && arr[i] !== null) {
        const child = new N(arr[i++], []);
        parent.children.push(child);
        queue.push(child);
      }
      i++; // skip separator
    }
    return root;
  };

  const encodeNary = (root) => {
    if (root == null) return [];
    const out = [root.val, null];
    const queue = [root];
    const seen = new Set([root]);
    let head = 0;
    while (head < queue.length) {
      const node = queue[head++];
      for (const c of node.children || []) {
        if (c == null || seen.has(c)) continue;
        checkNodeLimit(seen.size);
        seen.add(c);
        out.push(c.val);
        queue.push(c);
      }
      out.push(null);
    }
    while (out.length > 0 && out[out.length - 1] === null) out.pop();
    return out;
  };

  // ---- undirected graphs: 1-indexed adjacency list --------------------------
  const buildGraph = (adj) => {
    if (!Array.isArray(adj) || adj.length === 0) return null;
    const N = NODE_CLASSES.graph;
    const nodes = adj.map((_, i) => new N(i + 1, []));
    adj.forEach((nbrs, i) => {
      nodes[i].neighbors = (Array.isArray(nbrs) ? nbrs : []).map((j) => nodes[j - 1]).filter(Boolean);
    });
    return nodes[0];
  };

  const encodeGraph = (start) => {
    if (start == null) return [];
    const byVal = new Map();
    const queue = [start];
    const seen = new Set([start]);
    let head = 0;
    let maxVal = 0;
    while (head < queue.length) {
      const node = queue[head++];
      maxVal = Math.max(maxVal, node.val);
      byVal.set(node.val, node);
      for (const n of node.neighbors || []) {
        if (n == null || seen.has(n)) continue;
        checkNodeLimit(seen.size);
        seen.add(n);
        queue.push(n);
      }
    }
    checkNodeLimit(maxVal - 1);
    const out = [];
    for (let v = 1; v <= maxVal; v++) {
      const node = byVal.get(v);
      out.push(node ? (node.neighbors || []).filter((n) => n != null).map((n) => n.val) : []);
    }
    return out;
  };

  const NODE_CODECS = {
    nary: [buildNary, encodeNary],
    graph: [buildGraph, encodeGraph],
    random_list: [buildRandomList, encodeRandomList],
    tree_next: [(arr) => buildTree(arr, (v) => new NODE_CLASSES.tree_next(v)), encodeTreeNext],
  };

  const encodeAny = (v) => {
    if (v === undefined) return null;
    if (typeof TreeNode === "function" && v instanceof TreeNode) return encodeTree(v);
    if (typeof ListNode === "function" && v instanceof ListNode) return encodeList(v);
    return env.encodeAny ? env.encodeAny(v) : v;
  };

  const decode = (type, value) => {
    if (!type || value === null || value === undefined) return value ?? null;
    switch (type.kind) {
      case "array":
        return Array.isArray(value) ? value.map((x) => decode(type.of, x)) : value;
      case "ListNode":
        return buildList(value);
      case "TreeNode":
        return buildTree(value, (v) => new TreeNode(v));
      case "node": {
        const codec = NODE_CODECS[type.shape];
        if (!codec) throw new Error("Unknown Node shape: " + type.shape);
        return codec[0](value);
      }
      default:
        return value;
    }
  };

  const encode = (type, value) => {
    if (!type) return encodeAny(value);
    switch (type.kind) {
      case "void":
        return null;
      case "array":
        if (Array.isArray(value)) return value.map((x) => encode(type.of, x));
        return value == null ? null : encodeAny(value);
      case "ListNode":
        return encodeList(value);
      case "TreeNode":
        return encodeTree(value);
      case "node": {
        const codec = NODE_CODECS[type.shape];
        if (!codec) throw new Error("Unknown Node shape: " + type.shape);
        return codec[1](value);
      }
      case "scalar":
        return value === undefined ? null : (typeof value === "object" && value !== null ? encodeAny(value) : value);
      default:
        return encodeAny(value);
    }
  };

  /**
   * Execute a plan. hooks:
   *   callEntry(name, args)        -> result      (function problems)
   *   construct(className, args)   -> instance    (design problems)
   *   callMethod(inst, name, args) -> result
   * Hooks may be async. Returns the JSON-safe result.
   */
  const runPlan = async (plan, hooks) => {
    if (!plan || !Array.isArray(plan.calls)) throw new Error("Invalid call plan.");
    if (plan.kind === "design") {
      const results = [];
      let instance = null;
      for (const call of plan.calls) {
        const args = call.args.map((a) => decode(a.type, a.value));
        if (call.ctor) {
          instance = await hooks.construct(plan.className, args);
          results.push(null);
        } else {
          const r = await hooks.callMethod(instance, call.method, args);
          results.push(encode(call.returns, r));
        }
      }
      return results;
    }
    const call = plan.calls[0];
    const args = call.args.map((a) => decode(a.type, a.value));
    const result = await hooks.callEntry(plan.entry, args);
    if (plan.output) {
      const idx = plan.output.paramIndex;
      return encode(call.args[idx].type, args[idx]);
    }
    return encode(call.returns, result);
  };

  return { decode, encode, encodeAny, nodeClass, runPlan, buildTree, buildList, encodeTree, encodeList };
}
