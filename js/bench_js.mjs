#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
/**
 * Verification & latency benchmark for the LeetCode JS debugger (dbg_js.mjs).
 * Tests both the resident stdin/stdout daemon and direct in-process core.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import path from "node:path";
import readline from "node:readline";

import { JsLeetCodeDebugger } from "./dbg_js.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DBG_SCRIPT = path.join(__dirname, "dbg_js.mjs");

const TWO_SUM_META = {
  name: "twoSum",
  params: [
    { name: "nums", type: "integer[]" },
    { name: "target", type: "integer" },
  ],
  return: { type: "integer[]" },
};

const TWO_SUM_CODE = [
  "var twoSum = function(nums, target) {",
  "    const map = new Map();",
  "    for (let i = 0; i < nums.length; i++) {",
  "        const complement = target - nums[i];",
  "        console.log('checking', i, nums[i]);",
  "        if (map.has(complement)) {",
  "            return [map.get(complement), i];",
  "        }",
  "        map.set(nums[i], i);",
  "    }",
  "    return [];",
  "};",
].join("\n");

const TWO_SUM_TEST = "[2,7,11,15]\n9";

const INVERT_TREE_META = {
  name: "invertTree",
  params: [{ name: "root", type: "TreeNode" }],
  return: { type: "TreeNode" },
};

const INVERT_TREE_CODE = [
  "function invertTree(root) {",
  "    if (!root) return null;",
  "    const left = invertTree(root.left);",
  "    const right = invertTree(root.right);",
  "    root.left = right;",
  "    root.right = left;",
  "    return root;",
  "}",
].join("\n");

const INVERT_TREE_TEST = "[4,2,7,1,3,6,9]";

class DaemonClient {
  constructor() {
    this.proc = spawn(process.execPath, [DBG_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.queue = [];
    this.waiters = [];
    this.stderr = "";

    this.proc.stderr.on("data", (d) => {
      this.stderr += d.toString();
    });

    this.rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (this.waiters.length > 0) {
        const resolve = this.waiters.shift();
        resolve(msg);
      } else {
        this.queue.push(msg);
      }
    });
  }

  send(obj) {
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  nextEvent() {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift());
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  async close() {
    this.send({ cmd: "quit" });
    this.proc.stdin.end();
    await new Promise((resolve) => this.proc.once("close", resolve));
  }
}

async function runTwoSumCheck(client, verbose = false) {
  const t0 = performance.now();
  client.send({
    cmd: "start",
    metaData: TWO_SUM_META,
    code: TWO_SUM_CODE,
    testCase: TWO_SUM_TEST,
    breakpoints: [5],
  });

  // Hit 1: line 5 (i = 0, complement = 7)
  const ev1 = await client.nextEvent();
  assert.equal(ev1.event, "stopped");
  assert.equal(ev1.line, 5);
  assert.equal(ev1.function, "twoSum");
  assert.equal(ev1.locals.i, 0);
  assert.equal(ev1.locals.complement, 7);
  assert.deepEqual(ev1.locals.nums, [2, 7, 11, 15]);

  // stepOver -> line 6 (stdout now has "checking 0 2\n")
  client.send({ cmd: "stepOver" });
  const ev2 = await client.nextEvent();
  assert.equal(ev2.event, "stopped");
  assert.equal(ev2.line, 6);
  assert.equal(ev2.stdout, "checking 0 2\n");

  // eval expression in paused lexical scope
  client.send({ cmd: "eval", expr: "complement + nums[i]" });
  const evEval = await client.nextEvent();
  assert.equal(evEval.event, "evalResult");
  assert.equal(evEval.result, 9);

  // continue -> Hit 2 at line 5 (i = 1, complement = 2)
  client.send({ cmd: "continue" });
  const ev3 = await client.nextEvent();
  assert.equal(ev3.event, "stopped");
  assert.equal(ev3.line, 5);
  assert.equal(ev3.locals.i, 1);
  assert.equal(ev3.locals.complement, 2);
  assert.deepEqual(ev3.locals.map, { "2": 0 });

  // eval map.has(complement)
  client.send({ cmd: "eval", expr: "map.has(complement)" });
  const evEval2 = await client.nextEvent();
  assert.equal(evEval2.event, "evalResult");
  assert.equal(evEval2.result, true);

  // continue -> exited
  client.send({ cmd: "continue" });
  const evExit = await client.nextEvent();
  assert.equal(evExit.event, "exited");
  assert.equal(evExit.error, null);
  assert.deepEqual(evExit.returnValue, [0, 1]);
  assert.equal(evExit.stdout, "checking 0 2\nchecking 1 7\n");

  const elapsed = performance.now() - t0;
  if (verbose) {
    console.log("[twoSum] PASS:", {
      hit1Line: ev1.line,
      stepOverLine: ev2.line,
      eval1: evEval.result,
      hit2Locals: ev3.locals,
      eval2: evEval2.result,
      returnValue: evExit.returnValue,
      elapsedMs: Number(elapsed.toFixed(2)),
    });
  }
  return elapsed;
}

async function runInvertTreeCheck(client, verbose = false) {
  const t0 = performance.now();
  client.send({
    cmd: "start",
    metaData: INVERT_TREE_META,
    code: INVERT_TREE_CODE,
    testCase: INVERT_TREE_TEST,
    breakpoints: [3],
  });

  // Hit 1: line 3 at root (val = 4)
  const ev1 = await client.nextEvent();
  assert.equal(ev1.event, "stopped");
  assert.equal(ev1.line, 3);
  assert.equal(ev1.function, "invertTree");
  assert.deepEqual(ev1.locals.root, {
    $type: "TreeNode",
    val: 4,
    tree: [4, 2, 7, 1, 3, 6, 9],
  });

  // eval root.left -> TreeNode summary!
  client.send({ cmd: "eval", expr: "root.left" });
  const evEval = await client.nextEvent();
  assert.equal(evEval.event, "evalResult");
  assert.deepEqual(evEval.result, {
    $type: "TreeNode",
    val: 2,
    tree: [2, 1, 3],
  });

  // stepInto -> enters recursive invertTree(root.left) at line 2 with root.val === 2
  client.send({ cmd: "stepInto" });
  const ev2 = await client.nextEvent();
  assert.equal(ev2.event, "stopped");
  assert.equal(ev2.line, 2);
  assert.equal(ev2.function, "invertTree");
  assert.equal(ev2.locals.root.val, 2);

  // Clear further breakpoint pauses? Breakpoint is on line 3, so stepOut from
  // depth 2 will pause on line 3 at depth 2 first (bp), then continue to exit.
  // Let's test stepOver at depth 2 -> line 3 (val = 2)
  client.send({ cmd: "stepOver" });
  const ev3 = await client.nextEvent();
  assert.equal(ev3.event, "stopped");
  assert.equal(ev3.line, 3);
  assert.equal(ev3.locals.root.val, 2);

  // Continue through remaining breakpoint hits until exited
  let ev = ev3;
  let bpHits = 2;
  while (ev.event !== "exited") {
    client.send({ cmd: "continue" });
    ev = await client.nextEvent();
    if (ev.event === "stopped") bpHits++;
  }
  assert.equal(ev.error, null);
  assert.deepEqual(ev.returnValue, [4, 7, 2, 9, 6, 3, 1]);

  const elapsed = performance.now() - t0;
  if (verbose) {
    console.log("[invertTree] PASS:", {
      rootLocal: ev1.locals.root,
      evalRootLeft: evEval.result,
      stepIntoVal: ev2.locals.root.val,
      totalBpHits: bpHits,
      returnValue: ev.returnValue,
      elapsedMs: Number(elapsed.toFixed(2)),
    });
  }
  return elapsed;
}

function testInProcessWorkerCore() {
  // Verifies JsLeetCodeDebugger runs with an in-memory synchronous transport
  // (exact same code path as a Chrome Extension Web Worker).
  const events = [];
  const cmds = [
    JSON.stringify({
      cmd: "start",
      metaData: TWO_SUM_META,
      code: TWO_SUM_CODE,
      testCase: TWO_SUM_TEST,
      breakpoints: [7],
    }),
    JSON.stringify({ cmd: "eval", expr: "[map.get(complement), i]" }),
    JSON.stringify({ cmd: "continue" }),
    JSON.stringify({ cmd: "quit" }),
  ];
  let idx = 0;
  const t0 = performance.now();
  const dbg = new JsLeetCodeDebugger({
    emit: (e) => events.push(e),
    readCommand: () => (idx < cmds.length ? cmds[idx++] : null),
  });
  dbg.runLoop();
  const elapsed = performance.now() - t0;

  assert.equal(events[0].event, "ready");
  assert.equal(events[1].event, "stopped");
  assert.equal(events[1].line, 7);
  assert.equal(events[2].event, "evalResult");
  assert.deepEqual(events[2].result, [0, 1]);
  assert.equal(events[3].event, "exited");
  assert.deepEqual(events[3].returnValue, [0, 1]);
  console.log(
    `[in-process/Worker core] PASS in ${elapsed.toFixed(2)} ms (events: ${events.map((e) => e.event).join(" -> ")})`
  );
}

function stats(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  return {
    min: Number(sorted[0].toFixed(2)),
    median: Number(median.toFixed(2)),
    p95: Number(p95.toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function main() {
  testInProcessWorkerCore();

  const spawnStart = performance.now();
  const client = new DaemonClient();
  const readyEv = await client.nextEvent();
  const coldReadyMs = performance.now() - spawnStart;
  assert.equal(readyEv.event, "ready");
  console.log(`[daemon] Cold spawn -> ready: ${coldReadyMs.toFixed(2)} ms`);

  // Functional verification (verbose)
  await runTwoSumCheck(client, true);
  await runInvertTreeCheck(client, true);

  // Warm latency benchmark (20 iterations each)
  const twoSumTimes = [];
  const invertTreeTimes = [];
  for (let i = 0; i < 20; i++) {
    twoSumTimes.push(await runTwoSumCheck(client, false));
    invertTreeTimes.push(await runInvertTreeCheck(client, false));
  }

  console.log("[bench] Warm twoSum (bp+stepOver+2x eval+continue, n=20) ms:", stats(twoSumTimes));
  console.log("[bench] Warm invertTree (bp+eval+stepInto+stepOver+continue, n=20) ms:", stats(invertTreeTimes));

  await client.close();
  if (client.stderr) {
    console.error("Daemon stderr:", client.stderr);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
