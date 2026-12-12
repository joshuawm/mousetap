#!/usr/bin/env node
// Run a broad LeetCode compatibility sweep through the production CDP harness.

import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import { captureEpilogue, harnessSource, runnerSource } from "../src/adapters/cdp_adapter.js";
import { buildCallPlan } from "../src/protocol/problem_spec.js";
import { JsSteppingSession } from "../research/interpreter/js_stepper.js";

function meta(name, params, ret, extra = {}) {
  return {
    name,
    params: params.map(([paramName, type]) => ({ name: paramName, type })),
    return: { type: ret },
    ...extra,
  };
}

const cases = [
  {
    name: "two_sum",
    category: "array",
    meta: meta("twoSum", [["nums", "integer[]"], ["target", "integer"]], "integer[]"),
    code: `var twoSum = function(nums, target) {
  const seen = new Map();
  for (let i = 0; i < nums.length; i++) {
    if (seen.has(target - nums[i])) return [seen.get(target - nums[i]), i];
    seen.set(nums[i], i);
  }
  return [];
};`,
    testCase: "[2,7,11,15]\n9",
    expected: [0, 1],
  },
  {
    name: "valid_parentheses",
    category: "string/boolean",
    meta: meta("isValid", [["s", "string"]], "boolean"),
    code: `var isValid = function(s) {
  const pairs = {")": "(", "]": "[", "}": "{"};
  const stack = [];
  for (const ch of s) {
    if (pairs[ch]) {
      if (stack.pop() !== pairs[ch]) return false;
    } else stack.push(ch);
  }
  return stack.length === 0;
};`,
    testCase: '"({[]})"',
    expected: true,
  },
  {
    name: "longest_common_prefix",
    category: "string[]",
    meta: meta("longestCommonPrefix", [["strs", "string[]"]], "string"),
    code: `var longestCommonPrefix = function(strs) {
  let prefix = strs[0] || "";
  for (const word of strs.slice(1)) {
    while (!word.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  return prefix;
};`,
    testCase: '["flower","flow","flight"]',
    expected: "fl",
  },
  {
    name: "search_2d_matrix",
    category: "matrix",
    meta: meta("searchMatrix", [["matrix", "integer[][]"], ["target", "integer"]], "boolean"),
    code: `var searchMatrix = function(matrix, target) {
  return matrix.some((row) => row.includes(target));
};`,
    testCase: "[[1,3,5,7],[10,11,16,20],[23,30,34,60]]\n16",
    expected: true,
  },
  {
    name: "spiral_matrix",
    category: "matrix",
    meta: meta("spiralOrder", [["matrix", "integer[][]"]], "integer[]"),
    code: `var spiralOrder = function(matrix) {
  const out = [];
  while (matrix.length) {
    out.push(...matrix.shift());
    for (const row of matrix) if (row.length) out.push(row.pop());
    if (matrix.length) out.push(...matrix.pop().reverse());
    for (let i = matrix.length - 1; i >= 0; i--) if (matrix[i].length) out.push(matrix[i].shift());
  }
  return out;
};`,
    testCase: "[[1,2,3],[4,5,6],[7,8,9]]",
    expected: [1, 2, 3, 6, 9, 8, 7, 4, 5],
  },
  {
    name: "number_of_islands",
    category: "character[][]",
    meta: meta("numIslands", [["grid", "character[][]"]], "integer"),
    code: `var numIslands = function(grid) {
  let count = 0;
  const visit = (r, c) => {
    if (r < 0 || c < 0 || r >= grid.length || c >= grid[0].length || grid[r][c] !== "1") return;
    grid[r][c] = "0";
    visit(r - 1, c); visit(r + 1, c); visit(r, c - 1); visit(r, c + 1);
  };
  for (let r = 0; r < grid.length; r++) for (let c = 0; c < grid[0].length; c++) {
    if (grid[r][c] === "1") { count++; visit(r, c); }
  }
  return count;
};`,
    testCase: '[["1","1","0","0"],["1","0","0","1"],["0","0","1","1"]]',
    expected: 2,
  },
  {
    name: "merge_intervals",
    category: "nested array",
    meta: meta("merge", [["intervals", "integer[][]"]], "integer[][]"),
    code: `var merge = function(intervals) {
  intervals.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const interval of intervals) {
    if (out.length && interval[0] <= out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], interval[1]);
    else out.push(interval.slice());
  }
  return out;
};`,
    testCase: "[[1,3],[2,6],[8,10],[15,18]]",
    expected: [[1, 6], [8, 10], [15, 18]],
  },
  {
    name: "group_anagrams",
    category: "string[][]",
    meta: meta("groupAnagrams", [["strs", "string[]"]], "string[][]"),
    code: `var groupAnagrams = function(strs) {
  const groups = new Map();
  for (const word of strs) {
    const key = [...word].sort().join("");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(word);
  }
  return [...groups.values()].map((group) => group.sort()).sort((a, b) => a[0].localeCompare(b[0]));
};`,
    testCase: '["eat","tea","tan","ate","nat","bat"]',
    expected: [["ate", "eat", "tea"], ["bat"], ["nat", "tan"]],
  },
  {
    name: "reverse_linked_list",
    category: "ListNode",
    meta: meta("reverseList", [["head", "ListNode"]], "ListNode"),
    code: `var reverseList = function(head) {
  let prev = null;
  while (head) {
    const next = head.next;
    head.next = prev;
    prev = head;
    head = next;
  }
  return prev;
};`,
    testCase: "[1,2,3,4,5]",
    expected: [5, 4, 3, 2, 1],
  },
  {
    name: "empty_linked_list",
    category: "ListNode/null",
    meta: meta("reverseList", [["head", "ListNode"]], "ListNode"),
    code: "var reverseList = function(head) { return head; };",
    testCase: "[]",
    expected: [],
  },
  {
    name: "merge_two_sorted_lists",
    category: "two ListNode params",
    meta: meta("mergeTwoLists", [["list1", "ListNode"], ["list2", "ListNode"]], "ListNode"),
    code: `var mergeTwoLists = function(list1, list2) {
  const dummy = { val: 0, next: null };
  let cur = dummy;
  while (list1 && list2) {
    if (list1.val <= list2.val) { cur.next = list1; list1 = list1.next; }
    else { cur.next = list2; list2 = list2.next; }
    cur = cur.next;
  }
  cur.next = list1 || list2;
  return dummy.next;
};`,
    testCase: "[1,2,4]\n[1,3,4]",
    expected: [1, 1, 2, 3, 4, 4],
  },
  {
    name: "add_two_numbers",
    category: "ListNode arithmetic",
    meta: meta("addTwoNumbers", [["l1", "ListNode"], ["l2", "ListNode"]], "ListNode"),
    code: `var addTwoNumbers = function(l1, l2) {
  const dummy = new ListNode();
  let cur = dummy, carry = 0;
  while (l1 || l2 || carry) {
    const total = carry + (l1 ? l1.val : 0) + (l2 ? l2.val : 0);
    carry = Math.floor(total / 10);
    cur.next = new ListNode(total % 10);
    cur = cur.next;
    l1 = l1 && l1.next;
    l2 = l2 && l2.next;
  }
  return dummy.next;
};`,
    testCase: "[2,4,3]\n[5,6,4]",
    expected: [7, 0, 8],
  },
  {
    name: "merge_k_lists",
    category: "ListNode[]",
    meta: meta("mergeKLists", [["lists", "ListNode[]"]], "ListNode"),
    code: `var mergeKLists = function(lists) {
  const values = [];
  for (let head of lists) while (head) { values.push(head.val); head = head.next; }
  values.sort((a, b) => a - b);
  const dummy = new ListNode();
  let cur = dummy;
  for (const value of values) { cur.next = new ListNode(value); cur = cur.next; }
  return dummy.next;
};`,
    testCase: "[[1,4,5],[1,3,4],[2,6]]",
    expected: [1, 1, 2, 3, 4, 4, 5, 6],
  },
  {
    name: "invert_binary_tree",
    category: "TreeNode/null holes",
    meta: meta("invertTree", [["root", "TreeNode"]], "TreeNode"),
    code: `var invertTree = function(root) {
  if (!root) return root;
  const left = invertTree(root.left);
  root.left = invertTree(root.right);
  root.right = left;
  return root;
};`,
    testCase: "[4,2,7,1,3,6,9]",
    expected: [4, 7, 2, 9, 6, 3, 1],
  },
  {
    name: "sparse_binary_tree",
    category: "TreeNode/null holes",
    meta: meta("invertTree", [["root", "TreeNode"]], "TreeNode"),
    code: `var invertTree = function(root) {
  if (!root) return root;
  [root.left, root.right] = [invertTree(root.right), invertTree(root.left)];
  return root;
};`,
    testCase: "[1,2,3,null,4]",
    expected: [1, 3, 2, null, null, 4],
  },
  {
    name: "maximum_depth",
    category: "TreeNode scalar return",
    meta: meta("maxDepth", [["root", "TreeNode"]], "integer"),
    code: "var maxDepth = function(root) { return root ? 1 + Math.max(maxDepth(root.left), maxDepth(root.right)) : 0; };",
    testCase: "[3,9,20,null,null,15,7]",
    expected: 3,
  },
  {
    name: "empty_tree",
    category: "TreeNode/null",
    meta: meta("maxDepth", [["root", "TreeNode"]], "integer"),
    code: "var maxDepth = function(root) { return root ? 1 : 0; };",
    testCase: "[]",
    expected: 0,
  },
  {
    name: "same_tree",
    category: "two TreeNode params",
    meta: meta("isSameTree", [["p", "TreeNode"], ["q", "TreeNode"]], "boolean"),
    code: `var isSameTree = function(p, q) {
  if (!p || !q) return p === q;
  return p.val === q.val && isSameTree(p.left, q.left) && isSameTree(p.right, q.right);
};`,
    testCase: "[1,2,3]\n[1,2,3]",
    expected: true,
  },
  {
    name: "binary_tree_level_order",
    category: "TreeNode to integer[][]",
    meta: meta("levelOrder", [["root", "TreeNode"]], "integer[][]"),
    code: `var levelOrder = function(root) {
  if (!root) return [];
  const out = [], queue = [root];
  while (queue.length) {
    const level = [];
    for (let i = queue.length; i > 0; i--) {
      const node = queue.shift();
      level.push(node.val);
      if (node.left) queue.push(node.left);
      if (node.right) queue.push(node.right);
    }
    out.push(level);
  }
  return out;
};`,
    testCase: "[3,9,20,null,null,15,7]",
    expected: [[3], [9, 20], [15, 7]],
  },
  {
    name: "sorted_array_to_bst",
    category: "TreeNode return",
    meta: meta("sortedArrayToBST", [["nums", "integer[]"]], "TreeNode"),
    code: `var sortedArrayToBST = function(nums) {
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return new TreeNode(nums[mid], sortedArrayToBST(nums.slice(0, mid)), sortedArrayToBST(nums.slice(mid + 1)));
};`,
    testCase: "[-10,-3,0,5,9]",
    expected: [0, -3, 9, -10, null, 5],
  },
  {
    name: "treenode_array_roundtrip",
    category: "TreeNode[]",
    meta: meta("echo", [["trees", "TreeNode[]"]], "TreeNode[]"),
    code: "var echo = function(trees) { return trees; };",
    testCase: "[[1,null,2],[],[3,4]]",
    expected: [[1, null, 2], [], [3, 4]],
  },
  {
    name: "rotate_array_in_place",
    category: "void/output.paramindex",
    meta: meta("rotate", [["nums", "integer[]"], ["k", "integer"]], "void", { output: { paramindex: 0 } }),
    code: `var rotate = function(nums, k) {
  k %= nums.length;
  nums.unshift(...nums.splice(nums.length - k));
};`,
    testCase: "[1,2,3,4,5,6,7]\n3",
    expected: [5, 6, 7, 1, 2, 3, 4],
  },
  {
    name: "move_zeroes_in_place",
    category: "void/output.paramindex",
    meta: meta("moveZeroes", [["nums", "integer[]"]], "void", { output: { paramindex: 0 } }),
    code: `var moveZeroes = function(nums) {
  let write = 0;
  for (const value of nums) if (value !== 0) nums[write++] = value;
  while (write < nums.length) nums[write++] = 0;
};`,
    testCase: "[0,1,0,3,12]",
    expected: [1, 3, 12, 0, 0],
  },
  {
    name: "floating_point",
    category: "double",
    meta: meta("average", [["values", "double[]"]], "double"),
    code: "var average = function(values) { return values.reduce((a, b) => a + b, 0) / values.length; };",
    testCase: "[1.5,2.5,3.0]",
    expected: 7 / 3,
  },
  {
    name: "json_null_scalar",
    category: "null",
    meta: meta("isNull", [["value", "string"]], "boolean"),
    code: "var isNull = function(value) { return value === null; };",
    testCase: "null",
    expected: true,
  },
  {
    name: "async_solution",
    // The stepping interpreter rejects async/await by design; CDP only.
    skipInterpreter: true,
    category: "Promise",
    meta: meta("doubleAsync", [["value", "integer"]], "integer"),
    code: "var doubleAsync = async function(value) { await Promise.resolve(); return value * 2; };",
    testCase: "21",
    expected: 42,
  },
  {
    name: "min_stack_design",
    category: "system design",
    meta: {
      name: "",
      params: [],
      return: { type: "list<integer>" },
      systemdesign: true,
      classname: "MinStack",
      constructor: { params: [] },
      methods: [
        { name: "push", params: [{ name: "val", type: "integer" }], return: { type: "void" } },
        { name: "pop", params: [], return: { type: "void" } },
        { name: "top", params: [], return: { type: "integer" } },
        { name: "getMin", params: [], return: { type: "integer" } },
      ],
    },
    code: `class MinStack {
  constructor() { this.values = []; }
  push(value) { this.values.push(value); }
  pop() { this.values.pop(); }
  top() { return this.values.at(-1); }
  getMin() { return Math.min(...this.values); }
}`,
    testCase: '["MinStack","push","push","push","getMin","pop","top","getMin"]\n[[],[-2],[0],[-3],[],[],[],[]]',
    expected: [null, null, null, null, -3, null, 0, -2],
  },
  {
    name: "lru_cache_design",
    category: "system design",
    meta: {
      name: "",
      params: [],
      return: { type: "list<integer>" },
      systemdesign: true,
      classname: "LRUCache",
      constructor: { params: [{ name: "capacity", type: "integer" }] },
      methods: [
        { name: "get", params: [{ name: "key", type: "integer" }], return: { type: "integer" } },
        { name: "put", params: [{ name: "key", type: "integer" }, { name: "value", type: "integer" }], return: { type: "void" } },
      ],
    },
    code: `class LRUCache {
  constructor(capacity) { this.capacity = capacity; this.map = new Map(); }
  get(key) {
    if (!this.map.has(key)) return -1;
    const value = this.map.get(key);
    this.map.delete(key); this.map.set(key, value);
    return value;
  }
  put(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.capacity) this.map.delete(this.map.keys().next().value);
  }
}`,
    testCase: '["LRUCache","put","put","get","put","get","put","get","get","get"]\n[[2],[1,1],[2,2],[1],[3,3],[2],[4,4],[1],[3],[4]]',
    expected: [null, null, null, 1, null, -1, null, -1, 3, 4],
  },
];

// Shared cases (compat/plan_cases.json) with JavaScript code or expected rejection.
const shared = JSON.parse(fs.readFileSync(new URL("./plan_cases.json", import.meta.url), "utf8")).cases;
for (const c of shared) {
  if (!c.expect?.unsupported && !c.code?.javascript) continue;
  cases.push({
    name: c.name,
    category: c.category,
    meta: c.metaData,
    code: c.code?.javascript || "",
    testCase: c.testCase,
    expected: c.expect?.value ?? null,
    expectUnsupported: Boolean(c.expect?.unsupported),
  });
}

// Second backend: the in-browser stepping interpreter (BrowserJsAdapter).
function executeInterpreter(test, plan) {
  return new Promise((resolve, reject) => {
    const session = new JsSteppingSession({
      code: test.code,
      metaData: test.meta,
      testCase: test.testCase,
      plan,
      onEvent: (ev) => {
        if (ev.event !== "exited") return;
        if (ev.error) reject(new Error(ev.error));
        else resolve(ev.returnValue);
      },
    });
    session.run();
  });
}

async function executeCase(test, plan) {
  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    Promise,
  });
  context.globalThis = context;
  vm.runInContext(`${test.code}\n${captureEpilogue(test.code)}//# sourceURL=lc-solution.js`, context);
  vm.runInContext(harnessSource(JSON.stringify(plan), "null"), context);
  const raw = await vm.runInContext(runnerSource(), context);
  if (raw && raw.__lcError) throw new Error(raw.message);
  if (raw && raw.__isRaw) return JSON.parse(raw.__json);
  return JSON.parse(JSON.stringify(raw));
}

const started = performance.now();
const results = [];
for (const test of cases) {
  const caseStarted = performance.now();
  let actual = null;
  let error = null;
  let passed = false;
  let plan = null;
  try {
    plan = buildCallPlan(test.meta, test.testCase);
  } catch (err) {
    error = err.message;
    passed = Boolean(test.expectUnsupported && err.unsupported);
  }
  if (plan && test.expectUnsupported) {
    error = "planner accepted an unsupported problem";
  } else if (plan) {
    try {
      actual = await executeCase(test, plan);
      if (!test.skipInterpreter) {
        // Both JS backends consume the same plan and must agree.
        const interp = await executeInterpreter(test, plan);
        assert.deepStrictEqual(interp, actual, "interpreter and CDP harness disagree");
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (!error) {
      try {
        assert.deepStrictEqual(actual, test.expected);
        passed = true;
      } catch {}
    }
  }
  const status = passed ? "PASS" : test.knownGap ? "KNOWN_GAP" : "FAIL";
  const elapsedMs = performance.now() - caseStarted;
  results.push({
    name: test.name,
    category: test.category,
    status,
    elapsed_ms: Number(elapsedMs.toFixed(2)),
    expected: test.expected,
    actual,
    error,
    known_gap: test.knownGap || null,
  });
  const detail = passed ? "" : ` expected=${JSON.stringify(test.expected)} actual=${JSON.stringify(actual)} error=${JSON.stringify(error)}`;
  console.log(`[${status.padEnd(9)}] ${test.name.padEnd(30)} ${elapsedMs.toFixed(2).padStart(8)} ms${detail}`);
}

const passed = results.filter((result) => result.status === "PASS").length;
const knownGaps = results.filter((result) => result.status === "KNOWN_GAP").length;
const failed = results.filter((result) => result.status === "FAIL").length;
const summary = {
  runtime: "javascript-cdp-harness+interpreter",
  total: results.length,
  passed,
  known_gaps: knownGaps,
  failed,
  pass_rate: Number((passed / results.length).toFixed(4)),
  elapsed_ms: Number((performance.now() - started).toFixed(2)),
  results,
};
console.log(`SUMMARY_JSON=${JSON.stringify(summary)}`);
process.exitCode = failed ? 1 : 0;
