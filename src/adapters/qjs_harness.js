// SPDX-License-Identifier: Apache-2.0
// Builds lc-harness.js and lc-solution.js payloads for QuickJS-ng debugger.
import { stripTypeScriptTypes } from "./ts_strip.js";
import { buildCallPlan } from "../protocol/problem_spec.js";
import { createLcRuntime } from "../protocol/lc_runtime.js";
import { installLeetCodeJsLibs } from "../protocol/js_lc_libs.js";

const MAX_TREE_NODES = 64;
const MAX_LIST_NODES = 64;
const MAX_DEPTH = 3;
const MAX_ITEMS = 32;
const MAX_STR = 256;

const SERIALIZER_AND_BRIDGE = `
globalThis.__lcStdoutBuf = [];
globalThis.__lcRefTable = [null];
globalThis.__lcFinalEvent = null;

function __lcFmtArg(a) {
  if (typeof a === "string") return a;
  if (a === null) return "null";
  if (a === undefined) return "undefined";
  try { return JSON.stringify(a); } catch { return String(a); }
}

globalThis.console = {
  log: (...args) => { globalThis.__lcStdoutBuf.push(args.map(__lcFmtArg).join(" ") + "\\n"); },
  warn: (...args) => { globalThis.__lcStdoutBuf.push(args.map(__lcFmtArg).join(" ") + "\\n"); },
  error: (...args) => { globalThis.__lcStdoutBuf.push(args.map(__lcFmtArg).join(" ") + "\\n"); },
  info: (...args) => { globalThis.__lcStdoutBuf.push(args.map(__lcFmtArg).join(" ") + "\\n"); },
};

function __lcDrainStdout() {
  if (!globalThis.__lcStdoutBuf.length) return "";
  const s = globalThis.__lcStdoutBuf.join("");
  globalThis.__lcStdoutBuf.length = 0;
  return s;
}

function __lcSerialize(val, start = 0, maxItemsOverride) {
  const MAX_DEPTH = ${MAX_DEPTH}, MAX_ITEMS = maxItemsOverride || ${MAX_ITEMS};
  const MAX_TREE = ${MAX_TREE_NODES}, MAX_LIST = ${MAX_LIST_NODES};
  const TC = globalThis.__lcTreeNodeCls, LC = globalThis.__lcListNodeCls;
  function allocRef(obj) {
    globalThis.__lcRefTable.push(obj);
    return globalThis.__lcRefTable.length - 1;
  }
  function withRef(d, obj, trunc) {
    if (trunc) d.ref = allocRef(obj);
    return d;
  }
  function primNum(n) {
    if (Number.isNaN(n)) return { k: "float", v: "NaN" };
    if (n === Infinity) return { k: "float", v: "Inf" };
    if (n === -Infinity) return { k: "float", v: "-Inf" };
    if (Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) return { k: "int", v: String(n) };
    return { k: "float", v: n };
  }
  function tree(node) {
    const out = []; const q = [node]; const seen = new Set();
    let head = 0, count = 0;
    while (head < q.length && count < MAX_TREE) {
      const cur = q[head++];
      if (cur == null) { out.push(null); continue; }
      if (seen.has(cur)) { out.push({ k: "raw", text: "<cycle>" }); continue; }
      seen.add(cur); out.push(ser(cur.val, 0, new Set(), 0)); count++;
      q.push(cur.left ?? null); q.push(cur.right ?? null);
    }
    while (out.length > 0 && out[out.length - 1] === null) out.pop();
    return out;
  }
  function list(node) {
    const out = []; const seen = new Map(); let cur = node; let cycleTo;
    while (cur != null && out.length < MAX_LIST) {
      if (seen.has(cur)) { cycleTo = seen.get(cur); break; }
      seen.set(cur, out.length); out.push(ser(cur.val, 0, new Set(), 0)); cur = cur.next ?? null;
    }
    return { nodes: out, cycleTo };
  }
  function ser(v, depth, seen, off) {
    if (v === null) return { k: "null" };
    if (v === undefined) return { k: "null", t: "undefined" };
    const t = typeof v;
    if (t === "boolean") return { k: "bool", v };
    if (t === "number") return primNum(v);
    if (t === "bigint") return { k: "int", v: v.toString(), t: "bigint" };
    if (t === "string") {
      if (v.length > ${MAX_STR}) return { k: "str", v: v.slice(0, ${MAX_STR}), len: v.length, trunc: true };
      return { k: "str", v };
    }
    if (t === "function") return { k: "fn", name: v.name || "anonymous" };
    if (t === "symbol") return { k: "raw", t: "symbol", text: v.toString() };
    if (TC && v instanceof TC) return { k: "tree", val: ser(v.val, depth + 1, seen, 0), nodes: tree(v) };
    if (LC && v instanceof LC) {
      const li = list(v);
      const out = { k: "list", val: ser(v.val, depth + 1, seen, 0), nodes: li.nodes };
      if (li.cycleTo !== undefined) out.cycleTo = li.cycleTo;
      return out;
    }
    if (seen.has(v)) return { k: "raw", text: "<cycle>" };
    if (ArrayBuffer.isView(v)) {
      const n = v.length, end = Math.min(n, off + MAX_ITEMS), items = [];
      if (depth < MAX_DEPTH) for (let i = off; i < end; i++) items.push(primNum(Number(v[i])));
      return withRef({ k: "seq", t: v.constructor?.name || "TypedArray", len: n, items }, v, depth >= MAX_DEPTH || end < n);
    }
    if (Array.isArray(v)) {
      if (depth >= MAX_DEPTH) return withRef({ k: "seq", len: v.length, items: [] }, v, v.length > 0);
      seen.add(v);
      try {
        const end = Math.min(v.length, off + MAX_ITEMS), items = [];
        for (let i = off; i < end; i++) items.push(ser(v[i], depth + 1, seen, 0));
        return withRef({ k: "seq", len: v.length, items }, v, end < v.length);
      } finally { seen.delete(v); }
    }
    if (v instanceof Map) {
      if (depth >= MAX_DEPTH) return withRef({ k: "map", t: "Map", len: v.size, entries: [] }, v, v.size > 0);
      seen.add(v);
      try {
        const entries = []; let idx = 0;
        for (const [mk, mv] of v.entries()) {
          if (idx >= off && entries.length < MAX_ITEMS) entries.push([ser(mk, depth + 1, seen, 0), ser(mv, depth + 1, seen, 0)]);
          idx++;
        }
        return withRef({ k: "map", t: "Map", len: v.size, entries }, v, off + entries.length < v.size);
      } finally { seen.delete(v); }
    }
    if (v instanceof Set) {
      if (depth >= MAX_DEPTH) return withRef({ k: "set", t: "Set", len: v.size, items: [] }, v, v.size > 0);
      seen.add(v);
      try {
        const items = []; let idx = 0;
        for (const sv of v.values()) {
          if (idx >= off && items.length < MAX_ITEMS) items.push(ser(sv, depth + 1, seen, 0));
          idx++;
        }
        return withRef({ k: "set", t: "Set", len: v.size, items }, v, off + items.length < v.size);
      } finally { seen.delete(v); }
    }
    if (t === "object") {
      const ctor = v.constructor && v.constructor.name ? v.constructor.name : "Object";
      const keys = Object.keys(v);
      if (depth >= MAX_DEPTH) return withRef({ k: "struct", t: ctor, fields: [] }, v, keys.length > 0);
      seen.add(v);
      try {
        const end = Math.min(keys.length, off + MAX_ITEMS), fields = [];
        for (let i = off; i < end; i++) {
          const key = keys[i];
          const prop = Object.getOwnPropertyDescriptor(v, key);
          fields.push([key, prop && "value" in prop ? ser(prop.value, depth + 1, seen, 0) : { k: "raw", text: "<accessor>" }]);
        }
        return withRef({ k: "struct", t: ctor, fields }, v, end < keys.length);
      } finally { seen.delete(v); }
    }
    return { k: "raw", text: String(v) };
  }
  return ser(val, 0, new Set(), start);
}

globalThis.__lcEmitStopped = function(line, col, func, rawStack, rawLocals) {
  globalThis.__lcRefTable = [null];
  const locals = {};
  if (rawLocals && typeof rawLocals === "object") {
    for (const k of Object.keys(rawLocals)) {
      if (k.startsWith("__lc")) continue;
      try {
        locals[k] = __lcSerialize(rawLocals[k]);
      } catch {
        locals[k] = { k: "raw", text: "<unavailable>" };
      }
    }
  }
  const stack = (rawStack || [])
    .filter((f) => f && f.file === "lc-solution.js")
    .map((f) => ({ func: f.func || "<anonymous>", line: f.line }));
  return {
    event: "stopped",
    line,
    col,
    function: func || "<anonymous>",
    stack,
    locals,
    stdout: __lcDrainStdout(),
  };
};

globalThis.__lcEmitEval = function(rawLocals, expr, reqId) {
  try {
    const keys = Object.keys(rawLocals || {}).filter((k) => !k.startsWith("__lc") && /^[A-Za-z_$][\\w$]*$/.test(k));
    const vals = keys.map((k) => rawLocals[k]);
    const fn = new Function(...keys, "return (" + expr + ");");
    const val = fn(...vals);
    return { event: "evalResult", reqId, result: __lcSerialize(val), error: null, stdout: __lcDrainStdout() };
  } catch (err) {
    return { event: "evalResult", reqId, result: null, error: (err && err.message) || String(err), stdout: __lcDrainStdout() };
  }
};

globalThis.__lcEmitExpand = function(ref, start, count, reqId) {
  const obj = globalThis.__lcRefTable[ref];
  if (!obj) return { event: "expandResult", reqId, value: null, error: "Invalid reference" };
  try {
    return { event: "expandResult", reqId, value: __lcSerialize(obj, start || 0, count || ${MAX_ITEMS}), error: null };
  } catch (err) {
    return { event: "expandResult", reqId, value: null, error: String(err) };
  }
};

globalThis.__lcEmitError = function(err, crashLine, crashFunc, rawLocals) {
  const msg = (err && err.message) ? err.message : String(err);
  const stack = (err && err.stack) ? String(err.stack) : "";
  const m = stack.match(/lc-solution\\.js:(\\d+)/);
  const line = (typeof crashLine === "number" && crashLine >= 1) ? crashLine : (m ? Number(m[1]) : null);
  const full = m ? msg + " (line " + m[1] + ")" : msg;
  const ev = { event: "exited", returnValue: null, stdout: __lcDrainStdout(), error: full };
  if (line != null) ev.line = line;
  if (typeof crashFunc === "string" && crashFunc) ev.function = crashFunc;
  if (rawLocals && typeof rawLocals === "object") {
    globalThis.__lcRefTable = [null];
    const locals = {};
    for (const k of Object.keys(rawLocals)) {
      if (k.startsWith("__lc")) continue;
      try {
        locals[k] = __lcSerialize(rawLocals[k]);
      } catch {
        locals[k] = { k: "raw", text: "<unavailable>" };
      }
    }
    ev.locals = locals;
  }
  globalThis.__lcFinalEvent = ev;
  return ev;
};

globalThis.__lcEmitAborted = function() {
  return { event: "exited", returnValue: null, stdout: __lcDrainStdout(), error: "Stopped by user" };
};

globalThis.__lcInvokeAndFinish = function() {
  const res = globalThis.__lcRunSolution();
  if (res && typeof res.then === "function") {
    res.then(
      (v) => { globalThis.__lcFinalEvent = { event: "exited", returnValue: v === undefined ? null : v, stdout: __lcDrainStdout(), error: null }; },
      (e) => { globalThis.__lcEmitError(e); }
    );
  } else {
    globalThis.__lcFinalEvent = { event: "exited", returnValue: res === undefined ? null : res, stdout: __lcDrainStdout(), error: null };
  }
};

globalThis.__lcFlushFinal = function(crashLine, crashFunc, rawLocals) {
  const ev = globalThis.__lcFinalEvent || { event: "exited", returnValue: null, stdout: "", error: "Solution promise did not settle" };
  try {
    const json = JSON.stringify(ev.returnValue, (_, value) => typeof value === "bigint" ? value.toString() : value);
    ev.returnValue = json === undefined ? null : JSON.parse(json);
  } catch (err) {
    ev.returnValue = null;
    ev.error = "Cannot serialize return value: " + String(err);
  }
  if (ev.error) {
    if (ev.line == null && typeof crashLine === "number" && crashLine >= 1) ev.line = crashLine;
    if (!ev.function && typeof crashFunc === "string" && crashFunc) ev.function = crashFunc;
    if (!ev.locals && rawLocals && typeof rawLocals === "object") {
      globalThis.__lcRefTable = [null];
      const locals = {};
      for (const k of Object.keys(rawLocals)) {
        if (k.startsWith("__lc")) continue;
        try {
          locals[k] = __lcSerialize(rawLocals[k]);
        } catch {
          locals[k] = { k: "raw", text: "<unavailable>" };
        }
      }
      ev.locals = locals;
    }
  }
  ev.stdout = (ev.stdout || "") + __lcDrainStdout();
  globalThis.__lcFinalEvent = null;
  return ev;
};
`;

function captureEpilogue(src) {
  const names = new Set();
  const res = [
    /(?:^|\n)\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g,
    /(?:^|\n)\s*class\s+([A-Za-z_$][\w$]*)/g,
    /(?:^|\n)\s*(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/g,
  ];
  for (const re of res) for (const m of src.matchAll(re)) names.add(m[1]);
  const declared = Array.from(names);
  return declared.length
    ? `\n;globalThis.__lcUserFuncs = { ${declared.map((n) => `${n}: (typeof ${n} !== "undefined" ? ${n} : undefined)`).join(", ")} };\n`
    : "\n;globalThis.__lcUserFuncs = {};\n";
}

export function buildQjsStartPayload(cmdObj, { isTypeScript = false } = {}) {
  let userSrc = String(cmdObj.code || "");
  if (isTypeScript) userSrc = stripTypeScriptTypes(userSrc);
  userSrc = userSrc.replace(/\r\n?/g, "\n");
  if (!userSrc.endsWith("\n")) userSrc += "\n";

  const plan = cmdObj.plan || buildCallPlan(cmdObj.metaData || {}, cmdObj.testCase || "");
  const planJson = JSON.stringify(plan);

  const harnessSource = `
${SERIALIZER_AND_BRIDGE}
(${installLeetCodeJsLibs.toString()})(globalThis);
{
  const plan = ${planJson};
  const __TreeNode = class TreeNode { constructor(val = 0, left = null, right = null) { this.val = val; this.left = left; this.right = right; } };
  const __ListNode = class ListNode { constructor(val = 0, next = null) { this.val = val; this.next = next; } };
  globalThis.__lcTreeNodeCls = __TreeNode;
  globalThis.__lcListNodeCls = __ListNode;
  globalThis.TreeNode = __TreeNode;
  globalThis.ListNode = __ListNode;
  const __rt = (${createLcRuntime.toString()})({ TreeNode: __TreeNode, ListNode: __ListNode });
  if (plan.nodeShape) {
    globalThis._Node = __rt.nodeClass(plan.nodeShape);
    globalThis.Node = globalThis._Node;
  }
  const __lookup = (name) => {
    const funcs = globalThis.__lcUserFuncs || {};
    if (name && typeof funcs[name] === "function") return funcs[name];
    if (name && typeof globalThis[name] === "function") return globalThis[name];
    return null;
  };
  globalThis.__lcRunSolution = () => __rt.runPlan(plan, {
    callEntry: (name, args) => {
      let fn = __lookup(name);
      if (!fn) {
        const funcs = globalThis.__lcUserFuncs || {};
        for (const k of Object.keys(funcs)) {
          if (typeof funcs[k] === "function") { fn = funcs[k]; break; }
        }
      }
      if (typeof fn !== "function") {
        throw new Error(name ? "Function '" + name + "' not found in code." : "No user function found to execute.");
      }
      return fn(...args);
    },
    construct: (className, args) => {
      const Cls = __lookup(className);
      if (typeof Cls !== "function") throw new Error("Class '" + className + "' not found in code.");
      return new Cls(...args);
    },
    callMethod: (inst, name, args) => {
      const fn = inst && inst[name];
      if (typeof fn !== "function") throw new TypeError(name + " is not a function");
      return fn.apply(inst, args);
    },
  });
}
`;

  return {
    cmd: "start",
    harnessSource,
    userSource: userSrc + captureEpilogue(userSrc),
    breakpoints: Array.isArray(cmdObj.breakpoints) ? cmdObj.breakpoints : [],
  };
}
