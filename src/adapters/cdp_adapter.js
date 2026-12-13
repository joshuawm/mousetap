// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
// CdpJsAdapter — debugs JS/TS via Chrome's native V8 debugger through the
// chrome.debugger API (CDP) instead of the pure-JS interpreter.
//
// Layout of compiled scripts:
//   1. lc-solution.js  = the user's code ONLY (line 1..N == editor gutter 1:1)
//   2. lc-harness.js   = testCase parsing (TreeNode/ListNode/system-design) +
//                        entry-call logic; defines globalThis.__lcRunSolution
//   3. runner          = Runtime.evaluate that calls __lcRunSolution and
//                        awaits the result (awaitPromise), so async solutions
//                        and uncaught-exception line numbers both work.
// Breakpoints use Debugger.setBreakpointByUrl on lc-solution.js. Pauses whose
// top frame is NOT lc-solution.js (harness/runner lines) are auto-stepped out
// of / resumed so the user never sees harness lines.
//
// stdout: Runtime.consoleAPICalled (console.log/warn/error) buffered and
// flushed with stopped/exited events, matching BrowserJsAdapter.
//
// Value shapes come from a serializer injected via Runtime.callFunctionOn per
// scope object (returnByValue) — same shapes as js_stepper.js's summarizeValue:
//   {"$type":"TreeNode", val, tree:[...]} / {"$type":"ListNode", val, list:[...]}
// arrays, Maps -> object, Sets -> array, cycle markers, depth/size caps.

import { stripTypeScriptTypes } from "./ts_strip.js";
import { buildCallPlan } from "../protocol/problem_spec.js";
import { createLcRuntime } from "../protocol/lc_runtime.js";
import { installLeetCodeJsLibs } from "../protocol/js_lc_libs.js";

const SOLUTION_URL = "lc-solution.js";
const HARNESS_URL = "lc-harness.js";
const RUNNER_URL = "lc-runner.js";
const MAX_TREE_NODES = 64;
const MAX_LIST_NODES = 64;
const MAX_DEPTH = 3;
const MAX_ITEMS = 32;
const MAX_STR = 256;

// Serializer source injected into the debuggee (declares __lcSerialize).
const SERIALIZER_SOURCE = `
function __lcSerialize(val, start = 0, maxItemsOverride) {
  const MAX_DEPTH = ${MAX_DEPTH}, MAX_ITEMS = maxItemsOverride || ${MAX_ITEMS};
  const MAX_TREE = ${MAX_TREE_NODES}, MAX_LIST = ${MAX_LIST_NODES};
  const TC = globalThis.__lcTreeNodeCls, LC = globalThis.__lcListNodeCls;
  if (!Array.isArray(globalThis.__lcRefTable)) globalThis.__lcRefTable = [null];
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
      const n = v.length;
      const end = Math.min(n, off + MAX_ITEMS);
      const items = [];
      if (depth < MAX_DEPTH) {
        for (let i = off; i < end; i++) items.push(primNum(Number(v[i])));
      }
      return withRef({ k: "seq", t: v.constructor?.name || "TypedArray", len: n, items }, v, depth >= MAX_DEPTH || end < n);
    }
    if (Array.isArray(v)) {
      if (depth >= MAX_DEPTH) return withRef({ k: "seq", len: v.length, items: [] }, v, v.length > 0);
      seen.add(v);
      try {
        const end = Math.min(v.length, off + MAX_ITEMS);
        const items = [];
        for (let i = off; i < end; i++) items.push(ser(v[i], depth + 1, seen, 0));
        return withRef({ k: "seq", len: v.length, items }, v, end < v.length);
      } finally { seen.delete(v); }
    }
    if (v instanceof Map) {
      if (depth >= MAX_DEPTH) return withRef({ k: "map", t: "Map", len: v.size, entries: [] }, v, v.size > 0);
      seen.add(v);
      try {
        const entries = []; let i = 0; const end = off + MAX_ITEMS;
        for (const [mk, mv] of v.entries()) {
          if (i >= end) break;
          if (i >= off) entries.push([ser(mk, depth + 1, seen, 0), ser(mv, depth + 1, seen, 0)]);
          i++;
        }
        return withRef({ k: "map", t: "Map", len: v.size, entries }, v, end < v.size);
      } finally { seen.delete(v); }
    }
    if (v instanceof Set) {
      if (depth >= MAX_DEPTH) return withRef({ k: "set", t: "Set", len: v.size, items: [] }, v, v.size > 0);
      seen.add(v);
      try {
        const items = []; let i = 0; const end = off + MAX_ITEMS;
        for (const sv of v.values()) {
          if (i >= end) break;
          if (i >= off) items.push(ser(sv, depth + 1, seen, 0));
          i++;
        }
        return withRef({ k: "set", t: "Set", len: v.size, items }, v, end < v.size);
      } finally { seen.delete(v); }
    }
    if (t === "object") {
      const ctor = v.constructor && v.constructor.name ? v.constructor.name : "Object";
      const keys = Object.keys(v);
      if (depth >= MAX_DEPTH) return withRef({ k: "struct", t: ctor, fields: [] }, v, keys.length > 0);
      seen.add(v);
      try {
        const end = Math.min(keys.length, off + MAX_ITEMS);
        const fields = [];
        for (let i = off; i < end; i++) {
          fields.push([keys[i], ser(v[keys[i]], depth + 1, seen, 0)]);
        }
        return withRef({ k: "struct", t: ctor, fields }, v, end < keys.length);
      } finally { seen.delete(v); }
    }
    return { k: "raw", text: String(v) };
  }
  return ser(val, 0, new Set(), start);
}
`;

// Harness script: installs the shared plan runtime (lc_runtime.js) in the page
// and defines __lcRunSolution, which executes the call plan built by
// problem_spec.js. All type parsing lives in the plan; this only binds hooks.
export function harnessSource(planJson, declaredJson) {
  return `{
    const plan = ${planJson};
    const __TreeNode = class TreeNode { constructor(val = 0, left = null, right = null) { this.val = val; this.left = left; this.right = right; } };
    const __ListNode = class ListNode { constructor(val = 0, next = null) { this.val = val; this.next = next; } };
    globalThis.__lcTreeNodeCls = __TreeNode;
    globalThis.__lcListNodeCls = __ListNode;
    if (typeof globalThis.TreeNode !== "function") globalThis.TreeNode = __TreeNode;
    if (typeof globalThis.ListNode !== "function") globalThis.ListNode = __ListNode;
    const __rt = (${createLcRuntime.toString()})({ TreeNode: globalThis.TreeNode, ListNode: globalThis.ListNode });
    // LeetCode's JS/TS templates name the custom node _Node; older templates
    // use Node, which shadows the page's DOM Node (restored for other problems).
    if (!("__lcOrigNode" in globalThis)) globalThis.__lcOrigNode = globalThis.Node;
    if (plan.nodeShape) {
      globalThis._Node = __rt.nodeClass(plan.nodeShape);
      globalThis.Node = globalThis._Node;
    } else {
      globalThis.Node = globalThis.__lcOrigNode;
    }
    globalThis.__lcUserFuncs = ${declaredJson === "null" ? "globalThis.__lcUserFuncs || {}" : declaredJson};
    const __lookup = (name) => {
      const funcs = globalThis.__lcUserFuncs || {};
      if (name && typeof funcs[name] === "function") return funcs[name];
      if (name && typeof globalThis[name] === "function") return globalThis[name];
      return null;
    };
    globalThis.__lcRunSolution = async () => {
      const result = await __rt.runPlan(plan, {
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
      try {
        return { __isRaw: true, __json: JSON.stringify(result === undefined ? null : result) };
      } catch {
        return { __isRaw: true, __json: JSON.stringify(String(result)) };
      }
    };
  }
`;
}

// Epilogue appended after user code: captures top-level declarations into
// globalThis.__lcUserFuncs (class declarations do not attach to globalThis).
export function captureEpilogue(src) {
  const names = new Set();
  const res = [
    /(?:^|\n)\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g,
    /(?:^|\n)\s*class\s+([A-Za-z_$][\w$]*)/g,
    /(?:^|\n)\s*(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\()/g,
  ];
  for (const re of res) for (const m of src.matchAll(re)) names.add(m[1]);
  const declared = Array.from(names);
  return declared.length
    ? `\n;globalThis.__lcUserFuncs = { ${declared.map((n) => `${n}: (typeof ${n} !== "undefined" ? ${n} : undefined)`).join(", ")} };\n`
    : "\n;globalThis.__lcUserFuncs = {};\n";
}

// Runner: calls __lcRunSolution directly without swallowing exceptions so V8
// treats unhandled user throws as truly uncaught (triggering pause-on-uncaught
// with zero overhead on user try/catch blocks), and resolves via awaitPromise.
export function runnerSource() {
  return `globalThis.__lcRunSolution()`;
}

export class CdpJsAdapter {
  constructor(onEvent, { isTypeScript = false } = {}) {
    this.onEvent = onEvent;
    this.isTypeScript = isTypeScript;
    this.ready = false;
    this.attachedTargetId = null;
    this.createdTabId = null;
    this.userScriptId = null;
    this.msgId = 1;
    this.pending = new Map();
    this.paused = false;
    this.currentPause = null;
    this.breakpoints = new Map(); // line -> breakpointId
    this.sessionActive = false;
    this.runGeneration = 0;
    this.consoleBuf = "";
    this.pendingStep = null;
    this.stoppedByUser = false;
    this.disposed = false;
    this.scriptUrls = new Map(); // scriptId -> url
    this.boundOnEvent = this.#onDebugEvent.bind(this);
    this.boundOnDetach = this.#onDebugDetach.bind(this);
  }

  emit(ev) {
    if (typeof this.onEvent === "function") this.onEvent(ev);
  }

  async init() {
    this.ready = true;
    this.emit({ event: "ready" });
  }

  // ---- chrome.debugger plumbing -------------------------------------------

  #onDebugEvent(source, method, params) {
    if (this.disposed) return;
    // Attach via {tabId} delivers source.tabId; via {targetId} delivers
    // source.targetId. Accept either while it matches our target.
    const sourceMatches =
      (this.attachedTargetId != null &&
        (source.targetId === this.attachedTargetId || source.id === this.attachedTargetId)) ||
      (this.createdTabId != null && source.tabId === this.createdTabId);
    if (!sourceMatches) return;
    switch (method) {
      case "Debugger.paused":
        this.#onPaused(params).catch(() => {});
        break;
      case "Debugger.resumed":
        this.paused = false;
        this.currentPause = null;
        break;
      case "Debugger.scriptParsed":
        if (params.url) this.scriptUrls.set(params.scriptId, params.url);
        break;
      case "Runtime.consoleAPICalled":
        this.#onConsole(params);
        break;
      case "Runtime.exceptionThrown":
        if (this.sessionActive && !this.paused) this.#reportException(params.exceptionDetails);
        break;
      case "Inspector.targetCrashed":
        this.#finishWithError("Debuggee renderer crashed.");
        break;
      case "Debugger.scriptFailedToParse":
        if (params.url === SOLUTION_URL) {
          this.#finishWithError(`SyntaxError in user code near line ${params.lineNumber + 1}`);
        }
        break;
      default:
        break;
    }
  }

  #onDebugDetach(source, reason) {
    const sourceMatches =
      (this.attachedTargetId != null &&
        (source.targetId === this.attachedTargetId || source.id === this.attachedTargetId)) ||
      (this.createdTabId != null && source.tabId === this.createdTabId);
    if (!sourceMatches) return;
    this.attachedTargetId = null;
    this.paused = false;
    this.currentPause = null;
    if (this.sessionActive && !this.disposed && !this.stoppedByUser) {
      this.#finishWithError(`Debugger detached (${reason || "unknown"}).`);
    }
  }

  cdpSend(method, params = {}, { timeoutMs = 20000 } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.attachedTargetId) {
        reject(new Error("chrome.debugger not attached"));
        return;
      }
      const id = this.msgId++;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`CDP ${method} timed out`));
          }, timeoutMs)
        : null;
      this.pending.set(id, { resolve, reject, timer });
      chrome.debugger.sendCommand({ targetId: this.attachedTargetId }, method, params, (res) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(res || {});
      });
    });
  }

  // ---- attach ----------------------------------------------------------------

  async #ensureAttached() {
    if (this.attachedTargetId) return;
    this.emit({ event: "status", message: "Attaching native V8 debugger (chrome.debugger)..." });

    let has = false;
    try {
      has = await chrome.permissions.contains({ permissions: ["debugger"] });
    } catch {}
    if (!has) {
      try {
        has = await chrome.permissions.request({ permissions: ["debugger"] });
      } catch (err) {
        throw new Error(`"debugger" permission unavailable: ${err?.message || "denied"}`);
      }
      if (!has) throw new Error('User declined the "debugger" permission.');
    }

    // Target (a): dedicated background tab (about:blank). No CSP, disposable,
    // warm-reusable across runs.
    try {
      const tab = await chrome.tabs.create({ url: "about:blank", active: false });
      this.createdTabId = tab.id;
      await new Promise((r) => setTimeout(r, 200));
      await chrome.debugger.attach({ tabId: tab.id }, "1.3");
      this.attachedTargetId = await this.#targetIdForTab(tab.id);
    } catch (err) {
      // Target (b): sandboxed extension page (manifest "sandbox" — eval allowed).
      try {
        const page = await chrome.tabs.create({
          url: chrome.runtime.getURL("cdp_sandbox.html"),
          active: false,
        });
        this.createdTabId = page.id;
        await new Promise((r) => setTimeout(r, 300));
        await chrome.debugger.attach({ tabId: page.id }, "1.3");
        this.attachedTargetId = await this.#targetIdForTab(page.id);
        this.emit({ event: "status", message: "Attached to sandbox page (native V8)." });
      } catch (err2) {
        await this.#closeCreatedTab();
        throw new Error(`chrome.debugger attach failed for tab and sandbox page: ${err2.message}`);
      }
    }

    chrome.debugger.onEvent.addListener(this.boundOnEvent);
    chrome.debugger.onDetach.addListener(this.boundOnDetach);
    await this.cdpSend("Debugger.enable");
    await this.cdpSend("Runtime.enable");
    await this.cdpSend("Debugger.setPauseOnExceptions", { state: "uncaught" }).catch(() => {});
    // Stepping should never land in the harness script.
    await this.cdpSend("Debugger.setBlackboxPatterns", { patterns: [HARNESS_URL] }).catch(() => {});
  }

  async #targetIdForTab(tabId) {
    // MV3: getTargets() returns a Promise when called without a callback.
    const targets = await chrome.debugger.getTargets();
    const t = (targets || []).find((x) => x.tabId === tabId);
    if (!t) throw new Error(`No debug target for tab ${tabId}`);
    return t.id || t.targetId;
  }

  async #closeCreatedTab() {
    if (this.createdTabId != null) {
      const id = this.createdTabId;
      this.createdTabId = null;
      try { await chrome.tabs.remove(id); } catch {}
    }
  }

  async dispose() {
    this.disposed = true;
    this.runGeneration++;
    this.stoppedByUser = true;
    try { await this.terminateExecution(); } catch {}
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Adapter disposed."));
    }
    this.pending.clear();
    chrome.debugger.onEvent.removeListener(this.boundOnEvent);
    chrome.debugger.onDetach.removeListener(this.boundOnDetach);
    if (this.attachedTargetId) {
      try { await chrome.debugger.detach({ targetId: this.attachedTargetId }); } catch {}
      this.attachedTargetId = null;
    }
    await this.#closeCreatedTab();
    this.ready = false;
  }

  async terminateExecution() {
    if (!this.attachedTargetId) return;
    try { await this.cdpSend("Runtime.terminateExecution"); } catch {}
  }

  // ---- command dispatch --------------------------------------------------------

  async send(cmdObj) {
    if (!cmdObj || typeof cmdObj !== "object") return;
    try {
      switch (cmdObj.cmd) {
        case "start": await this.#start(cmdObj); return;
        case "continue": await this.#resumeAfter("continue"); return;
        case "stepOver": await this.#resumeAfter("stepOver"); return;
        case "stepInto": await this.#resumeAfter("stepInto"); return;
        case "stepOut": await this.#resumeAfter("stepOut"); return;
        case "eval": await this.#eval(cmdObj.expr || ""); return;
        case "expand": await this.#expand(cmdObj); return;
        case "setBreakpoints":
          await this.#setBreakpoints(Array.isArray(cmdObj.breakpoints) ? cmdObj.breakpoints : []);
          return;
        case "quit": await this.#quit(); return;
        default: return;
      }
    } catch (err) {
      this.emit({ event: "error", message: err?.message || String(err) });
    }
  }

  async #quit() {
    this.stoppedByUser = true;
    this.runGeneration++;
    this.pendingStep = null;
    if (this.paused) {
      try { await this.cdpSend("Debugger.resume"); } catch {}
      this.paused = false;
      this.currentPause = null;
    }
    await this.terminateExecution();
    this.sessionActive = false;
  }

  #finishWithError(message) {
    if (!this.sessionActive) return;
    this.sessionActive = false;
    const ev = { event: "exited", returnValue: null, stdout: this.#flushConsole(), error: message };
    const snap = this.crashSnapshot;
    this.crashSnapshot = null;
    if (snap) {
      if (snap.line >= 1) ev.line = snap.line;
      if (snap.function) ev.function = snap.function;
      if (snap.locals) ev.locals = snap.locals;
    }
    this.emit(ev);
  }

  #finishWithResult(value) {
    this.sessionActive = false;
    this.emit({ event: "exited", returnValue: value, stdout: this.#flushConsole(), error: null });
  }

  // ---- start ---------------------------------------------------------------------

  async #start(cmdObj) {
    if (this.sessionActive || this.paused) {
      this.stoppedByUser = true;
      this.runGeneration++;
      if (this.paused) { try { await this.cdpSend("Debugger.resume"); } catch {} this.paused = false; }
      await this.terminateExecution().catch(() => {});
      await new Promise((r) => setTimeout(r, 80));
    }
    this.stoppedByUser = false;
    this.runGeneration++;
    const gen = this.runGeneration;
    this.consoleBuf = "";
    this.crashSnapshot = null;
    this.sessionActive = true;

    await this.#ensureAttached();
    if (gen !== this.runGeneration || this.disposed) return;

    let userSrc = (cmdObj.code || "");
    if (this.isTypeScript) userSrc = stripTypeScriptTypes(userSrc);
    userSrc = userSrc.replace(/\r\n?/g, "\n");
    if (!userSrc.endsWith("\n")) userSrc += "\n";

    let plan;
    try {
      plan = cmdObj.plan || buildCallPlan(cmdObj.metaData || {}, cmdObj.testCase || "");
    } catch (err) {
      this.#finishWithError(err?.message || String(err));
      return;
    }

    // Clean previous-run globals (tab reuse) and ensure LeetCode JS preinstalled libs exist
    // before evaluating user code (supports top-level require('@datastructures-js/*') / globals).
    await this.cdpSend("Runtime.evaluate", {
      expression: `delete globalThis.__lcRunSolution; delete globalThis.__lcUserFuncs; delete globalThis.__lcTreeNodeCls; delete globalThis.__lcListNodeCls; delete globalThis._Node; (${installLeetCodeJsLibs.toString()})(globalThis); 'ok'`,
      returnByValue: true,
    }).catch(() => {});

    // Compile user script first so breakpoints resolve eagerly. A small
    // epilogue AFTER the user code captures top-level declarations (classes
    // don't attach to globalThis) without shifting user line numbers.
    const capture = captureEpilogue(userSrc);
    const comp = await this.cdpSend("Runtime.compileScript", {
      expression: userSrc + capture + `//# sourceURL=${SOLUTION_URL}\n`,
      sourceURL: SOLUTION_URL,
      persistScript: true,
    });
    this.userScriptId = comp.scriptId;
    const runRes = await this.cdpSend("Runtime.runScript", { scriptId: comp.scriptId }).catch((e) => ({ __err: e.message }));
    if (runRes.__err) { this.#finishWithError(`Failed to run user code: ${runRes.__err}`); return; }
    if (runRes.exceptionDetails) {
      const d = runRes.exceptionDetails;
      const line = d.lineNumber != null ? d.lineNumber + 1 : null;
      this.#finishWithError(`${(d.exception && d.exception.description) || d.text}${line ? ` (line ${line})` : ""}`);
      return;
    }

    const harness = harnessSource(
      JSON.stringify(plan),
      "null" // __lcUserFuncs now set by the capture epilogue in lc-solution.js
    );
    const hcomp = await this.cdpSend("Runtime.compileScript", {
      expression: harness + `//# sourceURL=${HARNESS_URL}\n`,
      sourceURL: HARNESS_URL,
      persistScript: true,
    });
    const hres = await this.cdpSend("Runtime.runScript", { scriptId: hcomp.scriptId }).catch((e) => ({ __err: e.message }));
    if (hres.__err) { this.#finishWithError(`Harness error: ${hres.__err}`); return; }
    if (hres.exceptionDetails) {
      const d = hres.exceptionDetails;
      this.#finishWithError(`Harness setup failed: ${(d.exception && d.exception.description) || d.text}`);
      return;
    }

    await this.#setBreakpoints(Array.isArray(cmdObj.breakpoints) ? cmdObj.breakpoints : []);
    if (gen !== this.runGeneration || this.disposed) return;

    this.#runRunner(gen);
  }

  async #runRunner(gen) {
    try {
      const res = await this.cdpSend("Runtime.evaluate", {
        expression: runnerSource() + `//# sourceURL=${RUNNER_URL}\n`,
        returnByValue: true,
        awaitPromise: true,
      }, { timeoutMs: 0 });
      if (gen !== this.runGeneration || this.disposed) return;
      if (res.exceptionDetails) {
        this.#reportException(res.exceptionDetails);
        return;
      }
      const value = res.result && res.result.value;
      if (value && value.__lcError) {
        this.#finishWithError(`Uncaught ${value.message}${value.line ? ` (line ${value.line})` : ""}`);
      } else if (value && value.__isRaw) {
        let parsed;
        try { parsed = JSON.parse(value.__json); } catch { parsed = value.__json; }
        this.#finishWithResult(parsed);
      } else {
        this.#finishWithResult(value ?? null);
      }
    } catch (err) {
      if (gen !== this.runGeneration || this.disposed || this.stoppedByUser) return;
      this.#finishWithError(err?.message || String(err));
    }
  }

  #flushConsole() {
    const s = this.consoleBuf;
    this.consoleBuf = "";
    return s;
  }

  #onConsole(params) {
    try {
      const line = (params.args || [])
        .map((a) => {
          if (a.type === "string") return a.value;
          if (a.type === "number" || a.type === "boolean") return String(a.value);
          if (a.type === "undefined") return "undefined";
          if (a.value !== undefined) return JSON.stringify(a.value);
          return a.description || a.type || "";
        })
        .join(" ");
      this.consoleBuf += line + "\n";
    } catch {}
  }

  #reportException(details) {
    if (!details) return;
    const isUser = details.url === SOLUTION_URL || details.scriptId === this.userScriptId;
    const desc = (details.exception && details.exception.description) || details.text || "Uncaught exception";
    const stackMatch = desc.match(/lc-solution\.js:(\d+)/);
    const line =
      (this.crashSnapshot && this.crashSnapshot.line >= 1 ? this.crashSnapshot.line : null) ||
      (stackMatch ? Number(stackMatch[1]) : null) ||
      (isUser && details.lineNumber != null ? details.lineNumber + 1 : null);
    const suffix = line ? ` (line ${line})` : "";
    this.#finishWithError(`${desc.split("\n")[0]}${suffix}`);
  }

  // ---- breakpoints -----------------------------------------------------------------

  async #setBreakpoints(lines) {
    if (!this.attachedTargetId) return;
    const wanted = new Set(lines.map(Number));
    for (const [line, bpId] of Array.from(this.breakpoints)) {
      if (!wanted.has(line)) {
        try { await this.cdpSend("Debugger.removeBreakpoint", { breakpointId: bpId }); } catch {}
        this.breakpoints.delete(line);
      }
    }
    for (const line of wanted) {
      if (this.breakpoints.has(line)) continue;
      try {
        const r = await this.cdpSend("Debugger.setBreakpointByUrl", {
          lineNumber: line - 1,
          url: SOLUTION_URL,
          columnNumber: 0,
        });
        this.breakpoints.set(line, r.breakpointId);
      } catch {}
    }
  }

  // ---- pause handling -----------------------------------------------------------------

  #frameIsUser(frame) {
    if (!frame) return false;
    if (frame.url === SOLUTION_URL) return true;
    const mapped = this.scriptUrls.get(frame.location && frame.location.scriptId);
    return mapped === SOLUTION_URL || this.userScriptId === (frame.location && frame.location.scriptId);
  }

  async #onPaused(params) {
    const gen = this.runGeneration;
    const frames = params.callFrames || [];
    const frame = frames[0];
    if (!frame) {
      await this.cdpSend("Debugger.resume").catch(() => {});
      return;
    }
    if (params.reason === "exception" || params.reason === "promiseRejection") {
      const userFrame = frames.find((f) => this.#frameIsUser(f));
      if (userFrame) {
        let locals = {};
        try {
          locals = await this.#collectLocals(userFrame);
        } catch {
          locals = {};
        }
        if (gen === this.runGeneration && !this.disposed) {
          this.crashSnapshot = {
            line: userFrame.location.lineNumber + 1,
            function: userFrame.functionName || "<anonymous>",
            locals,
          };
        }
      }
      await this.cdpSend("Debugger.resume").catch(() => {});
      return;
    }
    const topIsUser = this.#frameIsUser(frame);
    if (!topIsUser) {
      // Pause landed in harness/runner code. With blackboxed harness this is
      // rare (runner/evaluate scripts); silently keep stepping per intent.
      try {
        if (this.pendingStep === "stepOut") await this.cdpSend("Debugger.stepOut");
        else if (this.pendingStep === "stepInto") await this.cdpSend("Debugger.stepInto");
        else await this.cdpSend("Debugger.resume");
      } catch {
        await this.cdpSend("Debugger.resume").catch(() => {});
      }
      return;
    }

    this.paused = true;
    this.currentPause = params;
    this.pendingStep = null;

    let locals = {};
    try {
      locals = await this.#collectLocals(frame);
    } catch {
      locals = {};
    }

    if (gen !== this.runGeneration || this.disposed) {
      await this.cdpSend("Debugger.resume").catch(() => {});
      this.paused = false;
      this.currentPause = null;
      return;
    }

    this.emit({
      event: "stopped",
      line: frame.location.lineNumber + 1,
      function: frame.functionName || "<anonymous>",
      locals,
      stdout: this.#flushConsole(),
    });
  }

  async #collectLocals(frame) {
    const result = {};
    const scopes = (frame.scopeChain || []).filter((s) => s.type !== "global" && s.object && s.object.objectId);
    let firstScope = true;
    for (const scope of scopes) {
      const resetTbl = firstScope ? "globalThis.__lcRefTable = [null];" : "";
      firstScope = false;
      const fn = `function () {
        ${resetTbl}
        ${SERIALIZER_SOURCE}
        const out = {};
        try {
          for (const k of Object.keys(this)) {
            let v;
            try {
              out[k] = __lcSerialize(this[k]);
            } catch {
              out[k] = { k: "unavail" };
            }
          }
        } catch {}
        return out;
      }`;
      const res = await this.cdpSend("Runtime.callFunctionOn", {
        objectId: scope.object.objectId,
        functionDeclaration: fn,
        returnByValue: true,
      });
      const val = res.result && res.result.value;
      if (val && typeof val === "object") Object.assign(result, val);
    }
    return result;
  }

  // ---- stepping --------------------------------------------------------------------------

  async #resumeAfter(kind) {
    if (!this.paused || !this.currentPause) {
      this.emit({ event: "status", message: "Not paused." });
      return;
    }
    const gen = this.runGeneration;
    this.pendingStep = kind;
    this.paused = false;
    this.currentPause = null;
    try {
      if (kind === "continue") await this.cdpSend("Debugger.resume");
      else if (kind === "stepOver") await this.cdpSend("Debugger.stepOver");
      else if (kind === "stepInto") await this.cdpSend("Debugger.stepInto");
      else if (kind === "stepOut") await this.cdpSend("Debugger.stepOut");
    } catch (err) {
      if (gen === this.runGeneration && !this.disposed) {
        this.emit({ event: "error", message: err?.message || String(err) });
      }
    }
  }

  // ---- eval ---------------------------------------------------------------------------------

  async #expand(cmdObj) {
    const reqId = cmdObj.reqId;
    const ref = Number(cmdObj.ref);
    const start = Math.max(0, Number(cmdObj.start) || 0);
    const count = Math.min(128, Math.max(1, Number(cmdObj.count) || 32));
    if (!this.paused || !this.currentPause) {
      this.emit({ event: "expandResult", reqId, ref, value: null, error: "Not paused at a frame." });
      return;
    }
    try {
      const expr = `(() => {
        ${SERIALIZER_SOURCE}
        const tbl = globalThis.__lcRefTable;
        if (!Array.isArray(tbl) || ${ref} <= 0 || ${ref} >= tbl.length) return { __err: "Invalid or expired ref." };
        return __lcSerialize(tbl[${ref}], ${start}, ${count});
      })()`;
      const res = await this.cdpSend("Runtime.evaluate", {
        expression: expr,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        this.emit({ event: "expandResult", reqId, ref, value: null, error: res.exceptionDetails.text || "Expand failed" });
        return;
      }
      const val = res.result?.value;
      if (val && val.__err) {
        this.emit({ event: "expandResult", reqId, ref, value: null, error: val.__err });
        return;
      }
      this.emit({ event: "expandResult", reqId, ref, value: val ?? null });
    } catch (err) {
      this.emit({ event: "expandResult", reqId, ref, value: null, error: err?.message || String(err) });
    }
  }

  async #eval(expr) {
    if (!this.paused || !this.currentPause) {
      this.emit({ event: "evalResult", result: null, error: "Not paused at a frame." });
      return;
    }
    try {
      const callFrameId = this.currentPause.callFrames[0].callFrameId;
      const res = await this.cdpSend("Debugger.evaluateOnCallFrame", {
        callFrameId,
        expression: expr,
        returnByValue: false, // keep RemoteObject so TreeNode values serialize
        throwOnSideEffect: false,
      });
      if (res.exceptionDetails) {
        const d = res.exceptionDetails;
        const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || "Evaluation failed";
        this.emit({ event: "evalResult", result: null, error: String(msg).split("\n")[0] });
        return;
      }
      const rObj = res.result;
      let value;
      if (rObj.objectId) {
        value = await this.#serializeRemoteObject(rObj.objectId);
      } else if (rObj.type === "undefined") {
        value = { k: "null", t: "undefined" };
      } else if (rObj.subtype === "null" || rObj.value === null) {
        value = { k: "null" };
      } else if (rObj.type === "boolean") {
        value = { k: "bool", v: Boolean(rObj.value) };
      } else if (rObj.type === "number") {
        if (rObj.unserializableValue === "NaN") value = { k: "float", v: "NaN" };
        else if (rObj.unserializableValue === "Infinity") value = { k: "float", v: "Inf" };
        else if (rObj.unserializableValue === "-Infinity") value = { k: "float", v: "-Inf" };
        else if (Number.isInteger(rObj.value) && Math.abs(rObj.value) <= Number.MAX_SAFE_INTEGER) {
          value = { k: "int", v: String(rObj.value) };
        } else {
          value = { k: "float", v: Number(rObj.value) };
        }
      } else if (rObj.type === "bigint") {
        const s = String(rObj.unserializableValue || rObj.description || "0").replace(/n$/, "");
        value = { k: "int", v: s, t: "bigint" };
      } else if (rObj.type === "string") {
        const s = String(rObj.value ?? "");
        value = s.length > MAX_STR ? { k: "str", v: s.slice(0, MAX_STR), len: s.length, trunc: true } : { k: "str", v: s };
      } else {
        value = { k: "raw", t: rObj.type, text: String(rObj.description ?? rObj.value ?? "") };
      }
      this.emit({ event: "evalResult", result: value });
    } catch (err) {
      this.emit({ event: "evalResult", result: null, error: err?.message || String(err) });
    }
  }

  async #serializeRemoteObject(objectId) {
    const fn = `function () {
      ${SERIALIZER_SOURCE}
      try { return __lcSerialize(this); }
      catch (e) { return { k: "raw", text: String(e) }; }
    }`;
    const res = await this.cdpSend("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: fn,
      returnByValue: true,
    });
    if (res.exceptionDetails) return { k: "raw", text: res.result && res.result.description || "Unserializable" };
    return res.result && res.result.value !== undefined ? res.result.value : { k: "null" };
  }
}
