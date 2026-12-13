// SPDX-License-Identifier: Apache-2.0
// Node-only test suite for research/interpreter/js_stepper.js (async AST stepping
// interpreter). Run: node tests/js_stepper.test.mjs
// Exits non-zero on failure.
//
// Covers the bug fixes (async array-method callbacks, classes, `new` on user
// functions, LeetCode system-design problems, per-iteration `for (let ...)`
// bindings, finally-block override semantics, maxSteps / event-loop yielding,
// generators) plus regressions: closures, recursion, destructuring, spread,
// Map/Set, labeled break, optional chaining, breakpoint & step events inside
// callbacks and class methods, and TreeNode/ListNode problems.

import { JsSteppingSession, TreeNode, ListNode, buildTreeFromArray, buildListFromArray } from "../research/interpreter/js_stepper.js";

let fails = 0;
let passes = 0;

function fail(name, detail) {
  fails++;
  console.log("FAIL", name, detail);
}
function pass(name) {
  passes++;
  console.log("PASS", name);
}

function assertEq(name, got, want) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) pass(name);
  else fail(name, `got ${g}, want ${w}`);
}

function assertOk(name, cond, detail) {
  if (cond) pass(name);
  else fail(name, detail || "condition false");
}

// ---------------------------------------------------------------------------
// Session runner
// ---------------------------------------------------------------------------

function runSession({ code, metaData, testCase = "", breakpoints = [], onStopped = null }) {
  return new Promise((resolve) => {
    const events = [];
    const session = new JsSteppingSession({
      code,
      metaData: metaData || { name: "f", params: [], return: {} },
      testCase,
      breakpoints,
      onEvent: (ev) => {
        events.push(ev);
        if (ev.event === "stopped") {
          // Deliver continue asynchronously: the session registers its resume
          // resolver after emitting `stopped`, so a synchronous command from
          // inside the event callback would be dropped (same as the UI, which
          // sends commands from macrotasks).
          queueMicrotask(() => {
            if (onStopped) onStopped(session, ev);
            else session.sendCommand({ cmd: "continue" });
          });
        }
        if (ev.event === "exited") resolve({ events, ...ev });
      },
    });
    session.run();
  });
}

async function runCode(code, opts = {}) {
  const md = opts.metaData || { name: "f", params: opts.params || [], return: opts.return || {} };
  const r = await runSession({
    code,
    metaData: md,
    testCase: opts.testCase ?? "[]",
    breakpoints: opts.breakpoints || [],
    onStopped: opts.onStopped,
  });
  if (r.error !== null && !opts.expectError) throw new Error(`runCode error: ${r.error} (code: ${code.slice(0, 80)}...)`);
  return r;
}

const rv = (r) => r.returnValue;

// Browser builds do not define Node's `process` global. Syntax errors must
// still emit an exited event instead of failing again in the error reporter.
{
  const savedProcess = globalThis.process;
  globalThis.process = undefined;
  try {
    const r = await Promise.race([
      runCode("function f() { return 1; }} */", { expectError: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("syntax-error session timed out")), 1000)),
    ]);
    assertOk(
      "syntax error exits without Node process global",
      Boolean(r.error) && !String(r.error).includes("process is not defined"),
      `unexpected error: ${r.error}`
    );
  } finally {
    globalThis.process = savedProcess;
  }
}

// ---------------------------------------------------------------------------
// 1. Array/Map/Set/String methods with user callbacks (async interception)
// ---------------------------------------------------------------------------

{
  const md = (t) => ({ name: "f", params: [{ name: "a", type: t }], return: { type: t } });

  assertEq("map", rv(await runCode(
    `var f = function(nums) { return nums.map(x => x * 2); };`,
    { metaData: md("integer[]"), testCase: "[1,2,3]" })), [2, 4, 6]);

  assertEq("filter", rv(await runCode(
    `var f = function(nums) { return nums.filter(x => x > 1); };`,
    { metaData: md("integer[]"), testCase: "[1,2,3]" })), [2, 3]);

  assertEq("reduce+init", rv(await runCode(
    `var f = function(nums) { return nums.reduce((s, x) => s + x, 10); };`,
    { metaData: md("integer[]"), testCase: "[1,2,3]" })), 16);

  assertEq("reduce no-init", rv(await runCode(
    `var f = function(nums) { return nums.reduce((s, x) => s + x); };`,
    { metaData: md("integer[]"), testCase: "[1,2,3]" })), 6);

  assertEq("reduceRight", rv(await runCode(
    `var f = function(nums) { return nums.reduceRight((s, x) => s + "-" + x); };`,
    { metaData: md("integer[]"), testCase: "[1,2,3]" })), "3-2-1");

  assertEq("forEach", rv(await runCode(
    `var f = function(nums) { let s = 0; nums.forEach(x => { s += x; }); return s; };`,
    { metaData: md("integer[]"), testCase: "[1,2,3]" })), 6);

  assertEq("some/every", rv(await runCode(
    `var f = function(nums) { return [nums.some(x => x > 2), nums.every(x => x > 0)]; };`,
    { metaData: md("integer[]"), testCase: "[1,2,3]" })), [true, true]);

  assertEq("find/findIndex", rv(await runCode(
    `var f = function(nums) { return [nums.find(x => x > 1), nums.findIndex(x => x > 1)]; };`,
    { metaData: md("integer[]"), testCase: "[1,2,3]" })), [2, 1]);

  assertEq("findLast/findLastIndex", rv(await runCode(
    `var f = function(nums) { return [nums.findLast(x => x > 1), nums.findLastIndex(x => x > 1)]; };`,
    { metaData: md("integer[]"), testCase: "[1,2,3,4]" })), [4, 3]);

  assertEq("flatMap", rv(await runCode(
    `var f = function(nums) { return nums.flatMap(x => [x, x * 10]); };`,
    { metaData: md("integer[]"), testCase: "[1,2]" })), [1, 10, 2, 20]);

  assertEq("sort cmp desc", rv(await runCode(
    `var f = function(nums) { return nums.slice().sort((a, b) => b - a); };`,
    { metaData: md("integer[]"), testCase: "[3,1,2]" })), [3, 2, 1]);

  assertEq("sort default lexicographic", rv(await runCode(
    `var f = function(nums) { return nums.slice().sort(); };`,
    { metaData: md("integer[]"), testCase: "[10,9,100]" })), [10, 100, 9]);

  assertEq("sort stable", rv(await runCode(
    // items are strings; equal lengths sort stably by original order
    `var f = function(a) { return a.slice().sort((x, y) => x.length - y.length); };`,
    { metaData: md("string[]"), testCase: '["bb","aa","c","dd"]' })), ["c", "bb", "aa", "dd"]);

  assertEq("sort with undefined last", rv(await runCode(
    `var f = function() { const c = [3, 1, undefined, 2]; c.sort((x, y) => x - y); return c; };`,
    { metaData: { name: "f", params: [], return: { type: "integer[]" } } })), [1, 2, 3, null]);

  assertEq("Array.from with mapper", rv(await runCode(
    `var f = function(n) { return Array.from({length: n}, (v, i) => i * i); };`,
    { metaData: { name: "f", params: [{ name: "n", type: "integer" }], return: { type: "integer[]" } }, testCase: "4" })),
    [0, 1, 4, 9]);

  assertEq("Array.from gen", rv(await runCode(
    `function* g() { yield 1; yield 2; yield 3; }\nvar f = function() { return Array.from(g(), x => x * 10); };`,
    {})), [10, 20, 30]);

  assertEq("Map.forEach", rv(await runCode(
    `var f = function() { const m = new Map([["a", 1], ["b", 2]]); let s = ""; m.forEach((v, k) => { s += k + v; }); return s; };`,
    {})), "a1b2");

  assertEq("Set.forEach", rv(await runCode(
    `var f = function() { const st = new Set([1, 2]); let s = 0; st.forEach(v => { s += v; }); return s; };`,
    {})), 3);

  assertEq("String.replace fn (string)", rv(await runCode(
    `var f = function() { return "abc".replace("b", (m, off, s) => m.toUpperCase() + off); };`,
    {})), "aB1c");

  assertEq("String.replace fn (regex global)", rv(await runCode(
    `var f = function() { return "a-b-c".replace(/-/g, (m) => "_" + m); };`,
    {})), "a_-b_-c");

  assertEq("String.replace fn capture groups", rv(await runCode(
    `var f = function() { return "ab12cd".replace(/(\\d)(\\d)/, (m, p1, p2, off) => "<" + p2 + p1 + ">"); };`,
    {})), "ab<21>cd");

  // callback that itself calls a function + uses a closure variable
  assertEq("nested callback closure", rv(await runCode(
    `var f = function(nums) { const bias = 100; const add = (x) => x + bias; return nums.map(add); };`,
    { metaData: md("integer[]"), testCase: "[1,2]" })), [101, 102]);

  // native callbacks stay native & fast: map(Number), map(String)
  assertEq("native callback untouched", rv(await runCode(
    `var f = function() { return ["1","2"].map(Number).reduce((a,b)=>a+b, 0) + ":" + "x"; };`,
    { metaData: { name: "f", params: [], return: {} }, testCase: "" })), "3:x");
}

// Breakpoint + step events INSIDE a callback, and eval there
{
  let stops = [];
  let evalResult = null;
  const code = `var f = function(nums) {\n  const bias = 10;\n  return nums.map(x => x * bias);\n};`;
  const r = await new Promise((resolve) => {
    const s = new JsSteppingSession({
      code,
      metaData: { name: "f", params: [{ name: "a", type: "integer[]" }], return: { type: "integer[]" } },
      testCase: "[1,2,3]",
      breakpoints: [3],
      onEvent: (ev) => {
        if (ev.event === "stopped") {
          stops.push({ line: ev.line, fn: ev.function, locals: ev.locals });
          queueMicrotask(() => {
            if (stops.length === 2) {
              // first stop inside the callback frame: x and bias are visible
              s.sendCommand({ cmd: "eval", expr: "x + bias" });
            }
            s.sendCommand({ cmd: "continue" });
          });
        }
        if (ev.event === "evalResult") evalResult = ev;
        if (ev.event === "exited") resolve(ev);
      },
    });
    s.run();
  });
  assertOk("breakpoint inside callback hit", stops.length >= 4, `stops=${JSON.stringify(stops.map((x) => ({ l: x.line, f: x.fn })))}`);
  assertOk("callback frames have the callback param", stops.slice(1).every((x) => "x" in x.locals), JSON.stringify(stops.map((x) => Object.keys(x.locals || {}))));
  assertOk("eval inside callback", evalResult && !evalResult.error && evalResult.result?.k === "int" && evalResult.result?.v === "11",
    JSON.stringify(evalResult));
  assertEq("callback result after step", r.returnValue, [10, 20, 30]);
}

// stepOver/stepOut/stepInto inside a class method
{
  let stops = [];
  const code = [
    "class Calc {",
    "  add(a, b) {",
    "    const s = a + b;",
    "    return s;",
    "  }",
    "}",
    "var f = function() {",
    "  const r = new Calc().add(2, 3);",
    "  return r + 1;",
    "};",
  ].join("\n");
  const r = await new Promise((resolve) => {
    const s = new JsSteppingSession({
      code,
      metaData: { name: "f", params: [], return: {} },
      testCase: "[]",
      breakpoints: [8],
      onEvent: (ev) => {
        if (ev.event === "stopped") {
          stops.push(ev);
          queueMicrotask(() => {
            if (stops.length === 1) s.sendCommand({ cmd: "stepInto" });        // into add()
            else if (stops.length === 2) s.sendCommand({ cmd: "stepOver" });   // over `const s`
            else if (stops.length === 3) s.sendCommand({ cmd: "stepOut" });    // out of add()
            else s.sendCommand({ cmd: "continue" });
          });
        }
        if (ev.event === "exited") resolve(ev);
      },
    });
    s.run();
  });
  assertOk("stepInto/stepOver/stepOut in class method", r.returnValue === 6 && stops.length >= 4,
    `rv=${JSON.stringify(r.returnValue)} stops=${stops.length}`);
  assertOk("stepInto entered add()", stops[1] && stops[1].function === "add", JSON.stringify(stops.map((x) => x.function)));
}

// ---------------------------------------------------------------------------
// 2. Classes & new
// ---------------------------------------------------------------------------

{
  assertEq("class basic", rv(await runCode(
    `class Counter {
  constructor(start) { this.count = start; }
  inc() { this.count += 1; return this.count; }
}
var f = function() { const c = new Counter(5); c.inc(); c.inc(); return c.count; };`,
    {})), 7);

  assertEq("class static methods/fields", rv(await runCode(
    `class C {
  static created = 0;
  static make() { return new C(); }
  constructor() { C.created += 1; }
}
var f = function() { C.make(); C.make(); return [C.created, typeof C.make]; };`,
    {})), [2, "function"]);

  assertEq("class instance fields with initializers", rv(await runCode(
    `class C { a = 1; b = this.a + 1; }
var f = function() { const c = new C(); return [c.a, c.b]; };`,
    {})), [1, 2]);

  assertEq("class instance fields without initializers", rv(await runCode(
    `class C { a; b; constructor() { this.a = 7; } }
var f = function() { const c = new C(); return [c.a, c.b]; };`,
    {})), [7, null]);

  assertEq("class getter/setter", rv(await runCode(
    `class C {
  constructor() { this._v = 1; }
  get double() { return this._v * 2; }
  set v(x) { this._v = x; }
}
var f = function() { const c = new C(); c.v = 21; return [c.double, c._v]; };`,
    {})), [42, 21]);

  assertEq("class extends + super(...) + super.method()", rv(await runCode(
    `class Animal {
  constructor(name) { this.name = name; }
  speak() { return this.name + " makes a sound"; }
}
class Dog extends Animal {
  constructor(name) { super(name); this.trained = true; }
  speak() { return super.speak() + "!"; }
}
var f = function() { const d = new Dog("Rex"); return [d.speak(), d.name, d.trained]; };`,
    {})), ["Rex makes a sound!", "Rex", true]);

  assertEq("class default ctor chains super", rv(await runCode(
    `class A { constructor() { this.tag = "A"; } }\nclass B extends A { }\nvar f = function() { return new B().tag; };`,
    {})), "A");

  assertEq("class computed method names", rv(await runCode(
    `const key = "dyn" + "amic";\nclass C { [key]() { return 42; } ["get" + "N"]() { return key; } }\nvar f = function() { const c = new C(); return [c.dynamic(), c.getN()]; };`,
    {})), [42, "dynamic"]);

  assertEq("class private fields & methods", rv(await runCode(
    `class V {
  #secret = 42;
  #hidden() { return this.#secret + 1; }
  get #s() { return this.#secret; }
  reveal() { return [this.#secret, this.#hidden(), this.#s]; }
}
var f = function() { return new V().reveal(); };`,
    {})), [42, 43, 42]);

  assertEq("class private field writes", rv(await runCode(
    `class V { #n = 0; bump() { this.#n += 5; return this.#n; } }\nvar f = function() { const v = new V(); v.bump(); v.bump(); return v.bump(); };`,
    {})), 15);

  assertEq("class expression", rv(await runCode(
    `const C = class Named { val() { return 9; } };\nvar f = function() { return new C().val(); };`,
    {})), 9);

  assertEq("class instanceof", rv(await runCode(
    `class A { }\nclass B extends A { }\nvar f = function() { const b = new B(); return [b instanceof B, b instanceof A, b instanceof Object]; };`,
    {})), [true, true, true]);

  assertOk("class ctor blocks direct call", (await runCode(
    `class C { }\nvar f = function() { try { C(); return "no-throw"; } catch (e) { return "throws"; } };`,
    {})).returnValue === "throws");

  // method calling other methods / this propagation
  assertEq("this in methods", rv(await runCode(
    `class Box { constructor(v) { this.v = v; } get() { return this.v; } wrap() { return "box:" + this.get(); } }\nvar f = function() { return new Box(3).wrap(); };`,
    {})), "box:3");
}

// new on user function constructors
{
  assertEq("new fn ctor basic", rv(await runCode(
    `function Point(x, y) { this.x = x; this.y = y; }\nvar f = function() { const p = new Point(3, 4); return [p.x, p.y]; };`,
    {})), [3, 4]);

  assertEq("new fn ctor prototype methods", rv(await runCode(
    `function P(x) { this.x = x; }\nP.prototype.double = function () { return this.x * 2; };\nvar f = function() { const p = new P(21); return p.double(); };`,
    {})), 42);

  assertEq("new fn ctor instanceof", rv(await runCode(
    `function P() {}\nvar f = function() { return new P() instanceof P; };`,
    {})), true);

  assertEq("new fn ctor returning object wins", rv(await runCode(
    `function P() { return { custom: true }; }\nvar f = function() { const p = new P(); return p.custom === true && typeof p.constructorNow === "undefined"; };`,
    {})), true);

  assertEq("new with member callee", rv(await runCode(
    `const ns = { P: function(x) { this.x = x; } };\nvar f = function() { return new ns.P(8).x; };`,
    {})), 8);

  assertEq("new native ctors still work", rv(await runCode(
    `var f = function() { const m = new Map([["k", 1]]); const st = new Set([1, 2, 2]); const re = new RegExp("a+", "g"); return [m.get("k"), st.size, re instanceof RegExp]; };`,
    {})), [1, 2, true]);
}

// ---------------------------------------------------------------------------
// 3. LeetCode system design problems
// ---------------------------------------------------------------------------

{
  const designMeta = {
    name: "MinStack",
    classname: "MinStack",
    constructor: { params: [] },
    methods: [
      { name: "push", params: [{ type: "integer", name: "val" }], return: { type: "void" } },
      { name: "pop", params: [], return: { type: "void" } },
      { name: "top", params: [], return: { type: "integer" } },
      { name: "getMin", params: [], return: { type: "integer" } },
    ],
    systemdesign: true,
  };
  const r = await runSession({
    code: `class MinStack {
  constructor() { this.st = []; this.mins = []; }
  push(val) {
    this.st.push(val);
    this.mins.push(this.mins.length === 0 ? val : Math.min(val, this.mins[this.mins.length - 1]));
  }
  pop() { this.st.pop(); this.mins.pop(); }
  top() { return this.st[this.st.length - 1]; }
  getMin() { return this.mins[this.mins.length - 1]; }
}`,
    metaData: designMeta,
    testCase: '["MinStack","push","push","push","getMin","pop","top","getMin"]\n[[],[-2],[0],[-3],[],[],[],[]]',
  });
  assertEq("systemdesign MinStack", r.returnValue, [null, null, null, null, -3, null, 0, -2]);

  // design problem implemented with a function constructor + prototype methods
  const r2 = await runSession({
    code: `var MinStack = function() { this.st = []; };
MinStack.prototype.push = function(val) { this.st.push(val); };
MinStack.prototype.pop = function() { this.st.pop(); };
MinStack.prototype.top = function() { return this.st[this.st.length - 1]; };`,
    metaData: {
      classname: "MinStack",
      constructor: { params: [] },
      methods: [
        { name: "push", params: [{ type: "integer", name: "val" }], return: { type: "void" } },
        { name: "pop", params: [], return: { type: "void" } },
        { name: "top", params: [], return: { type: "integer" } },
      ],
      systemdesign: true,
    },
    testCase: '["MinStack","push","push","top","pop","top"]\n[[],[5],[9],[],[],[]]',
  });
  assertEq("systemdesign fn-ctor style", r2.returnValue, [null, null, null, 9, null, 5]);

  // design problem with a ListNode parameter
  const r3 = await runSession({
    code: `class Solution {
  constructor() { this.head = null; }
  /** @param {ListNode} head */
  setHead(head) { this.head = head; }
  values() {
    const out = [];
    let cur = this.head;
    while (cur !== null) { out.push(cur.val); cur = cur.next; }
    return out;
  }
}`,
    metaData: {
      classname: "Solution",
      constructor: { params: [] },
      methods: [
        { name: "setHead", params: [{ type: "ListNode", name: "head" }], return: { type: "void" } },
        { name: "values", params: [], return: { type: "integer[]" } },
      ],
      systemdesign: true,
    },
    testCase: '["Solution","setHead","values"]\n[[],[[1,2,3]],[]]',
  });
  assertEq("systemdesign ListNode param", r3.returnValue, [null, null, [1, 2, 3]]);
}

// ---------------------------------------------------------------------------
// 4. for (let i...) per-iteration bindings
// ---------------------------------------------------------------------------

{
  assertEq("for-let closure per-iteration", rv(await runCode(
    `var f = function() {
  const fs = [];
  for (let i = 0; i < 3; i++) fs.push(() => i);
  return fs.map(g => g());
};`,
    {})), [0, 1, 2]);

  assertEq("for-var closure shared", rv(await runCode(
    `var f = function() {
  const fs = [];
  for (var i = 0; i < 3; i++) fs.push(() => i);
  return fs.map(g => g());
};`,
    {})), [3, 3, 3]);

  assertEq("for-const-of closure", rv(await runCode(
    `var f = function() {
  const fs = [];
  for (const x of [10, 20, 30]) fs.push(() => x);
  return fs.map(g => g());
};`,
    {})), [10, 20, 30]);

  assertEq("for-let destructuring closure", rv(await runCode(
    `var f = function() {
  const pairs = [[1, "a"], [2, "b"]];
  const fs = [];
  for (let [n, s] of pairs) fs.push(() => n + s);
  return fs.map(g => g());
};`,
    {})), ["1a", "2b"]);

  assertEq("for-let update still accumulates", rv(await runCode(
    `var f = function() { let s = 0; for (let i = 0; i < 5; i++) s += i; return s; };`,
    {})), 10);
}

// ---------------------------------------------------------------------------
// 5. try/finally override semantics
// ---------------------------------------------------------------------------

{
  assertEq("finally return overrides try return", rv(await runCode(
    `var f = function() { try { return 1; } finally { return 2; } };`,
    {})), 2);

  assertEq("finally no-return keeps try return", rv(await runCode(
    `var f = function() { let x = 0; try { return 1; } finally { x = 9; } return x; };`,
    {})), 1);

  assertEq("finally throw overrides try return", rv(await runCode(
    `var f = function() {
  try { return 1; } finally { throw new Error("from-finally"); }
};
var g = function() { try { return f(); } catch (e) { return "caught:" + e.message; } };`,
    { metaData: { name: "g", params: [], return: {} } })), "caught:from-finally");

  assertEq("catch return overridden by finally", rv(await runCode(
    `var f = function() {
  try { throw new Error("boom"); } catch (e) { return 1; } finally { return 2; }
};`,
    {})), 2);

  assertEq("finally break overrides", rv(await runCode(
    `var f = function() {
  let out = "";
  for (let i = 0; i < 3; i++) {
    try { out += i; if (i === 1) return "early:" + out; }
    finally { if (i === 1) break; }
  }
  return "after:" + out;
};`,
    {})), "after:01");

  assertEq("throw as signal crosses catch with object value", rv(await runCode(
    `var f = function() {
  try { throw { code: 42, msg: "custom" }; }
  catch (e) { return e.code + ":" + e.msg; }
};`,
    {})), "42:custom");

  assertEq("nested finally ordering", rv(await runCode(
    `var f = function() {
  const log = [];
  try {
    try { log.push("try"); throw new Error("e1"); }
    finally { log.push("inner-finally"); }
  } catch (e) { log.push("catch:" + e.message); }
  finally { log.push("outer-finally"); }
  return log.join(",");
};`,
    {})), "try,inner-finally,catch:e1,outer-finally");

  assertEq("uncaught throw surfaces as error", await (async () => {
    const r = await runSession({
      code: `var f = function() { throw new Error("uncaught-x"); };`,
      metaData: { name: "f", params: [], return: {} },
      testCase: "[]",
    });
    return r.error;
  })(), "uncaught-x");

  assertOk("uncaught non-Error throw surfaces summarized", (async () => {
    const r = await runSession({
      code: `var f = function() { throw { code: 7 }; };`,
      metaData: { name: "f", params: [], return: {} },
      testCase: "[]",
    });
    return typeof r.error === "string" && r.error.includes("7");
  })());
}

// ---------------------------------------------------------------------------
// 6. maxSteps and event-loop yielding
// ---------------------------------------------------------------------------

{
  // 60000-iteration loop must pass with the new default (50M steps)
  assertEq("60000-iteration loop passes", rv(await runCode(
    `var f = function() { let s = 0; for (let i = 0; i < 60000; i++) s += i; return s; };`,
    {})), 60000 * 59999 / 2);

  // 1e6-iteration loop passes
  const t0 = Date.now();
  const r6 = await runCode(
    `var f = function() { let s = 0; for (let i = 0; i < 1000000; i++) { s += i; } return s; };`,
    {});
  const dt = Date.now() - t0;
  assertEq("1e6-iteration loop result", r6.returnValue, 499999500000);
  assertOk(`1e6-iteration loop under 5s (took ${dt}ms)`, dt < 5000, `${dt}ms`);

  // custom maxSteps option still guards
  const rCap = await new Promise((resolve) => {
    const s = new JsSteppingSession({
      code: `var f = function() { let s = 0; while (true) { s += 1; } return s; };`,
      metaData: { name: "f", params: [], return: {} },
      testCase: "[]",
      breakpoints: [],
      maxSteps: 1000,
      onEvent: (ev) => { if (ev.event === "exited") resolve(ev); },
    });
    s.run();
  });
  assertOk("maxSteps option guards infinite loop",
    rCap.error && rCap.error.includes("50000") === false && rCap.error.includes("1000"),
    JSON.stringify(rCap.error));

  // quit works during a long loop (event-loop yielding)
  const rQuit = await new Promise((resolve) => {
    let exited = null;
    const s = new JsSteppingSession({
      code: `var f = function() { let s = 0; for (let i = 0; i < 100000000; i++) { s += i; } return s; };`,
      metaData: { name: "f", params: [], return: {} },
      testCase: "[]",
      breakpoints: [],
      onEvent: (ev) => { if (ev.event === "exited") { exited = ev; resolve(exited); } },
    });
    setTimeout(() => s.sendCommand({ cmd: "quit" }), 50);
    s.run();
  });
  assertOk("quit during long loop", rQuit.error === "Stopped by user", JSON.stringify(rQuit.error));
}

// ---------------------------------------------------------------------------
// 7. Generators
// ---------------------------------------------------------------------------

{
  assertEq("generator next/return/throw protocol", rv(await runCode(
    `function* g() {
  const x = yield 1;
  const y = yield x + 1;
  return y * 10;
}
var f = function() {
  const it = g();
  const a = it.next();
  const b = it.next(5);      // sent value becomes x
  const c = it.next(2);      // sent value becomes y; body returns 20
  return [a.value, a.done, b.value, b.done, c.value, c.done];
};`,
    {})), [1, false, 6, false, 20, true]);

  assertEq("generator after completion", rv(await runCode(
    `function* g() { yield 1; }\nvar f = function() { const it = g(); it.next(); it.next(); const r = it.next(); return r.done; };`,
    {})), true);

  assertEq("infinite generator + for..of + break", rv(await runCode(
    `function* fib() {
  let a = 0, b = 1;
  while (true) { yield a; const t = a + b; a = b; b = t; }
}
var f = function() {
  const out = [];
  for (const x of fib()) { out.push(x); if (out.length >= 8) break; }
  return out;
};`,
    {})), [0, 1, 1, 2, 3, 5, 8, 13]);

  assertEq("yield* delegation", rv(await runCode(
    `function* inner() { yield 1; yield 2; return 3; }
function* outer() { const r = yield* inner(); yield r; yield 4; }
var f = function() { return [...outer()]; };`,
    {})), [1, 2, 3, 4]);

  assertEq("generator spread into array", rv(await runCode(
    `function* g() { yield 1; yield 2; }\nvar f = function() { const a = [...g(), 3]; return a; };`,
    {})), [1, 2, 3]);

  assertEq("generator methods in classes", rv(await runCode(
    `class Range {
  constructor(n) { this.n = n; }
  *up() { for (let i = 0; i < this.n; i++) yield i; }
}
var f = function() { return [...new Range(4).up()]; };`,
    {})), [0, 1, 2, 3]);

  assertEq("generator calling user functions", rv(await runCode(
    `function double(x) { return x * 2; }
function* g() { yield double(1); yield double(double(2)); }
var f = function() { const it = g(); return [it.next().value, it.next().value]; };`,
    {})), [2, 8]);

  assertEq("generator .return() finishes", rv(await runCode(
    `function* g() { yield 1; yield 2; yield 3; }\nvar f = function() { const it = g(); const a = it.next(); const b = it.return(99); const c = it.next(); return [a.value, b.value, b.done, c.done]; };`,
    {})), [1, 99, true, true]);
}

// ---------------------------------------------------------------------------
// 8. switch statements
// ---------------------------------------------------------------------------

{
  assertEq("switch basic", rv(await runCode(
    `var f = function() {
  const r = [];
  const x = 1;
  switch (x) {
    case 1: r.push("one"); break;
    case 2: r.push("two"); break;
    default: r.push("other");
  }
  return r;
};`,
    {})), ["one"]);

  assertEq("switch fallthrough", rv(await runCode(
    `var f = function() {
  const r = [];
  const x = 2;
  switch (x) {
    case 1: r.push("one");
    case 2: r.push("two");
    case 3: r.push("three"); break;
    case 4: r.push("four");
  }
  return r;
};`,
    {})), ["two", "three"]);

  assertEq("switch default in middle with fallthrough", rv(await runCode(
    `var f = function() {
  const r = [];
  const x = 5;
  switch (x) {
    case 1: r.push("one"); break;
    default: r.push("def");
    case 3: r.push("three");
  }
  return r;
};`,
    {})), ["def", "three"]);

  assertEq("switch default chosen when no case matches", rv(await runCode(
    `var f = function() {
  const r = [];
  switch ("z") {
    case "a": r.push("a"); break;
    default: r.push("d");
  }
  return r;
};`,
    {})), ["d"]);

  assertEq("switch no match no default", rv(await runCode(
    `var f = function() {
  const r = ["kept"];
  switch (9) { case 1: r.push("x"); }
  return r;
};`,
    {})), ["kept"]);

  assertEq("switch strict equality", rv(await runCode(
    `var f = function() {
  const r = [];
  switch ("1") {
    case 1: r.push("num"); break;
    case "1": r.push("str"); break;
  }
  return r;
};`,
    {})), ["str"]);

  assertEq("switch single lexical scope for let/const", rv(await runCode(
    `var f = function() {
  let out = "";
  switch (1) {
    case 1: let v = "hello"; out += v;
    case 2: out += v.length; break;
  }
  return out;
};`,
    {})), "hello5");

  assertEq("switch continue targets enclosing loop", rv(await runCode(
    `var f = function() {
  const r = [];
  for (let i = 0; i < 5; i++) {
    switch (i % 2) {
      case 0: continue;
      case 1: r.push(i); break;
    }
    r.push("after" + i);
  }
  return r;
};`,
    {})), [1, "after1", 3, "after3"]);

  assertEq("labeled break through switch in loop", rv(await runCode(
    `var f = function() {
  const r = [];
  outer: for (let i = 0; i < 3; i++) {
    switch (i) {
      case 0: r.push("zero"); break;
      case 1: r.push("one"); break outer;
      default: r.push("def");
    }
    r.push("end" + i);
  }
  return r;
};`,
    {})), ["zero", "end0", "one"]);

  assertEq("nested switch", rv(await runCode(
    `var f = function() {
  let cat = "";
  switch (1) {
    case 1:
      switch ("b") { case "a": cat = "A"; break; case "b": cat = "B"; break; }
      break;
    default: cat = "none";
  }
  return cat;
};`,
    {})), "B");

  assertEq("switch default first clause", rv(await runCode(
    `var f = function() {
  const r = [];
  switch (3) {
    default: r.push("d"); break;
    case 3: r.push("3"); break;
  }
  return r;
};`,
    {})), ["3"]);

  assertEq("switch empty clauses stack", rv(await runCode(
    `var f = function() {
  const r = [];
  switch (2) {
    case 1:
    case 2: r.push("hit"); break;
    default:
  }
  return r;
};`,
    {})), ["hit"]);

  assertEq("switch case tests evaluated in order only until match", rv(await runCode(
    `var f = function() {
  const calls = [];
  const t = (v) => { calls.push(v); return v; };
  const r = [];
  switch (2) {
    case t(1): r.push("one"); break;
    case t(2): r.push("two"); break;
    case t(3): r.push("three"); break;
  }
  return [r.join(","), calls.join(",")];
};`,
    {})), ["two", "1,2"]);

  assertEq("switch discriminant expression & case side effects run once", rv(await runCode(
    `var f = function() {
  const r = [];
  switch (1 + 1) {
    case 2: r.push("two"); break;
    default: r.push("d");
  }
  return r;
};`,
    {})), ["two"]);

  // breakpoint inside a case body
  {
    let stops = [];
    const code = [
      "var f = function(x) {",
      "  const r = [];",
      "  switch (x) {",
      "    case 1:",
      "      r.push('one');",
      "      break;",
      "    default:",
      "      r.push('d');",
      "  }",
      "  return r;",
      "};",
    ].join("\n");
    const r = await new Promise((resolve) => {
      const s = new JsSteppingSession({
        code,
        metaData: { name: "f", params: [{ name: "x", type: "integer" }], return: { type: "string[]" } },
        testCase: "1",
        breakpoints: [5],
        onEvent: (ev) => {
          if (ev.event === "stopped") {
            stops.push(ev);
            queueMicrotask(() => s.sendCommand({ cmd: "continue" }));
          }
          if (ev.event === "exited") resolve(ev);
        },
      });
      s.run();
    });
    assertOk("breakpoint in case body", stops.length === 1 && stops[0].line === 5,
      JSON.stringify(stops.map((x) => x.line)));
    assertEq("switch result after breakpoint", r.returnValue, ["one"]);
  }

  // native parity for a state-machine style switch
  {
    const native = (() => {
      const parse = (s) => {
        let depth = 0, maxD = 0, mode = "base";
        for (const ch of s) {
          switch (mode) {
            case "base":
              if (ch === "(") { depth++; maxD = Math.max(maxD, depth); }
              else if (ch === "[") mode = "bracket";
              break;
            case "bracket":
              if (ch === "]") mode = "base";
              break;
          }
        }
        return [maxD, mode];
      };
      return parse("(())[]");
    })();
    const interp = rv(await runCode(
      `var f = function(s) {
  let depth = 0, maxD = 0, mode = "base";
  for (const ch of s) {
    switch (mode) {
      case "base":
        if (ch === "(") { depth++; maxD = Math.max(maxD, depth); }
        else if (ch === "[") mode = "bracket";
        break;
      case "bracket":
        if (ch === "]") mode = "base";
        break;
    }
  }
  return [maxD, mode];
};`,
      { metaData: { name: "f", params: [{ name: "s", type: "string" }], return: {} }, testCase: '"(())[]"' }));
    assertEq("switch native parity (state machine)", interp, JSON.parse(JSON.stringify(native)));
  }
}

// ---------------------------------------------------------------------------
// 9. async/await clear errors
// ---------------------------------------------------------------------------

{
  const expectErr = async (name, code, needle = "async/await is not supported") => {
    const r = await runSession({
      code,
      metaData: { name: "f", params: [], return: {} },
      testCase: "[]",
    });
    assertOk(name, typeof r.error === "string" && r.error.includes(needle),
      JSON.stringify(r.error));
  };
  await expectErr("async function decl error",
    `async function helper(x) { return x; }\nvar f = function() { return 1; };`);
  await expectErr("async function expression error",
    `var f = function() { const h = async function(x) { return x; }; return 1; };`);
  await expectErr("async arrow (params paren) error",
    `var f = function() { const h = async (x) => x + 1; return 1; };`);
  await expectErr("async arrow (single ident) error",
    `var f = function() { const h = async x => x + 1; return 1; };`);
  await expectErr("await expression error",
    `var f = function() { const v = await p(); return v; };`);
  await expectErr("await statement error",
    `var f = function() { await p(); return 1; };`);
  // `async` used as an ordinary identifier stays legal
  assertEq("async as plain identifier ok", rv(await runCode(
    `var f = function() { const async = 1; return async; };`,
    {})), 1);
}

// ---------------------------------------------------------------------------
// Regressions
// ---------------------------------------------------------------------------

{
  // closures
  assertEq("closures counter", rv(await runCode(
    `var f = function() {
  let n = 0;
  const inc = () => ++n;
  const get = () => n;
  inc(); inc();
  return [inc(), get()];
};`,
    {})), [3, 3]);

  // recursion
  assertEq("recursion fib", rv(await runCode(
    `var f = function(n) { if (n <= 1) return n; return f(n - 1) + f(n - 2); };`,
    { metaData: { name: "f", params: [{ name: "n", type: "integer" }], return: { type: "integer" } }, testCase: "15" })),
    610);

  assertEq("recursion depth 2000", rv(await runCode(
    `var f = function(n) { if (n === 0) return 0; return 1 + f(n - 1); };`,
    { metaData: { name: "f", params: [{ name: "n", type: "integer" }], return: { type: "integer" } }, testCase: "2000" })),
    2000);

  // destructuring
  assertEq("destructuring var decls", rv(await runCode(
    `var f = function() {
  const [a, [b, c]] = [1, [2, 3]];
  const { x, y: yy, ...restObj } = { x: 4, y: 5, z: 6, w: 7 };
  const [, second = "def"] = ["first"];
  return [a, b, c, x, yy, restObj.z, restObj.w, second];
};`,
    {})), [1, 2, 3, 4, 5, 6, 7, "def"]);

  assertEq("destructuring assignment swap", rv(await runCode(
    `var f = function() { let a = 1, b = 2; [a, b] = [b, a]; return [a, b]; };`,
    {})), [2, 1]);

  assertEq("destructuring params with defaults", rv(await runCode(
    `var f = function({ a, b = 10 }) { return a + b; };`,
    { metaData: { name: "f", params: [{ name: "o", type: "" }], return: { type: "integer" } }, testCase: '{"a": 5}' })),
    15);

  // spread
  assertEq("spread call/array/object", rv(await runCode(
    `var f = function() {
  const base = { a: 1, b: 2 };
  const merged = { ...base, b: 20, c: 30 };
  const arr = [0, ...[1, 2], 3, ...(true ? [4] : [])];
  return [merged.a, merged.b, merged.c, arr.join(","), Math.max(...arr)];
};`,
    {})), [1, 20, 30, "0,1,2,3,4", 4]);

  assertEq("spread strings & rest", rv(await runCode(
    `var f = function() { const chars = [..."abc"]; const [h, ...t] = chars; return [h, t.join(""), ..."xy"].join(""); };`,
    {})), "abcxy");

  // Map/Set
  assertEq("Map operations", rv(await runCode(
    `var f = function() {
  const m = new Map();
  m.set(1, "one"); m.set(2, "two");
  const has2 = m.has(2);
  m.delete(1);
  const size = m.size;
  const keys = [...m.keys()];
  return [has2, size, keys.join(","), m.get(2)];
};`,
    {})), [true, 1, "2", "two"]);

  assertEq("Set operations", rv(await runCode(
    `var f = function() {
  const st = new Set([1, 2, 2, 3]);
  st.add(4); st.delete(1);
  const arr = [...st];
  return [st.size, st.has(3), arr.join(",")];
};`,
    {})), [3, true, "2,3,4"]);

  assertEq("Map/Set iteration in for..of", rv(await runCode(
    `var f = function() {
  const m = new Map([["a", 1], ["b", 2]]);
  let acc = "";
  for (const [k, v] of m) acc += k + v;
  const st = new Set([5, 6]);
  let s = 0;
  for (const v of st) s += v;
  return [acc, s];
};`,
    {})), ["a1b2", 11]);

  // labeled break / continue
  assertEq("labeled break", rv(await runCode(
    `var f = function() {
  let c = 0;
  outer: for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 5; j++) {
      if (j === 2) break outer;
      c++;
    }
  }
  return c;
};`,
    {})), 2);

  assertEq("labeled continue", rv(await runCode(
    `var f = function() {
  let c = 0;
  outer: for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      if (j === 1) continue outer;
      c += 10;
    }
  }
  return c;
};`,
    {})), 30);

  assertEq("labeled block break", rv(await runCode(
    `var f = function() {
  let x = 0;
  blk: { x = 1; break blk; x = 2; }
  return x;
};`,
    {})), 1);

  // optional chaining
  assertEq("optional chaining", rv(await runCode(
    `var f = function() {
  const obj = { a: { b: { c: 1 } }, fn: () => "called" };
  return [
    obj?.a?.b?.c,
    obj?.x?.y ?? "missing",
    obj?.fn?.(),
    obj?.missing?.(),
    null?.anything,
    obj.a?.["b"]?.c
  ].join("|");
};`,
    {})), "1|missing|called|||1");

  // typeof / in / delete / ternary / template / comma
  assertEq("misc operators", rv(await runCode(
    `var f = function() {
  const o = { k: 1 };
  delete o.k;
  const s = \`v=\${1 + 2} and \${"x"}\`;
  return [typeof o.k, "k" in o, typeof "s", 1 ? "t" : "f", (1, 2, 3), s].join("|");
};`,
    {})), "undefined|false|string|t|3|v=3 and x");

  // TreeNode problem: inorder traversal
  {
    const r = await runCode(
      `var f = function(root) {
  const out = [];
  const walk = (node) => {
    if (node === null) return;
    walk(node.left);
    out.push(node.val);
    walk(node.right);
  };
  walk(root);
  return out;
};`,
      { metaData: { name: "f", params: [{ name: "root", type: "TreeNode" }], return: { type: "integer[]" } }, testCase: "[1,null,2,3]" });
    assertEq("TreeNode inorder", r.returnValue, [1, 3, 2]);
  }

  // ListNode problem: reverse list, return serialized list
  {
    const r = await runCode(
      `var f = function(head) {
  let prev = null;
  let cur = head;
  while (cur !== null) {
    const nxt = cur.next;
    cur.next = prev;
    prev = cur;
    cur = nxt;
  }
  return prev;
};`,
      { metaData: { name: "f", params: [{ name: "head", type: "ListNode" }], return: { type: "ListNode" } }, testCase: "[1,2,3,4,5]" });
    assertEq("ListNode reverse", r.returnValue, [5, 4, 3, 2, 1]);
  }

  // TreeNode returned from interpreter code constructing its own tree
  {
    const r = await runCode(
      `var f = function(x) { return new TreeNode(x, new TreeNode(x + 1), null); };`,
      { metaData: { name: "f", params: [{ name: "x", type: "integer" }], return: { type: "TreeNode" } }, testCase: "1" });
    assertEq("TreeNode constructed & serialized", r.returnValue, [1, 2]);
  }

  // console.log capture
  {
    const r = await runCode(
      `var f = function(a) { console.log("start", a); const m = a.map(x => x * 2); console.log("end", m); return m; };`,
      { metaData: { name: "f", params: [{ name: "a", type: "integer[]" }], return: { type: "integer[]" } }, testCase: "[1,2]" });
    assertOk("console.log captured in stdout", r.stdout.includes("start [1,2]") && r.stdout.includes("end [2,4]"),
      JSON.stringify(r.stdout));
  }

  // while/do-while/break/continue semantics
  assertEq("loops and breaks", rv(await runCode(
    `var f = function() {
  let out = [];
  let i = 0;
  while (true) { i++; if (i > 3) break; if (i === 2) continue; out.push(i); }
  let j = 10;
  do { out.push(j); j--; } while (j > 8);
  return out.join(",");
};`,
    {})), "1,3,10,9");

  // fn.call/apply/bind on user functions
  assertEq("call/apply/bind user fns", rv(await runCode(
    `var f = function() {
  function who(greet) { return greet + " " + this.name; }
  const o = { name: "A" };
  const bound = who.bind(o, "hi");
  return [who.call(o, "hey"), who.apply(o, ["yo"]), bound()];
};`,
    {})), ["hey A", "yo A", "hi A"]);

  // Error classes / instanceof native
  assertEq("native error handling", rv(await runCode(
    `var f = function() {
  try { null.x; } catch (e) { return (e instanceof TypeError) + ":" + (e instanceof Error); }
};`,
    {})), "true:true");

  // getters via object literals
  assertEq("object literal get/set/method", rv(await runCode(
    `var f = function() {
  const o = {
    _v: 2,
    get twice() { return this._v * 2; },
    set v(x) { this._v = x; },
    inc() { this._v += 1; return this._v; },
    ["comp" + "uted"]: 9
  };
  o.v = 10;
  const r = [o.twice, o.inc(), o.computed];
  return r;
};`,
    {})), [20, 11, 9]);

  // eval command at pause point
  {
    const r = await new Promise((resolve) => {
      let evals = [];
      const s = new JsSteppingSession({
        code: `var f = function(a) {\n  let s = 0;\n  for (const x of a) { s += x; }\n  return s;\n};`,
        metaData: { name: "f", params: [{ name: "a", type: "integer[]" }], return: { type: "integer" } },
        testCase: "[1,2,3]",
        breakpoints: [4],
        onEvent: (ev) => {
          if (ev.event === "stopped") {
            queueMicrotask(() => {
              s.sendCommand({ cmd: "eval", expr: "s * 100" });
              s.sendCommand({ cmd: "continue" });
            });
          }
          if (ev.event === "evalResult") evals.push(ev);
          if (ev.event === "exited") resolve({ ev, evals });
        },
      });
      s.run();
    });
    assertOk("eval at breakpoint", r.evals.length > 0 && r.evals.every((e) => !e.error) && r.evals.some((e) => e.result?.k === "int" || e.result?.k === "float"),
      JSON.stringify(r.evals));
  }
}

// ---------------------------------------------------------------------------
// Compare against real node execution for a sample of pure functions
// ---------------------------------------------------------------------------

{
  // Run the same solution natively in node and compare (allowed here: tests
  // run in plain node, not under MV3 CSP).
  function nativeEval(fnSrc, args) {
    const fn = new Function(`return (${fnSrc});`)();
    return fn(...args);
  }
  const cases = [
    { src: `function(nums) { return nums.map(x => x * 2).filter(x => x > 2).reduce((a, b) => a + b, 0); }`, args: [[1, 2, 3]] },
    { src: `function(nums) { return nums.slice().sort((a, b) => b - a); }`, args: [[5, 1, 4, 2, 3]] },
    { src: `function(n) { let s = 0; for (let i = 0; i < n; i++) s += i * i; return s; }`, args: [1000] },
  ];
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const native = nativeEval(c.src, c.args);
    const interp = rv(await runCode(`var f = ${c.src};`, {
      metaData: { name: "f", params: c.args.map(() => ({ name: "a", type: "" })), return: {} },
      testCase: JSON.stringify(c.args.length === 1 ? c.args[0] : [c.args]),
    }));
    assertEq(`native-parity case ${i}`, interp, JSON.parse(JSON.stringify(native ?? null)));
  }
}

console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails > 0 ? 1 : 0);
