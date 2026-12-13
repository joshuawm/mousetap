// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
// Automated verification & latency benchmark for the Go WASM LeetCode debugger.

import assert from "node:assert/strict";
import { BrowserGoAdapter } from "./go_adapter.mjs";

const TWO_SUM_META = {
  name: "twoSum",
  params: [
    { name: "nums", type: "integer[]" },
    { name: "target", type: "integer" },
  ],
  return: { type: "integer[]" },
};

const TWO_SUM_CODE = `func twoSum(nums []int, target int) []int {
    seen := make(map[int]int)
    for i, num := range nums {
        need := target - num
        fmt.Printf("i=%d num=%d need=%d\\n", i, num, need)
        if j, ok := seen[need]; ok {
            return []int{j, i}
        }
        seen[num] = i
    }
    return nil
}`;
// Line numbers (1-based):
// 1: func twoSum(nums []int, target int) []int {
// 2:     seen := make(map[int]int)
// 3:     for i, num := range nums {
// 4:         need := target - num
// 5:         fmt.Printf("i=%d num=%d need=%d\n", i, num, need)
// 6:         if j, ok := seen[need]; ok {
// 7:             return []int{j, i}
// 8:         }
// 9:         seen[num] = i
// 10:    }
// 11:    return nil
// 12: }

const INVERT_TREE_META = {
  name: "invertTree",
  params: [{ name: "root", type: "TreeNode" }],
  return: { type: "TreeNode" },
};

const INVERT_TREE_CODE = `/**
 * Definition for a binary tree node.
 * type TreeNode struct {
 *     Val int
 *     Left *TreeNode
 *     Right *TreeNode
 * }
 */
func invertTree(root *TreeNode) *TreeNode {
    if root == nil {
        return nil
    }
    left := invertTree(root.Left)
    right := invertTree(root.Right)
    root.Left = right
    root.Right = left
    return root
}`;
// Line numbers (1-based):
// 9:  func invertTree(root *TreeNode) *TreeNode {
// 10:     if root == nil {
// 11:         return nil
// 12:     }
// 13:     left := invertTree(root.Left)
// 14:     right := invertTree(root.Right)
// 15:     root.Left = right
// 16:     root.Right = left
// 17:     return root
// 18: }

const REVERSE_LIST_META = {
  name: "reverseList",
  params: [{ name: "head", type: "ListNode" }],
  return: { type: "ListNode" },
};

const REVERSE_LIST_CODE = `func reverseList(head *ListNode) *ListNode {
    var prev *ListNode
    cur := head
    for cur != nil {
        nxt := cur.Next
        cur.Next = prev
        prev = cur
        cur = nxt
    }
    return prev
}`;

function createEventQueue() {
  const queue = [];
  const waiters = [];
  return {
    push(ev) {
      if (waiters.length > 0) {
        waiters.shift()(ev);
      } else {
        queue.push(ev);
      }
    },
    next(timeoutMs = 5000) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for event`));
        }, timeoutMs);
        waiters.push((ev) => {
          clearTimeout(timer);
          resolve(ev);
        });
      });
    },
  };
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const mean = sum / sorted.length;
  const median = sorted[Math.floor(sorted.length / 2)];
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return { min: sorted[0], median, p95, mean };
}

async function main() {
  const eq = createEventQueue();
  const tInit0 = performance.now();
  const adapter = new BrowserGoAdapter((ev) => eq.push(ev));
  await adapter.init();
  const coldInitMs = performance.now() - tInit0;

  const readyEv = await eq.next();
  assert.equal(readyEv.event, "ready");
  console.log(`[PASS] init -> ready in ${coldInitMs.toFixed(1)} ms`);

  // --------------------------------------------------------------------------
  // Test 1: twoSum — breakpoint, stepOver, eval, stdout, live BP removal
  // --------------------------------------------------------------------------
  await adapter.send({
    cmd: "start",
    metaData: TWO_SUM_META,
    code: TWO_SUM_CODE,
    testCase: "[2,7,11,15]\n9",
    breakpoints: [4],
  });

  // Stop 1: line 4, i=0, num=2
  let ev = await eq.next();
  assert.equal(ev.event, "stopped");
  assert.equal(ev.line, 4);
  assert.equal(ev.function, "twoSum");
  assert.equal(ev.locals.i, 0);
  assert.equal(ev.locals.num, 2);
  assert.equal(ev.locals.target, 9);
  assert.deepEqual(ev.locals.nums, [2, 7, 11, 15]);

  // Eval while paused at line 4
  await adapter.send({ cmd: "eval", expr: "target - num" });
  ev = await eq.next();
  assert.equal(ev.event, "evalResult");
  assert.equal(ev.result, 7);

  await adapter.send({ cmd: "eval", expr: "nums[i] + len(nums)" });
  ev = await eq.next();
  assert.equal(ev.event, "evalResult");
  assert.equal(ev.result, 6);

  // stepOver -> line 5 (need is now in locals!)
  await adapter.send({ cmd: "stepOver" });
  ev = await eq.next();
  assert.equal(ev.event, "stopped");
  assert.equal(ev.line, 5);
  assert.equal(ev.locals.need, 7);

  // stepOver -> line 6 (fmt.Printf just ran, stdout should contain i=0 num=2 need=7!)
  await adapter.send({ cmd: "stepOver" });
  ev = await eq.next();
  assert.equal(ev.event, "stopped");
  assert.equal(ev.line, 6);
  assert.match(ev.stdout, /i=0 num=2 need=7/);

  // Live mid-pause breakpoint removal: remove line 4, then continue -> must exit without stopping!
  await adapter.send({ cmd: "setBreakpoints", breakpoints: [] });
  await adapter.send({ cmd: "continue" });
  ev = await eq.next();
  assert.equal(ev.event, "exited");
  assert.equal(ev.error, null);
  assert.deepEqual(ev.returnValue, [0, 1]);
  assert.match(ev.stdout, /i=1 num=7 need=2/);
  console.log("[PASS] twoSum: BP, stepOver, eval, stdout, live BP removal, returnValue=[0,1]");

  // --------------------------------------------------------------------------
  // Test 2: invertTree (*TreeNode) — TreeNode summary, stepInto, eval, stepOut
  // --------------------------------------------------------------------------
  await adapter.send({
    cmd: "start",
    metaData: INVERT_TREE_META,
    code: INVERT_TREE_CODE,
    testCase: "[4,2,7,1,3,6,9]",
    breakpoints: [13],
  });

  // Stop at line 13 in root=4
  ev = await eq.next();
  assert.equal(ev.event, "stopped");
  assert.equal(ev.line, 13);
  assert.equal(ev.function, "invertTree");
  assert.equal(ev.locals.root.$type, "TreeNode");
  assert.equal(ev.locals.root.val, 4);
  assert.deepEqual(ev.locals.root.tree, [4, 2, 7, 1, 3, 6, 9]);

  // Eval on *TreeNode fields
  await adapter.send({ cmd: "eval", expr: "root.Left.Val" });
  ev = await eq.next();
  assert.equal(ev.event, "evalResult");
  assert.equal(ev.result, 2);

  // Clear breakpoints so stepInto/stepOut are tested cleanly without BP interference
  await adapter.send({ cmd: "setBreakpoints", breakpoints: [] });

  // stepInto -> enters invertTree(root.Left) with root.Val == 2 at line 10
  await adapter.send({ cmd: "stepInto" });
  ev = await eq.next();
  assert.equal(ev.event, "stopped");
  assert.equal(ev.line, 10);
  assert.equal(ev.function, "invertTree");
  assert.equal(ev.locals.root.val, 2);
  assert.deepEqual(ev.locals.root.tree, [2, 1, 3]);

  // stepOut -> returns to caller frame (root.Val == 4) at line 14!
  await adapter.send({ cmd: "stepOut" });
  ev = await eq.next();
  assert.equal(ev.event, "stopped");
  assert.equal(ev.line, 14);
  assert.equal(ev.locals.root.val, 4);
  assert.equal(ev.locals.left.$type, "TreeNode");
  assert.deepEqual(ev.locals.left.tree, [2, 3, 1]);

  // continue -> exits with inverted tree [4,7,2,9,6,3,1]
  await adapter.send({ cmd: "continue" });
  ev = await eq.next();
  assert.equal(ev.event, "exited");
  assert.equal(ev.error, null);
  assert.deepEqual(ev.returnValue, [4, 7, 2, 9, 6, 3, 1]);
  console.log("[PASS] invertTree: *TreeNode summary, eval, stepInto, stepOut, returnValue=[4,7,2,9,6,3,1]");

  // --------------------------------------------------------------------------
  // Test 3: reverseList (*ListNode) — ListNode summary & serialization
  // --------------------------------------------------------------------------
  await adapter.send({
    cmd: "start",
    metaData: REVERSE_LIST_META,
    code: REVERSE_LIST_CODE,
    testCase: "[1,2,3,4,5]",
    breakpoints: [3],
  });

  ev = await eq.next();
  assert.equal(ev.event, "stopped");
  assert.equal(ev.line, 3);
  assert.equal(ev.locals.head.$type, "ListNode");
  assert.equal(ev.locals.head.val, 1);
  assert.deepEqual(ev.locals.head.list, [1, 2, 3, 4, 5]);

  await adapter.send({ cmd: "continue" });
  ev = await eq.next();
  assert.equal(ev.event, "exited");
  assert.equal(ev.error, null);
  assert.deepEqual(ev.returnValue, [5, 4, 3, 2, 1]);
  console.log("[PASS] reverseList: *ListNode summary & returnValue=[5,4,3,2,1]");

  // --------------------------------------------------------------------------
  // Warm Latency Benchmark (10 iterations each)
  // --------------------------------------------------------------------------
  const twoSumTimes = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    await adapter.send({
      cmd: "start",
      metaData: TWO_SUM_META,
      code: TWO_SUM_CODE,
      testCase: "[2,7,11,15]\n9",
      breakpoints: [4],
    });
    let e = await eq.next();
    assert.equal(e.event, "stopped");
    await adapter.send({ cmd: "eval", expr: "target - num" });
    e = await eq.next();
    assert.equal(e.event, "evalResult");
    await adapter.send({ cmd: "setBreakpoints", breakpoints: [] });
    await adapter.send({ cmd: "continue" });
    e = await eq.next();
    assert.equal(e.event, "exited");
    assert.deepEqual(e.returnValue, [0, 1]);
    twoSumTimes.push(performance.now() - t0);
  }

  const invertTimes = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    await adapter.send({
      cmd: "start",
      metaData: INVERT_TREE_META,
      code: INVERT_TREE_CODE,
      testCase: "[4,2,7,1,3,6,9]",
      breakpoints: [],
    });
    const e = await eq.next();
    assert.equal(e.event, "exited");
    assert.deepEqual(e.returnValue, [4, 7, 2, 9, 6, 3, 1]);
    invertTimes.push(performance.now() - t0);
  }

  const s1 = stats(twoSumTimes);
  const s2 = stats(invertTimes);
  console.log("\n=== Go WASM Debugger Benchmark ===");
  console.log(`Cold init (load + instantiate + ready): ${coldInitMs.toFixed(1)} ms`);
  console.log(
    `Warm twoSum (BP + eval + live BP clear + exit): min=${s1.min.toFixed(2)}ms median=${s1.median.toFixed(2)}ms p95=${s1.p95.toFixed(2)}ms mean=${s1.mean.toFixed(2)}ms`
  );
  console.log(
    `Warm invertTree (run to exit):                  min=${s2.min.toFixed(2)}ms median=${s2.median.toFixed(2)}ms p95=${s2.p95.toFixed(2)}ms mean=${s2.mean.toFixed(2)}ms`
  );

  await adapter.dispose();
}

main().catch((err) => {
  console.error("BENCH FAILED:", err);
  process.exit(1);
});
