// SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { installLeetCodeJsLibs } from "../src/protocol/js_lc_libs.js";

function createSandbox() {
  const ctx = vm.createContext({});
  vm.runInContext(`(${installLeetCodeJsLibs.toString()})(globalThis);`, ctx);
  return ctx;
}

function run(ctx, code) {
  return JSON.parse(vm.runInContext(`JSON.stringify((() => { ${code} })())`, ctx));
}

test("MinPriorityQueue / MaxPriorityQueue v6 & v5 compatibility", () => {
  const ctx = createSandbox();

  // v6 default (direct values)
  const r1 = run(ctx, `
    const pq = new MinPriorityQueue();
    pq.enqueue(5).enqueue(1).enqueue(3);
    return [pq.front(), pq.size(), pq.dequeue(), pq.dequeue(), pq.dequeue(), pq.isEmpty()];
  `);
  assert.deepEqual(r1, [1, 3, 1, 3, 5, true]);

  // v6 key extractor function
  const r2 = run(ctx, `
    const pq2 = new MaxPriorityQueue((x) => x.score);
    pq2.push({ id: "a", score: 10 });
    pq2.push({ id: "b", score: 30 });
    pq2.push({ id: "c", score: 20 });
    return [pq2.pop().id, pq2.pop().id, pq2.pop().id];
  `);
  assert.deepEqual(r2, ["b", "c", "a"]);

  // v5 { priority: fn } style
  const r3 = run(ctx, `
    const pq3 = new MinPriorityQueue({ priority: (x) => x.d });
    pq3.enqueue({ node: 1, d: 9 });
    pq3.enqueue({ node: 2, d: 2 });
    const first = pq3.dequeue();
    return [first.priority, first.element.node];
  `);
  assert.deepEqual(r3, [2, 2]);

  // v5 2-arg enqueue(element, priority)
  const r4 = run(ctx, `
    const pq4 = new MaxPriorityQueue();
    pq4.enqueue("low", 1);
    pq4.enqueue("high", 10);
    const top = pq4.dequeue();
    return [top.element, top.priority];
  `);
  assert.deepEqual(r4, ["high", 10]);

  // Generic PriorityQueue with comparator
  const r5 = run(ctx, `
    const pq5 = new PriorityQueue((a, b) => a[0] - b[0]);
    pq5.enqueue([4, "d"]);
    pq5.enqueue([1, "a"]);
    pq5.enqueue([2, "b"]);
    return [...pq5].map((x) => x[1]);
  `);
  assert.deepEqual(r5, ["a", "b", "d"]);
});

test("Heap, Queue, Deque, Stack", () => {
  const ctx = createSandbox();

  const res = run(ctx, `
    const h = MinHeap.heapify([4, 2, 7, 1]);
    const heapOut = [h.root(), h.pop(), h.pop(), h.size()];

    const q = new Queue([10, 20]);
    q.enqueue(30);
    const qOut = [q.front(), q.back(), q.dequeue(), q.dequeue(), q.size()];

    const d = new Deque();
    d.pushBack(2).pushFront(1).pushBack(3).pushFront(0);
    const dOut = [d.toArray(), d.popFront(), d.popBack(), d.front(), d.back()];

    const s = new Stack([1, 2]);
    s.push(3);
    const sOut = [s.peek(), s.pop(), s.size()];

    return { heapOut, qOut, dOut, sOut };
  `);

  assert.deepEqual(res.heapOut, [1, 1, 2, 2]);
  assert.deepEqual(res.qOut, [10, 30, 10, 20, 1]);
  assert.deepEqual(res.dOut, [[0, 1, 2, 3], 0, 3, 1, 2]);
  assert.deepEqual(res.sOut, [3, 3, 2]);
});

test("lodash (_), structuredClone, and require() shim", () => {
  const ctx = createSandbox();

  const res = run(ctx, `
    const { MinPriorityQueue: MPQ } = require("@datastructures-js/priority-queue");
    const { Queue: Q } = require("@datastructures-js/queue");
    const { Deque: DQ } = require("@datastructures-js/deque");
    const lodash = require("lodash");

    const orig = { a: [1, 2], m: new Map([["x", 9]]) };
    orig.self = orig;
    const cloned = structuredClone(orig);

    return {
      sameCtor: MPQ === MinPriorityQueue && Q === Queue && DQ === Deque && lodash === _,
      sum: _.sum([1, 2, 3, 4]),
      group: _.groupBy(["one", "two", "three"], (s) => s.length),
      eq: _.isEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }),
      idx: _.sortedIndex([10, 20, 30], 25),
      cloneCycle: cloned !== orig && cloned.self === cloned && cloned.m.get("x") === 9,
    };
  `);

  assert.equal(res.sameCtor, true);
  assert.equal(res.sum, 10);
  assert.deepEqual(res.group, { "3": ["one", "two"], "5": ["three"] });
  assert.equal(res.eq, true);
  assert.equal(res.idx, 2);
  assert.equal(res.cloneCycle, true);
});
