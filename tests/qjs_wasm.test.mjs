// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { instantiateQjsWasm } from "../src/adapters/qjs_wasi.js";
import { buildQjsStartPayload } from "../src/adapters/qjs_harness.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_BYTES = readFileSync(path.resolve(__dirname, "../js-qjs/qjs_dbg.wasm"));
const enc = new TextEncoder();

async function runQjsSession(cmdObj, opts, scriptCmds = []) {
  const events = [];
  const queue = scriptCmds.map((c) => enc.encode(JSON.stringify(c)));
  const qjs = await instantiateQjsWasm(WASM_BYTES, {
    onEmit: (ev) => events.push(ev),
    onWaitCmd: () => (queue.length ? queue.shift() : enc.encode('{"cmd":"continue"}')),
  });
  const payload = buildQjsStartPayload(cmdObj, opts);
  qjs.runStart(payload);
  return events;
}

test("qjs_dbg.wasm: breakpoint, stepOver, locals, eval, stdout, twoSum", async () => {
  const code = `function twoSum(nums, target) {
  const map = new Map();
  for (let i = 0; i < nums.length; i++) {
    const need = target - nums[i];
    if (map.has(need)) {
      console.log("found", i);
      return [map.get(need), i];
    }
    map.set(nums[i], i);
  }
  return [];
}`;
  const events = await runQjsSession(
    {
      metaData: {
        name: "twoSum",
        params: [{ name: "nums", type: "integer[]" }, { name: "target", type: "integer" }],
        return: { type: "integer[]" },
      },
      code,
      testCase: "[2, 7, 11, 15]\n9",
      breakpoints: [4],
    },
    { isTypeScript: false },
    [
      { cmd: "stepOver" },
      { cmd: "eval", expr: "nums[i] + need", reqId: 7 },
      { cmd: "continue", breakpoints: [] },
    ]
  );

  const stops = events.filter((e) => e.event === "stopped");
  assert.equal(stops.length, 2);
  assert.equal(stops[0].line, 4);
  assert.equal(stops[0].function, "twoSum");
  assert.equal(stops[0].locals.i.v, "0");
  assert.equal(stops[1].line, 5);
  assert.equal(stops[1].locals.need.v, "7");

  const evRes = events.find((e) => e.event === "evalResult");
  assert.ok(evRes);
  assert.equal(evRes.reqId, 7);
  assert.equal(evRes.result.v, "9");

  const exited = events.find((e) => e.event === "exited");
  assert.ok(exited);
  assert.equal(exited.error, null);
  assert.deepEqual(exited.returnValue, [0, 1]);
  assert.equal(exited.stdout, "found 1\n");
});

test("qjs_dbg.wasm: TypeScript + Design class + MinPriorityQueue + expand", async () => {
  const code = `class TopK {
  private pq: any;
  constructor(nums: number[]) {
    this.pq = new MinPriorityQueue();
    for (const x of nums) this.pq.enqueue(x);
  }
  popMin(): number {
    const big = Array.from({ length: 40 }, (_, i) => i + 1);
    return this.pq.dequeue();
  }
}`;
  const events = await runQjsSession(
    {
      metaData: {
        classname: "TopK",
        constructor: { params: [{ name: "nums", type: "integer[]" }] },
        methods: [{ name: "popMin", params: [], return: { type: "integer" } }],
      },
      code,
      testCase: '["TopK","popMin","popMin"]\n[[[5,1,9]],[],[]]',
      breakpoints: [9],
    },
    { isTypeScript: true },
    [
      { cmd: "expand", ref: 1, start: 32, count: 3, reqId: 42 },
      { cmd: "continue", breakpoints: [] },
    ]
  );

  const stop = events.find((e) => e.event === "stopped");
  assert.ok(stop);
  assert.equal(stop.line, 9);
  assert.equal(stop.locals.big.len, 40);
  assert.ok(stop.locals.big.ref != null);

  const exp = events.find((e) => e.event === "expandResult");
  assert.ok(exp);
  assert.equal(exp.reqId, 42);
  assert.deepEqual(exp.value.items.map((x) => x.v), ["33", "34", "35"]);

  const exited = events.find((e) => e.event === "exited");
  assert.equal(exited.error, null);
  assert.deepEqual(exited.returnValue, [null, 1, 5]);
});
