// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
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
function __lcSerialize(val) {
  const MAX_DEPTH = ${MAX_DEPTH}, MAX_ITEMS = ${MAX_ITEMS};
  const MAX_TREE = ${MAX_TREE_NODES}, MAX_LIST = ${MAX_LIST_NODES};
  const TC = globalThis.__lcTreeNodeCls, LC = globalThis.__lcListNodeCls;
  function tree(node) {
    const out = []; const q = [node]; const seen = new Set();
    let head = 0, count = 0;
    while (head < q.length && count < MAX_TREE) {
      const cur = q[head++];
      if (cur == null) { out.push(null); continue; }
      if (seen.has(cur)) { out.push("<cycle>"); continue; }
      seen.add(cur); out.push(cur.val); count++;
      q.push(cur.left ?? null); q.push(cur.right ?? null);
    }
    while (out.length > 0 && out[out.length - 1] === null) out.pop();
    return out;
  }
  function list(node) {
    const out = []; const seen = new Set(); let cur = node;
    while (cur != null && out.length < MAX_LIST) {
      if (seen.has(cur)) { out.push("<cycle>"); break; }
      seen.add(cur); out.push(cur.val); cur = cur.next ?? null;
    }
    if (cur != null && out.length >= MAX_LIST) out.push("...");
    return out;
  }
  function ser(v, depth, seen) {
    if (v === null || v === undefined) return null;
    const t = typeof v;
    if (t === "boolean" || t === "number") return v;
    if (t === "string") return v.length > ${MAX_STR} ? v.slice(0, ${MAX_STR}) + "..." : v;
    if (t === "bigint") return v.toString() + "n";
    if (t === "function") return "<fn " + (v.name || "anonymous") + ">";
    if (t === "symbol") return v.toString();
    if (TC && v instanceof TC) return { $type: "TreeNode", val: v.val, tree: tree(v) };
    if (LC && v instanceof LC) return { $type: "ListNode", val: v.val, list: list(v) };
    if (seen.has(v)) return "<cycle>";
    if (depth >= MAX_DEPTH) return Array.isArray(v) ? "[Array(" + v.length + ")]" : String(v);
    if (Array.isArray(v)) {
      seen.add(v);
      try {
        const items = v.slice(0, MAX_ITEMS).map((x) => ser(x, depth + 1, seen));
        if (v.length > MAX_ITEMS) items.push("... (" + (v.length - MAX_ITEMS) + " more)");
        return items;
      } finally { seen.delete(v); }
    }
    if (v instanceof Map) {
      seen.add(v);
      try {
        const obj = {}; let i = 0;
        for (const [k, vv] of v.entries()) {
          if (i++ >= MAX_ITEMS) { obj["..."] = "(" + (v.size - MAX_ITEMS) + " more)"; break; }
          obj[String(k)] = ser(vv, depth + 1, seen);
        }
        return obj;
      } finally { seen.delete(v); }
    }
    if (v instanceof Set) {
      seen.add(v);
      try {
        const arr = []; let i = 0;
        for (const vv of v.values()) {
          if (i++ >= MAX_ITEMS) { arr.push("... (" + (v.size - MAX_ITEMS) + " more)"); break; }
          arr.push(ser(vv, depth + 1, seen));
        }
        return arr;
      } finally { seen.delete(v); }
    }
    if (t === "object") {
      seen.add(v);
      try {
        const obj = {};
        const keys = Object.keys(v);
        for (let i = 0; i < Math.min(keys.length, MAX_ITEMS); i++) obj[keys[i]] = ser(v[keys[i]], depth + 1, seen);
        if (keys.length > MAX_ITEMS) obj["..."] = "(" + (keys.length - MAX_ITEMS) + " more)";
        return obj;
      } finally { seen.delete(v); }
    }
    return String(v);
  }
  return ser(val, 0, new Set());
}
`;

// Harness script: parses testCase per metaData and calls the entry. Mirrors
// js_stepper.js's deserializeLeetCodeArgs / buildTreeFromArray /
// buildListFromArray / #runSystemDesign semantics.
export function harnessSource(metaDataJson, testCaseLinesJson, declaredJson) {
  return `{
    const metaData = ${metaDataJson};
    const testCaseLines = ${testCaseLinesJson};
    const __TreeNode = class TreeNode { constructor(val = 0, left = null, right = null) { this.val = val; this.left = left; this.right = right; } };
    const __ListNode = class ListNode { constructor(val = 0, next = null) { this.val = val; this.next = next; } };
    globalThis.__lcTreeNodeCls = __TreeNode;
    globalThis.__lcListNodeCls = __ListNode;
    if (typeof globalThis.TreeNode !== "function") globalThis.TreeNode = __TreeNode;
    if (typeof globalThis.ListNode !== "function") globalThis.ListNode = __ListNode;
    const __buildTreeFromArray = (arr) => {
      if (!Array.isArray(arr) || arr.length === 0 || arr[0] == null) return null;
      const root = new __TreeNode(arr[0]);
      const q = [root];
      let idx = 1;
      while (q.length > 0 && idx < arr.length) {
        const node = q.shift();
        if (idx < arr.length) { const lv = arr[idx++]; if (lv != null) { node.left = new __TreeNode(lv); q.push(node.left); } }
        if (idx < arr.length) { const rv = arr[idx++]; if (rv != null) { node.right = new __TreeNode(rv); q.push(node.right); } }
      }
      return root;
    };
    const __buildListFromArray = (arr) => {
      if (!Array.isArray(arr) || arr.length === 0) return null;
      const dummy = new __ListNode(0);
      let cur = dummy;
      for (const v of arr) { cur.next = new __ListNode(v); cur = cur.next; }
      return dummy.next;
    };
    const __deserializeValue = (type, value, parseJson = false) => {
      const parsed = parseJson && typeof value === "string" ? JSON.parse(value) : value;
      if (type === "TreeNode") return __buildTreeFromArray(parsed);
      if (type === "ListNode") return __buildListFromArray(parsed);
      if (typeof type === "string" && type.endsWith("[]") && Array.isArray(parsed)) {
        const inner = type.slice(0, -2);
        return parsed.map((item) => __deserializeValue(inner, item));
      }
      if (typeof type === "string" && type.startsWith("list<") && type.endsWith(">") && Array.isArray(parsed)) {
        const inner = type.slice(5, -1);
        return parsed.map((item) => __deserializeValue(inner, item));
      }
      return parsed;
    };
    const __serializeTree = (root) => {
      if (root == null) return [];
      const out = [], queue = [root], seen = new Set();
      let head = 0;
      while (head < queue.length && out.length < 2000) {
        const node = queue[head++];
        if (node == null) {
          out.push(null);
          continue;
        }
        if (seen.has(node)) {
          out.push("<cycle>");
          continue;
        }
        seen.add(node);
        out.push(node.val);
        queue.push(node.left ?? null, node.right ?? null);
      }
      while (out.length > 0 && out[out.length - 1] === null) out.pop();
      return out;
    };
    const __serializeList = (head) => {
      const out = [], seen = new Set();
      let node = head;
      while (node != null && out.length < 1000) {
        if (seen.has(node)) {
          out.push("<cycle>");
          break;
        }
        seen.add(node);
        out.push(node.val);
        node = node.next ?? null;
      }
      return out;
    };
    const __serializeValue = (type, value) => {
      if (type === "TreeNode") return __serializeTree(value);
      if (type === "ListNode") return __serializeList(value);
      if (typeof type === "string" && type.endsWith("[]") && Array.isArray(value)) {
        const inner = type.slice(0, -2);
        return value.map((item) => __serializeValue(inner, item));
      }
      if (typeof type === "string" && type.startsWith("list<") && type.endsWith(">") && Array.isArray(value)) {
        const inner = type.slice(5, -1);
        return value.map((item) => __serializeValue(inner, item));
      }
      return value === undefined ? null : value;
    };
    globalThis.__lcUserFuncs = ${declaredJson === "null" ? "globalThis.__lcUserFuncs || {}" : declaredJson};
    globalThis.__lcRunSolution = async () => {
      const params = Array.isArray(metaData.params) ? metaData.params : [];
      let args;
      if (params.length === 0) {
        args = testCaseLines.map((l) => JSON.parse(l));
      } else {
        args = params.map((p, idx) => (
          testCaseLines[idx] === undefined
            ? undefined
            : __deserializeValue(p.type, testCaseLines[idx], true)
        ));
      }
      const serializeReturn = (val, callArgs = args) => {
        const retType = (metaData.return && metaData.return.type) || "";
        if (retType === "void") {
          const output = metaData.output || {};
          if (Object.prototype.hasOwnProperty.call(output, "paramindex")) {
            const index = output.paramindex;
            const paramType = params[index] && params[index].type;
            return { __isRaw: true, __json: JSON.stringify(__serializeValue(paramType, callArgs[index])) };
          }
          return { __isRaw: true, __json: "null" };
        }
        if (
          retType === "TreeNode" ||
          retType === "ListNode" ||
          retType.endsWith("[]") ||
          (retType.startsWith("list<") && retType.endsWith(">"))
        ) {
          return { __isRaw: true, __json: JSON.stringify(__serializeValue(retType, val)) };
        }
        // Raw JSON pass-through (twoSum arrays, design results, ...).
        try {
          return { __isRaw: true, __json: JSON.stringify(val === undefined ? null : val) };
        } catch {
          return { __isRaw: true, __json: JSON.stringify(String(val)) };
        }
      };
      if (metaData.systemdesign && metaData.classname) {
        const Cls = (globalThis.__lcUserFuncs && globalThis.__lcUserFuncs[metaData.classname]) || globalThis[metaData.classname];
        if (typeof Cls !== "function") throw new Error("Class '" + metaData.classname + "' not found in code.");
        const calls = JSON.parse(testCaseLines[0] || "[]");
        const argLists = JSON.parse(testCaseLines[1] || "[]");
        const methodMeta = new Map((metaData.methods || []).map((m) => [m.name, m]));
        const results = [];
        let instance;
        for (let i = 0; i < calls.length; i++) {
          const name = calls[i];
          const rawArgs = Array.isArray(argLists[i]) ? argLists[i] : [];
          if (name === metaData.classname) {
            const ctorParams = (metaData.constructor && metaData.constructor.params) || [];
            const cargs = rawArgs.map((a, j) => __deserializeValue(ctorParams[j] && ctorParams[j].type, a));
            instance = new Cls(...cargs);
            results.push(null);
          } else {
            const fn = instance && instance[name];
            if (typeof fn !== "function") throw new TypeError(name + " is not a function");
            const mMeta = methodMeta.get(name);
            const mParams = (mMeta && mMeta.params) || [];
            const margs = rawArgs.map((a, j) => __deserializeValue(mParams[j] && mParams[j].type, a));
            const r = await fn.apply(instance, margs);
            const methodRetType = (mMeta && mMeta.return && mMeta.return.type) || "";
            results.push(__serializeValue(methodRetType, r));
          }
        }
        return serializeReturn(results);
      }
      let fnName = metaData.name;
      let targetFn = fnName && typeof globalThis[fnName] === "function" ? globalThis[fnName] : null;
      if (!targetFn) {
        const funcs = globalThis.__lcUserFuncs || {};
        for (const k of Object.keys(funcs)) {
          if (typeof funcs[k] === "function") { fnName = k; targetFn = funcs[k]; break; }
        }
      }
      if (typeof targetFn !== "function") {
        throw new Error(fnName ? "Function '" + fnName + "' not found in code." : "No user function found to execute.");
      }
      return serializeReturn(await targetFn(...args));
    };
  }
`;
}

// Runner: calls __lcRunSolution, handles sync + async + exceptions with
// lc-solution.js line extraction, resolves via awaitPromise.
export function runnerSource() {
  return `(async () => {
    try {
      const v = globalThis.__lcRunSolution();
      const val = (v && typeof v.then === "function") ? await v : v;
      return val;
    } catch (err) {
      const m = err && err.stack ? err.stack.match(/lc-solution\\.js:(\\d+)/) : null;
      return { __lcError: true, message: (err && err.message) || String(err), line: m ? Number(m[1]) : null };
    }
  })()
  `;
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
    await this.cdpSend("Debugger.setPauseOnExceptions", { state: "none" }).catch(() => {});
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
    this.emit({ event: "exited", returnValue: null, stdout: this.#flushConsole(), error: message });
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
    this.sessionActive = true;

    await this.#ensureAttached();
    if (gen !== this.runGeneration || this.disposed) return;

    let userSrc = (cmdObj.code || "");
    if (this.isTypeScript) userSrc = stripTypeScriptTypes(userSrc);
    userSrc = userSrc.replace(/\r\n?/g, "\n");
    if (!userSrc.endsWith("\n")) userSrc += "\n";

    const metaData = cmdObj.metaData || {};
    const testCaseLines = String(cmdObj.testCase || "")
      .split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);

    // Clean previous-run globals (tab reuse).
    await this.cdpSend("Runtime.evaluate", {
      expression: "delete globalThis.__lcRunSolution; delete globalThis.__lcUserFuncs; delete globalThis.__lcTreeNodeCls; delete globalThis.__lcListNodeCls; 'ok'",
      returnByValue: true,
    }).catch(() => {});

    // Compile user script first so breakpoints resolve eagerly. A small
    // epilogue AFTER the user code captures top-level declarations (classes
    // don't attach to globalThis) without shifting user line numbers.
    const declared = this.#findDeclarations(userSrc);
    const capture = declared.length
      ? `\n;globalThis.__lcUserFuncs = { ${declared.map((n) => `${n}: (typeof ${n} !== "undefined" ? ${n} : undefined)`).join(", ")} };\n`
      : "\n;globalThis.__lcUserFuncs = {};\n";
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
      JSON.stringify(metaData),
      JSON.stringify(testCaseLines),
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

  #findDeclarations(src) {
    const names = new Set();
    const res = [
      /(?:^|\n)\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g,
      /(?:^|\n)\s*class\s+([A-Za-z_$][\w$]*)/g,
      /(?:^|\n)\s*(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\()/g,
    ];
    for (const re of res) for (const m of src.matchAll(re)) names.add(m[1]);
    return Array.from(names);
  }

  async #runRunner(gen) {
    try {
      const res = await this.cdpSend("Runtime.evaluate", {
        expression: runnerSource() + `//# sourceURL=${RUNNER_URL}\n`,
        returnByValue: true,
        awaitPromise: true,
      }, { timeoutMs: 0 });
      if (gen !== this.runGeneration || this.disposed) return;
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
    const line = details.lineNumber != null ? details.lineNumber + 1 : null;
    const desc = (details.exception && details.exception.description) || details.text || "Uncaught exception";
    const suffix = isUser && line ? ` (line ${line})` : "";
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
    for (const scope of scopes) {
      const fn = `function () {
        ${SERIALIZER_SOURCE}
        const out = {};
        try {
          for (const k of Object.keys(this)) {
            let v;
            try { v = this[k]; } catch { v = "<unavailable>"; }
            out[k] = __lcSerialize(v);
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
        value = null;
      } else {
        value = rObj.value !== undefined ? rObj.value : rObj.description ?? null;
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
      catch (e) { return this && this.description || String(this); }
    }`;
    const res = await this.cdpSend("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: fn,
      returnByValue: true,
    });
    if (res.exceptionDetails) return res.result && res.result.description || "Unserializable";
    return res.result && res.result.value !== undefined ? res.result.value : null;
  }
}
