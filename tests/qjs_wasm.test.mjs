// SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { instantiateQjsWasm } from "../src/adapters/qjs_wasi.js";
import { buildQjsStartPayload } from "../src/adapters/qjs_harness.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(__dirname, "../js-qjs/qjs_dbg.wasm");
const WASM_BYTES = existsSync(wasmPath) ? readFileSync(wasmPath) : null;
const enc = new TextEncoder();

function wasmTest(name, run) {
  test(name, { skip: WASM_BYTES ? false : "Requires qjs_dbg.wasm (npm run assets:fetch -- store)" }, run);
}

test("QuickJS harness uses the panel protocol without requiring a WASM asset", async () => {
  const payload = buildQjsStartPayload({
    metaData: { name: "solve", params: [{ name: "num", type: "integer" }], return: { type: "integer" } },
    code: "const solve = num => num + 1;",
    testCase: "7",
  });
  const context = {};
  runInNewContext(payload.harnessSource, context);
  runInNewContext(payload.userSource, context);
  const locals = { num: 7 };
  assert.equal(context.__lcEmitStopped(1, 1, "solve", [], locals).function, "solve");
  assert.equal(context.__lcEmitEval(locals, "num + 1", 42).result.v, "8");
  assert.equal(await context.__lcRunSolution(), 8);
});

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

wasmTest("qjs_dbg.wasm: breakpoint, stepOver, locals, eval, stdout, twoSum", async () => {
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

wasmTest("qjs_dbg.wasm: TypeScript + Design class + MinPriorityQueue + expand", async () => {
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

wasmTest("QuickJS: failed watches and throwing getters do not lose a pause or change the solution", async () => {
  const events = await runQjsSession({
    metaData: { name: "solve", params: [], return: { type: "integer" } },
    code: `function solve() {
  let reads = 0;
  const obj = { get value() { reads++; throw Error("unexpected read"); } };
  return reads;
}`,
    breakpoints: [4],
  }, {}, [
    { cmd: "eval", expr: "missing.val" },
    { cmd: "eval", expr: "reads" },
    { cmd: "continue" },
  ]);
  assert.deepEqual(events.map(event => event.event), ["stopped", "evalResult", "evalResult", "exited"]);
  assert.ok(events[1].error);
  assert.equal(events[2].result.v, "0");
  assert.equal(events[3].returnValue, 0);
});

wasmTest("QuickJS: one exit per run, including invalid results and warm restarts", async () => {
  const events = [];
  const runtime = await instantiateQjsWasm(WASM_BYTES, {
    onEmit: event => events.push(event),
    onWaitCmd: () => assert.fail("Unexpected pause"),
  });
  for (const [code, expected] of [
    ["function solve( {", /.+/],
    ["function solve() { throw Error('boom'); }", /boom/],
    ["function solve() { const arr = []; arr.push(arr); return arr; }", /serialize/],
    ["function solve() { return new Promise(() => {}); }", /settle/],
    ["const solve = async num => [BigInt(num), 9007199254740993n];", ["7", "9007199254740993"]],
    ["const solve = num => num + 1;", 8],
  ]) {
    events.length = 0;
    runtime.runStart(buildQjsStartPayload({
      metaData: { name: "solve", params: [{ name: "num", type: "integer" }], return: { type: "integer" } },
      code, testCase: "7",
    }));
    assert.deepEqual(events.map(event => event.event), ["exited"], code);
    if (expected instanceof RegExp) assert.match(events[0].error, expected);
    else {
      assert.equal(events[0].error, null);
      assert.deepEqual(events[0].returnValue, expected);
    }
  }
});
