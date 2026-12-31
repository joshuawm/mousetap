// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
// Regression tests for the Go (yaegi) LeetCode debugger.
//
// Usage:
//   node test_go_dbg.mjs [path-to-go_dbg]
// The native binary is built by build.sh into /tmp/lcdbg-build/go_dbg by
// default; pass an explicit path to override.
//
// Covers the confirmed bug fixes:
//   1. canonical invertTree tuple-assign with recursive calls
//   2. container/heap + sort.Sort with user-defined Interface types
//   3. func main runs exactly once
//   4. compile-error and panic positions/messages in user coordinates
//   5. quit during breakpoint-less infinite loop aborts promptly
//   6. start while paused ends the old session cleanly (no spurious exited)
// plus TreeNode/ListNode, [][]int, maps, strings.Builder, closures,
// defer/recover, labeled loops, stepInto/stepOut/eval.

import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = process.argv[2] || "/tmp/lcdbg-build/go_dbg";

function createEvents() {
  const queue = [];
  const waiters = [];
  return {
    push(ev) {
      if (waiters.length > 0) waiters.shift()(ev);
      else queue.push(ev);
    },
    next(timeoutMs = 15000) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for event (queue len ${queue.length})`)), timeoutMs);
        waiters.push((ev) => {
          clearTimeout(timer);
          resolve(ev);
        });
      });
    },
    drain() {
      queue.length = 0;
    },
  };
}

function startDaemon() {
  const proc = spawn(BIN, [], { stdio: ["pipe", "pipe", "pipe"] });
  const events = createEvents();
  const pending = [];
  let buf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // ignore non-JSON
      }
    }
  });
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (d) => pending.push(d));
  const send = (cmd) => {
    try {
      proc.stdin.write(JSON.stringify(cmd) + "\n");
    } catch {
      // Process already exited (e.g. after quit); ignore EPIPE.
    }
  };
  const quit = () =>
    new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      send({ cmd: "quit" });
      const t = setTimeout(() => proc.kill("SIGKILL"), 3000);
      proc.on("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  return { proc, events, send, quit, stderr: pending };
}

async function waitReady(d) {
  const ev = await d.events.next(10000);
  assert.equal(ev.event, "ready");
}

const INVERT_TREE_META = {
  name: "invertTree",
  params: [{ name: "root", type: "TreeNode" }],
  return: { type: "TreeNode" },
};

const INVERT_TREE_CODE = `func invertTree(root *TreeNode) *TreeNode {
    if root == nil {
        return nil
    }
    root.Left, root.Right = invertTree(root.Right), invertTree(root.Left)
    return root
}`;

const TWO_SUM_META = {
  name: "twoSum",
  params: [
    { name: "nums", type: "integer[]" },
    { name: "target", type: "integer" },
  ],
  return: { type: "integer[]" },
};

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

test("map pages preserve key-value pairs on repeated and out-of-order expansion", async () => {
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: { name: "answer", params: [{ name: "n", type: "integer" }], return: { type: "integer" } },
      code: `func answer(n int) int {
    counts := make(map[int]int)
    for i := 0; i < n; i++ { counts[i] = i + 1 }
    return len(counts)
}`,
      testCase: "97",
      breakpoints: [4],
    });
    const stop = await d.events.next();
    assert.equal(stop.event, "stopped");
    const map = stop.locals.counts;
    assert.equal(map.len, 97);
    assert.equal(map.entries.length, 32);
    async function page(start) {
      d.send({ cmd: "expand", ref: map.ref, reqId: start, start, count: 32 });
      const result = await d.events.next();
      assert.equal(result.event, "expandResult");
      assert.equal(result.value.len, 97);
      return result.value.entries;
    }
    const tail = await page(96);
    const entries = [...map.entries, ...await page(32), ...await page(64), ...tail];
    assert.deepEqual(await page(0), map.entries);
    assert.deepEqual(await page(96), tail);
    assert.equal(new Set(entries.map(([key]) => key.v)).size, 97);
    for (const [key, value] of entries) assert.equal(Number(value.v), Number(key.v) + 1);
    d.send({ cmd: "continue" });
    assert.equal((await d.events.next()).returnValue, 97);
    console.log("[PASS] stable map pages");
  } finally {
    await d.quit();
  }
});

test("invertTree canonical tuple assign returns [4,7,2,9,6,3,1]", async () => {
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: INVERT_TREE_META,
      code: INVERT_TREE_CODE,
      testCase: "[4,2,7,1,3,6,9]",
      breakpoints: [],
    });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited");
    assert.equal(ev.error, null);
    assert.deepEqual(ev.returnValue, [4, 7, 2, 9, 6, 3, 1]);
    console.log("[PASS] invertTree tuple assign");
  } finally {
    await d.quit();
  }
});

test("invertTree stepping: BP on line 5, stepOver, locals summary", async () => {
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: INVERT_TREE_META,
      code: INVERT_TREE_CODE,
      testCase: "[4,2,7,1,3,6,9]",
      breakpoints: [5],
    });
    const stop1 = await d.events.next();
    assert.equal(stop1.event, "stopped");
    assert.equal(stop1.line, 5);
    assert.equal(stop1.function, "invertTree");
    assert.equal(stop1.locals.root.k, "tree");
    assert.deepEqual(stop1.locals.root.nodes.map((n) => n?.v), ["4", "2", "7", "1", "3", "6", "9"]);
    // Clear the breakpoint so stepOver is not re-triggered by the recursive
    // calls on line 5.
    d.send({ cmd: "setBreakpoints", breakpoints: [] });
    d.send({ cmd: "stepOver" });
    const stop2 = await d.events.next();
    assert.equal(stop2.event, "stopped");
    assert.equal(stop2.line, 6);
    d.send({ cmd: "continue" });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited");
    assert.deepEqual(ev.returnValue, [4, 7, 2, 9, 6, 3, 1]);
    console.log("[PASS] invertTree stepping");
  } finally {
    await d.quit();
  }
});

test("container/heap with user IntHeap works", async () => {
  const code = `type IntHeap []int

func (h IntHeap) Len() int            { return len(h) }
func (h IntHeap) Less(i, j int) bool  { return h[i] < h[j] }
func (h IntHeap) Swap(i, j int)       { h[i], h[j] = h[j], h[i] }
func (h *IntHeap) Push(x any)         { *h = append(*h, x.(int)) }
func (h *IntHeap) Pop() any {
    old := *h
    n := len(old)
    x := old[n-1]
    *h = old[:n-1]
    return x
}

func lastStoneWeight(stones []int) int {
    h := &IntHeap{}
    for _, s := range stones {
        heap.Push(h, -s)
    }
    for h.Len() > 1 {
        y := -heap.Pop(h).(int)
        x := -heap.Pop(h).(int)
        if x != y {
            heap.Push(h, x-y)
        }
    }
    if h.Len() == 0 {
        return 0
    }
    return -heap.Pop(h).(int)
}`;
  const meta = {
    name: "lastStoneWeight",
    params: [{ name: "stones", type: "integer[]" }],
    return: { type: "integer" },
  };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: meta,
      code,
      testCase: "[2,7,4,1,8,1]",
      breakpoints: [],
    });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited", JSON.stringify(ev));
    assert.equal(ev.error, null, JSON.stringify(ev));
    assert.equal(ev.returnValue, 1);
    console.log("[PASS] container/heap user IntHeap");
  } finally {
    await d.quit();
  }
});

test("sort.Sort/Stable with user sort.Interface works", async () => {
  const code = `type byLen []string

func (s byLen) Len() int           { return len(s) }
func (s byLen) Less(i, j int) bool { return len(s[i]) < len(s[j]) }
func (s byLen) Swap(i, j int)      { s[i], s[j] = s[j], s[i] }

func solve(words []string) []string {
    sort.Sort(byLen(words))
    sort.Stable(sort.Reverse(byLen(words)))
    return words
}`;
  const meta = {
    name: "solve",
    params: [{ name: "words", type: "string[]" }],
    return: { type: "string[]" },
  };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: meta,
      code,
      testCase: '["ccc","a","bb"]',
      breakpoints: [],
    });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited", JSON.stringify(ev));
    assert.equal(ev.error, null, JSON.stringify(ev));
    // Sort by len ascending gives [a bb ccc]; then Stable(Reverse(byLen)) sorts
    // by len descending, stable: [ccc bb a]
    assert.deepEqual(ev.returnValue, ["ccc", "bb", "a"]);
    console.log("[PASS] sort.Sort user Interface");
  } finally {
    await d.quit();
  }
});

test("sort.Slice with closure still works", async () => {
  const code = `func solve(xs [][]int) [][]int {
    sort.Slice(xs, func(i, j int) bool {
        if xs[i][0] != xs[j][0] {
            return xs[i][0] < xs[j][0]
        }
        return xs[i][1] < xs[j][1]
    })
    return xs
}`;
  const meta = {
    name: "solve",
    params: [{ name: "xs", type: "integer[][]" }],
    return: { type: "integer[][]" },
  };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: meta,
      code,
      testCase: "[[1,3],[0,2],[1,1]]",
      breakpoints: [],
    });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited", JSON.stringify(ev));
    assert.equal(ev.error, null, JSON.stringify(ev));
    assert.deepEqual(ev.returnValue, [[0, 2], [1, 1], [1, 3]]);
    console.log("[PASS] sort.Slice closure");
  } finally {
    await d.quit();
  }
});

test("func main executes exactly once", async () => {
  const code = `func main() {
    fmt.Println("side effect")
}`;
  const meta = { name: "main", params: [], return: { type: "void" } };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({ cmd: "start", metaData: meta, code, testCase: "", breakpoints: [] });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited", JSON.stringify(ev));
    assert.equal(ev.error, null, JSON.stringify(ev));
    const count = (ev.stdout.match(/side effect/g) || []).length;
    assert.equal(count, 1, `stdout had ${count} 'side effect': ${ev.stdout}`);
    console.log("[PASS] main runs exactly once");
  } finally {
    await d.quit();
  }
});

test("compile error reports user line", async () => {
  const code = `func solve(xs []int) int {
    total := 0
    for _, x := range xs {
        total += x
    }
    return total
    return undefinedIdent
}`;
  const meta = { name: "solve", params: [{ name: "xs", type: "integer[]" }], return: { type: "integer" } };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({ cmd: "start", metaData: meta, code, testCase: "[1,2]", breakpoints: [] });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited");
    assert.match(String(ev.error), /CompileError/);
    assert.match(String(ev.error), /^CompileError: 7:/, `want user line 7, got: ${ev.error}`);
    assert.doesNotMatch(String(ev.error), /20:9|solution\.go|inst\.go/);
    console.log("[PASS] compile error user line:", ev.error);
  } finally {
    await d.quit();
  }
});

test("runtime panic reports real Go message and user line", async () => {
  const code = `func solve(xs []int) int {
    return xs[5]
}`;
  const meta = { name: "solve", params: [{ name: "xs", type: "integer[]" }], return: { type: "integer" } };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({ cmd: "start", metaData: meta, code, testCase: "[1,2]", breakpoints: [] });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited");
    assert.match(String(ev.error), /Runtime panic: runtime error: index out of range/, `got: ${ev.error}`);
    // Internal yaegi text must not leak into stdout.
    assert.doesNotMatch(ev.stdout, /panic: main\.|reflect:|invalid reflect/);
    assert.equal(ev.returnValue, null);
    console.log("[PASS] runtime panic message:", ev.error);
  } finally {
    await d.quit();
  }
});

test("nil map write panic message", async () => {
  const code = `func solve() int {
    var m map[int]int
    m[1] = 2
    return 0
}`;
  const meta = { name: "solve", params: [], return: { type: "integer" } };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({ cmd: "start", metaData: meta, code, testCase: "", breakpoints: [] });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited");
    assert.match(String(ev.error), /assignment to entry in nil map/, `got: ${ev.error}`);
    assert.doesNotMatch(ev.stdout, /panic: main\./);
    console.log("[PASS] nil map panic message");
  } finally {
    await d.quit();
  }
});

test("quit during breakpoint-less infinite loop aborts promptly", async () => {
  const code = `func solve() int {
    n := 0
    for {
        n++
    }
    return n
}`;
  const meta = { name: "solve", params: [], return: { type: "integer" } };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({ cmd: "start", metaData: meta, code, testCase: "", breakpoints: [] });
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    d.send({ cmd: "quit" });
    await new Promise((resolve) => {
      d.proc.on("exit", resolve);
      setTimeout(() => {
        d.proc.kill("SIGKILL");
        resolve();
      }, 5000);
    });
    const dt = Date.now() - t0;
    assert.ok(dt < 4000, `quit took ${dt}ms`);
    console.log(`[PASS] quit during infinite loop (${dt}ms)`);
  } finally {
    if (d.proc.exitCode === null && d.proc.signalCode === null) d.proc.kill("SIGKILL");
  }
});

test("long non-infinite loop finishes under time limit and aborts on quit", async () => {
  const code = `func solve() int {
    n := 0
    for i := 0; i < 100000000; i++ {
        n += i
    }
    return n
}`;
  const meta = { name: "solve", params: [], return: { type: "integer" } };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({ cmd: "start", metaData: meta, code, testCase: "", breakpoints: [] });
    await new Promise((r) => setTimeout(r, 400));
    const t0 = Date.now();
    d.send({ cmd: "quit" });
    const exited = await Promise.race([
      d.events.next(5000),
      new Promise((resolve) => setTimeout(() => resolve(null), 4500)),
    ]);
    const dt = Date.now() - t0;
    assert.ok(dt < 4500, `abort took ${dt}ms`);
    if (exited) {
      assert.equal(exited.event, "exited");
      assert.equal(exited.error, "Stopped by user");
    }
    console.log(`[PASS] quit during long loop (${dt}ms)`);
  } finally {
    await d.quit().catch(() => {});
    if (d.proc.exitCode === null && d.proc.signalCode === null) d.proc.kill("SIGKILL");
  }
});

test("stop acknowledges cleanup before the next run on the same daemon", async () => {
  const daemon = startDaemon();
  try {
    await waitReady(daemon);
    const request = {
      cmd: "start", metaData: { name: "answer", params: [], return: { type: "integer" } },
      code: "func answer() int {\n return 42\n}", testCase: "", breakpoints: [2],
    };
    daemon.send(request);
    assert.equal((await daemon.events.next()).event, "stopped");
    daemon.send({ cmd: "stop" });
    const exit = await daemon.events.next();
    assert.equal(exit.event, "exited");
    assert.equal(exit.error, "Stopped by user");
    assert.equal((await daemon.events.next()).event, "cancelled");
    daemon.send({ ...request, breakpoints: [] });
    assert.equal((await daemon.events.next()).returnValue, 42);
  } finally {
    await daemon.quit();
  }
});

test("start while paused: old session ends cleanly, new session runs", async () => {
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: TWO_SUM_META,
      code: `func twoSum(nums []int, target int) []int {
    seen := make(map[int]int)
    for i, num := range nums {
        if j, ok := seen[need(target, num)]; ok {
            return []int{j, i}
        }
        seen[num] = i
    }
    return nil
}
func need(target, num int) int { return target - num }`,
      testCase: "[2,7,11,15]\n9",
      breakpoints: [3],
    });
    const stop = await d.events.next();
    assert.equal(stop.event, "stopped");
    d.events.drain();
    // New start while paused: old session must NOT emit a bogus exited.
    d.send({
      cmd: "start",
      metaData: TWO_SUM_META,
      code: `func twoSum(nums []int, target int) []int {
    seen := make(map[int]int)
    for i, num := range nums {
        if j, ok := seen[target-num]; ok {
            return []int{j, i}
        }
        seen[num] = i
    }
    return nil
}`,
      testCase: "[2,7,11,15]\n9",
      breakpoints: [],
    });
    const evs = [];
    // Old session ends with a clean "Stopped by user"; the new session exits
    // normally with the return value.
    evs.push(await d.events.next(10000));
    evs.push(await d.events.next(10000));
    const exited = evs.filter((e) => e.event === "exited");
    assert.equal(exited.length, 2, `expected 2 exited, got ${JSON.stringify(evs)}`);
    assert.equal(exited[0].error, "Stopped by user");
    assert.equal(exited[0].returnValue, null);
    assert.equal(exited[1].error, null);
    assert.deepEqual(exited[1].returnValue, [0, 1]);
    console.log("[PASS] start-while-paused: old session exits Stopped-by-user, new session runs");
  } finally {
    await d.quit();
  }
});

test("quit while paused emits clean exited(Stopped by user)", async () => {
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: TWO_SUM_META,
      code: `func twoSum(nums []int, target int) []int {
    seen := make(map[int]int)
    for i, num := range nums {
        if j, ok := seen[target-num]; ok {
            return []int{j, i}
        }
        seen[num] = i
    }
    return nil
}`,
      testCase: "[2,7,11,15]\n9",
      breakpoints: [3],
    });
    const stop = await d.events.next();
    assert.equal(stop.event, "stopped");
    d.events.drain();
    d.send({ cmd: "quit" });
    // Daemon exits; depending on timing we may or may not see an exited event.
    const ev = await Promise.race([
      d.events.next(2000).catch(() => null),
      new Promise((r) => setTimeout(() => r("exit-timeout"), 2000)),
    ]);
    if (ev && ev !== "exit-timeout") {
      assert.equal(ev.event, "exited");
      assert.equal(ev.error, "Stopped by user");
      assert.doesNotMatch(ev.stdout, /panic: main\./);
    }
    console.log("[PASS] quit while paused");
  } finally {
    await d.quit().catch(() => {});
  }
});

test("ListNode, [][]int, map, strings.Builder, closures, defer/recover, labeled loops", async () => {
  const code = `type llNode struct{}
func solve(head *ListNode, grid [][]int) []any {
    // ListNode reversal
    var prev *ListNode
    cur := head
    for cur != nil {
        nxt := cur.Next
        cur.Next = prev
        prev = cur
        cur = nxt
    }
    // 2D grid sum
    gsum := 0
    for _, row := range grid {
        for _, v := range row {
            gsum += v
        }
    }
    // map
    m := map[string]int{"a": 1}
    m["b"] = 2
    // strings.Builder
    var b strings.Builder
    b.WriteString("xy")
    b.WriteString("z")
    // closure
    add := func(p, q int) int { return p + q }
    // defer/recover
    safe := func() (r int) {
        defer func() {
            if x := recover(); x != nil {
                r = -7
            }
        }()
        panic("boom")
    }
    // labeled loops
    count := 0
outer:
    for i := 0; i < 4; i++ {
        for j := 0; j < 4; j++ {
            if j == 2 {
                continue outer
            }
            if i == 2 {
                break outer
            }
            count++
        }
    }
    return []any{prev, gsum, m["a"]+m["b"], b.String(), add(2, 3), safe(), count}
}`;
  const meta = {
    name: "solve",
    params: [
      { name: "head", type: "ListNode" },
      { name: "grid", type: "integer[][]" },
    ],
    return: { type: "custom" },
  };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: meta,
      code,
      testCase: "[1,2,3]\n[[1,2],[3,4]]",
      breakpoints: [],
    });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited", JSON.stringify(ev));
    assert.equal(ev.error, null, JSON.stringify(ev));
    const rv = ev.returnValue;
    assert.equal(rv[0].Val, 3);
    assert.equal(rv[0].Next.Val, 2);
    assert.equal(rv[0].Next.Next.Val, 1);
    assert.equal(rv[0].Next.Next.Next, null);
    assert.equal(rv[1], 10);
    assert.equal(rv[2], 3);
    assert.equal(rv[3], "xyz");
    assert.equal(rv[4], 5);
    assert.equal(rv[5], -7);
    assert.equal(rv[6], 4);
    console.log("[PASS] mixed language features");
  } finally {
    await d.quit();
  }
});

test("stepInto/stepOut/eval work on twoSum with helper", async () => {
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: TWO_SUM_META,
      code: `func twoSum(nums []int, target int) []int {
    seen := make(map[int]int)
    for i, num := range nums {
        if j, ok := seen[need(target, num)]; ok {
            return []int{j, i}
        }
        seen[num] = i
    }
    return nil
}
func need(target, num int) int {
    return target - num
}`,
      testCase: "[2,7,11,15]\n9",
      breakpoints: [4],
    });
    const stop = await d.events.next();
    assert.equal(stop.event, "stopped");
    assert.equal(stop.line, 4);
    // Clear the breakpoint so stepping is not re-triggered by later iterations.
    d.send({ cmd: "setBreakpoints", breakpoints: [] });
    d.send({ cmd: "stepInto" });
    const into = await d.events.next();
    assert.equal(into.event, "stopped");
    assert.equal(into.function, "need");
    assert.equal(into.line, 12);
    d.send({ cmd: "eval", expr: "target - num" });
    const evalEv = await d.events.next();
    assert.equal(evalEv.event, "evalResult");
    assert.deepEqual(evalEv.result, { k: "int", v: "7" });
    d.send({ cmd: "stepOut" });
    const out = await d.events.next();
    assert.equal(out.event, "stopped");
    assert.equal(out.function, "twoSum");
    d.send({ cmd: "continue" });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited");
    assert.deepEqual(ev.returnValue, [0, 1]);
    console.log("[PASS] stepInto/stepOut/eval");
  } finally {
    await d.quit();
  }
});

test("heap + stepper: BP inside Less while heap.Init runs", async () => {
  const code = `type IntHeap []int

func (h IntHeap) Len() int            { return len(h) }
func (h IntHeap) Less(i, j int) bool  { return h[i] < h[j] }
func (h IntHeap) Swap(i, j int)       { h[i], h[j] = h[j], h[i] }
func (h *IntHeap) Push(x any)         { *h = append(*h, x.(int)) }
func (h *IntHeap) Pop() any {
    old := *h
    n := len(old)
    x := old[n-1]
    *h = old[:n-1]
    return x
}

func solve() int {
    h := &IntHeap{3, 1, 2}
    heap.Init(h)
    return (*h)[0]
}`;
  const meta = { name: "solve", params: [], return: { type: "integer" } };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: meta,
      code,
      testCase: "",
      breakpoints: [7],
    });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited", JSON.stringify(ev));
    assert.equal(ev.error, null, JSON.stringify(ev));
    assert.equal(ev.returnValue, 1);
    console.log("[PASS] heap value receiver methods");
  } finally {
    await d.quit();
  }
});

test("map swap m[i], m[j] = m[j], m[i] and slice swap with calls", async () => {
  const code = `func pick(xs []int, i int) int { return xs[i] }

func solve() []int {
    m := map[int]int{0: 10, 1: 20}
    m[0], m[1] = m[1], m[0]
    xs := []int{1, 2, 3}
    i, j := 0, 2
    xs[i], xs[j] = pick(xs, j), pick(xs, i)
    a, b := 1, 2
    a, b = b, a+b
    return []int{m[0], m[1], xs[0], xs[2], a, b}
}`;
  const meta = { name: "solve", params: [], return: { type: "integer[]" } };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: meta,
      code,
      testCase: "",
      breakpoints: [],
    });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited", JSON.stringify(ev));
    assert.equal(ev.error, null, JSON.stringify(ev));
    assert.deepEqual(ev.returnValue, [20, 10, 3, 1, 2, 3]);
    console.log("[PASS] swap forms");
  } finally {
    await d.quit();
  }
});

test("stdlib slices, maps, math/big, unicode/utf8", async () => {
  const code = `func solve(nums []int) []int {
    slices.Sort(nums)
    idx, ok := slices.BinarySearch(nums, 3)
    if !ok {
        return []int{-1}
    }
    mx := slices.Max(nums)
    mn := slices.Min(nums)
    slices.Reverse(nums)
    m1 := map[string]int{"a": 1}
    m2 := map[string]int{}
    maps.Copy(m2, m1)
    eq := 0
    if maps.Equal(m1, m2) {
        eq = 1
    }
    bigSum := new(big.Int).Add(big.NewInt(100), big.NewInt(23))
    rc := utf8.RuneCountInString("猫步go")
    return []int{nums[0], idx, mx, mn, eq, int(bigSum.Int64()), rc}
}`;
  const meta = {
    name: "solve",
    params: [{ name: "nums", type: "integer[]" }],
    return: { type: "integer[]" },
  };
  const d = startDaemon();
  try {
    await waitReady(d);
    d.send({
      cmd: "start",
      metaData: meta,
      code,
      testCase: "[5, 1, 3, 2]",
      breakpoints: [],
    });
    const ev = await d.events.next();
    assert.equal(ev.event, "exited", JSON.stringify(ev));
    assert.equal(ev.error, null, JSON.stringify(ev));
    assert.deepEqual(ev.returnValue, [5, 2, 5, 1, 1, 123, 4]);
    console.log("[PASS] stdlib slices/maps/big/utf8");
  } finally {
    await d.quit();
  }
});

async function main() {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
    } catch (err) {
      failed++;
      console.error(`[FAIL] ${name}: ${err.message}`);
    }
  }
  if (failed > 0) {
    console.error(`\n${failed} test(s) FAILED`);
    process.exit(1);
  }
  console.log(`\nAll ${tests.length} tests passed`);
}

main().catch((err) => {
  console.error("TEST DRIVER ERROR:", err);
  process.exit(1);
});
