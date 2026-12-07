// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Side Panel controller: LeetCode sync, breakpoint gutter, unified JSON protocol dispatch,
// SVG TreeNode diagram renderer, and ListNode box-and-arrow diagram renderer.

import { BrowserJsAdapter, DEFAULT_UNKERNEL_CONFIG, UnkernelAdapter, loadGoAdapter } from "./adapters.js";
import { CdpJsAdapter } from "./cdp_adapter.js";

// JS debug engine: "cdp" = native V8 via chrome.debugger, "interp" = pure-JS
// stepper. Persisted; effective default is Native when the debugger permission
// is granted, otherwise Interpreter.
const ENGINE_KEY = "lc_debug_js_engine";

function loadEnginePref() {
  try {
    const v = localStorage.getItem(ENGINE_KEY);
    if (v === "cdp" || v === "interp") return v;
  } catch {}
  return "auto"; // auto => Native if permission granted, else Interpreter
}

function saveEnginePref(v) {
  try {
    localStorage.setItem(ENGINE_KEY, v);
  } catch {}
}

async function debuggerPermissionGranted() {
  try {
    return await chrome.permissions.contains({ permissions: ["debugger"] });
  } catch {
    return false;
  }
}

// ============================================================================
// Built-in Sample Presets (used in standalone preview & initial empty state)
// ============================================================================

const PRESETS = {
  twoSum: {
    title: "1. Two Sum",
    slug: "two-sum",
    language: "javascript",
    metaData: {
      name: "twoSum",
      params: [
        { name: "nums", type: "integer[]" },
        { name: "target", type: "integer" },
      ],
      return: { type: "integer[]" },
    },
    testCase: "[2,7,11,15]\n9",
    breakpoints: [5],
    code: `function twoSum(nums, target) {
    const seen = {};
    for (let i = 0; i < nums.length; i++) {
        const x = nums[i];
        console.log(\`checking \${i}: \${x}\`);
        const need = target - x;
        if (need in seen) {
            return [seen[need], i];
        }
        seen[x] = i;
    }
    return [];
}`,
  },
  invertTree: {
    title: "226. Invert Binary Tree",
    slug: "invert-binary-tree",
    language: "javascript",
    metaData: {
      name: "invertTree",
      params: [{ name: "root", type: "TreeNode" }],
      return: { type: "TreeNode" },
    },
    testCase: "[4,2,7,1,3,6,9]",
    breakpoints: [5],
    code: `function invertTree(root) {
    if (!root) return null;
    const left = invertTree(root.left);
    const right = invertTree(root.right);
    root.left = right;
    root.right = left;
    return root;
}`,
  },
  reverseList: {
    title: "206. Reverse Linked List",
    slug: "reverse-linked-list",
    language: "javascript",
    metaData: {
      name: "reverseList",
      params: [{ name: "head", type: "ListNode" }],
      return: { type: "ListNode" },
    },
    testCase: "[1,2,3,4,5]",
    breakpoints: [5],
    code: `function reverseList(head) {
    let prev = null;
    let curr = head;
    while (curr !== null) {
        const next = curr.next;
        curr.next = prev;
        prev = curr;
        curr = next;
    }
    return prev;
}`,
  },
};

// ============================================================================
// DOM Elements & Application State
// ============================================================================

const $ = (id) => document.getElementById(id);

const ui = {
  btnSync: $("btn-sync"),
  presetSelect: $("preset-select"),
  langSelect: $("lang-select"),
  jsEngineSelect: $("js-engine-select"),
  btnDebug: $("btn-debug"),
  btnContinue: $("btn-continue"),
  btnStepOver: $("btn-step-over"),
  btnStepInto: $("btn-step-into"),
  btnStepOut: $("btn-step-out"),
  btnStop: $("btn-stop"),
  btnSettings: $("btn-settings"),
  settingsDrawer: $("settings-drawer"),
  btnSaveSettings: $("btn-save-settings"),
  cfgSdkUrl: $("cfg-sdk-url"),
  cfgDistroUrl: $("cfg-distro-url"),
  cfgKernelUrl: $("cfg-kernel-url"),
  cfgWispUrl: $("cfg-wisp-url"),
  cfgPyDaemon: $("cfg-py-daemon"),
  cfgCppDaemon: $("cfg-cpp-daemon"),
  cfgRustDaemon: $("cfg-rust-daemon"),
  cfgMetaData: $("cfg-metadata"),
  statusDot: $("status-dot"),
  problemBadge: $("problem-badge"),
  runtimeBadge: $("runtime-badge"),
  statusMsg: $("status-msg"),
  codePane: $("code-pane"),
  codeView: $("code-view"),
  codeEditor: $("code-editor"),
  bpCount: $("bp-count"),
  btnToggleEdit: $("btn-toggle-edit"),
  varList: $("var-list"),
  evalForm: $("eval-form"),
  evalInput: $("eval-input"),
  evalHistory: $("eval-history"),
  testcaseInput: $("testcase-input"),
  resultContainer: $("result-container"),
  resultBanner: $("result-banner"),
  consoleOutput: $("console-output"),
};

const isChromeExtension = typeof chrome !== "undefined" && !!chrome.tabs && !!chrome.runtime?.id;

const state = {
  title: "",
  slug: "",
  language: "javascript",
  code: "",
  metaData: null,
  breakpoints: new Set(),
  activeLine: null,
  activeFunction: "",
  sessionState: "idle", // 'idle' | 'running' | 'paused'
  editing: false,
  stdout: "",
  pendingEvalExpr: null,
  adapter: null,
  adapterKey: "",
  usingCdp: false,
  jsEngine: loadEnginePref(), // 'cdp' | 'interp' | 'auto'
  unkernelConfig: loadUnkernelConfig(),
  // Session generation token: bumped on every Debug/Stop/language switch.
  // Adapter events carry (or are bound to) a generation; stale ones are dropped.
  sessionGen: 0,
  // In-flight Debug boot: prevents double-click from booting two VMs.
  startingSession: false,
};

function loadUnkernelConfig() {
  try {
    const raw = localStorage.getItem("lc_debug_unkernel_cfg");
    if (raw) return { ...DEFAULT_UNKERNEL_CONFIG, ...JSON.parse(raw) };
  } catch {}
  return { ...DEFAULT_UNKERNEL_CONFIG };
}

function saveUnkernelConfig(cfg) {
  state.unkernelConfig = { ...DEFAULT_UNKERNEL_CONFIG, ...cfg };
  try {
    localStorage.setItem("lc_debug_unkernel_cfg", JSON.stringify(state.unkernelConfig));
  } catch {}
}

// ============================================================================
// Status & Controls Rendering
// ============================================================================

function setStatus(dotClass, msg) {
  ui.statusDot.className = `status-dot ${dotClass}`;
  ui.statusMsg.textContent = msg;
}

function updateControls() {
  const paused = state.sessionState === "paused";
  const active = state.sessionState === "running" || paused;
  ui.btnDebug.disabled = active;
  ui.btnContinue.disabled = !paused;
  ui.btnStepOver.disabled = !paused;
  ui.btnStepInto.disabled = !paused;
  ui.btnStepOut.disabled = !paused;
  ui.btnStop.disabled = !active;
  ui.runtimeBadge.textContent =
    state.language === "javascript"
      ? state.usingCdp ? "BrowserJS (Native CDP)" : "BrowserJS"
      : state.language === "typescript"
        ? state.usingCdp ? "BrowserTS (Native CDP)" : "BrowserTS"
        : state.language === "go"
          ? "BrowserGo (WASM)"
          : `unkernel (${state.language})`;
}

// Default Rust starter code (LeetCode's editor prelude is NOT part of the
// user code: TreeNode/ListNode/`struct Solution;` live in the harness).
const RUST_STARTER = `impl Solution {
    pub fn two_sum(nums: Vec<i32>, target: i32) -> Vec<i32> {
        let mut map: HashMap<i32, i32> = HashMap::new();
        for (i, &num) in nums.iter().enumerate() {
            let complement = target - num;
            if let Some(&j) = map.get(&complement) {
                return vec![j, i as i32];
            }
            map.insert(num, i as i32);
        }
        vec![]
    }
}`;

// ============================================================================
// Code Gutter & Breakpoints
// ============================================================================

function renderCodeView() {
  const lines = state.code.split("\n");
  ui.codeView.innerHTML = "";
  const frag = document.createDocumentFragment();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const row = document.createElement("div");
    row.className = "code-line";
    if (state.breakpoints.has(lineNo)) row.classList.add("has-bp");
    if (state.activeLine === lineNo) row.classList.add("active-line");
    row.dataset.line = String(lineNo);

    const gutter = document.createElement("div");
    gutter.className = "gutter";
    gutter.title = `Toggle breakpoint on line ${lineNo}`;

    const dot = document.createElement("span");
    dot.className = "bp-dot";
    const num = document.createElement("span");
    num.textContent = String(lineNo);

    gutter.appendChild(dot);
    gutter.appendChild(num);
    gutter.addEventListener("click", () => toggleBreakpoint(lineNo));

    const text = document.createElement("span");
    text.className = "line-text";
    text.textContent = lines[i] || " ";

    row.appendChild(gutter);
    row.appendChild(text);
    frag.appendChild(row);
  }

  ui.codeView.appendChild(frag);
  ui.bpCount.textContent = `${state.breakpoints.size} breakpoint${state.breakpoints.size === 1 ? "" : "s"}`;

  if (state.activeLine != null) {
    const activeEl = ui.codeView.querySelector(`.code-line[data-line="${state.activeLine}"]`);
    activeEl?.scrollIntoView({ block: "nearest" });
  }
}

function toggleBreakpoint(lineNo) {
  if (state.breakpoints.has(lineNo)) {
    state.breakpoints.delete(lineNo);
  } else {
    state.breakpoints.add(lineNo);
  }
  renderCodeView();
  if (state.adapter && (state.sessionState === "paused" || state.sessionState === "running")) {
    state.adapter.send({
      cmd: "setBreakpoints",
      breakpoints: Array.from(state.breakpoints).sort((a, b) => a - b),
    });
  }
}

function setEditing(editing) {
  state.editing = editing;
  ui.codePane.classList.toggle("editing", editing);
  ui.btnToggleEdit.textContent = editing ? "Done Editing" : "Edit Code";
  if (editing) {
    ui.codeEditor.value = state.code;
    ui.codeEditor.focus();
  } else {
    state.code = ui.codeEditor.value;
    renderCodeView();
  }
}

// ============================================================================
// Variable, TreeNode SVG & ListNode Visual Renderers
// ============================================================================

function renderTreeSvg(treeArr) {
  if (!Array.isArray(treeArr) || treeArr.length === 0) {
    const empty = document.createElement("span");
    empty.className = "val-null";
    empty.textContent = "empty tree";
    return empty;
  }

  // Reconstruct level-order binary tree nodes (matching LeetCode BFS array format).
  const nodes = [];
  const root = { id: 0, val: treeArr[0], left: null, right: null, depth: 0, x: 0 };
  nodes.push(root);
  const q = [root];
  let idx = 1;

  while (q.length > 0 && idx < treeArr.length) {
    const cur = q.shift();
    if (cur.val === "<cycle>") continue;
    if (idx < treeArr.length) {
      const lv = treeArr[idx++];
      if (lv !== null && lv !== undefined) {
        const leftNode = { id: nodes.length, val: lv, left: null, right: null, depth: cur.depth + 1, x: 0 };
        cur.left = leftNode;
        nodes.push(leftNode);
        q.push(leftNode);
      }
    }
    if (idx < treeArr.length) {
      const rv = treeArr[idx++];
      if (rv !== null && rv !== undefined) {
        const rightNode = { id: nodes.length, val: rv, left: null, right: null, depth: cur.depth + 1, x: 0 };
        cur.right = rightNode;
        nodes.push(rightNode);
        q.push(rightNode);
      }
    }
  }

  // In-order x-coordinate assignment for clean non-overlapping layout.
  let order = 0;
  let maxDepth = 0;
  function layout(node) {
    if (!node) return;
    maxDepth = Math.max(maxDepth, node.depth);
    layout(node.left);
    node.x = order++;
    layout(node.right);
  }
  layout(root);

  const nodeR = 14;
  const stepX = 36;
  const stepY = 44;
  const padX = 24;
  const padY = 22;
  const width = Math.max(140, (order - 1) * stepX + padX * 2);
  const height = maxDepth * stepY + padY * 2;

  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("class", "tree-svg");
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

  const cx = (n) => padX + n.x * stepX;
  const cy = (n) => padY + n.depth * stepY;

  // Edges first
  for (const n of nodes) {
    for (const child of [n.left, n.right]) {
      if (!child) continue;
      const line = document.createElementNS(svgNS, "line");
      line.setAttribute("class", "tree-edge");
      line.setAttribute("x1", String(cx(n)));
      line.setAttribute("y1", String(cy(n)));
      line.setAttribute("x2", String(cx(child)));
      line.setAttribute("y2", String(cy(child)));
      svg.appendChild(line);
    }
  }

  // Nodes on top
  for (const n of nodes) {
    const circle = document.createElementNS(svgNS, "circle");
    const isRoot = n.id === 0;
    const isCycle = n.val === "<cycle>";
    circle.setAttribute(
      "class",
      `tree-node-circle${isRoot ? " root" : ""}${isCycle ? " cycle" : ""}`
    );
    circle.setAttribute("cx", String(cx(n)));
    circle.setAttribute("cy", String(cy(n)));
    circle.setAttribute("r", String(nodeR));
    svg.appendChild(circle);

    const text = document.createElementNS(svgNS, "text");
    text.setAttribute("class", "tree-node-text");
    text.setAttribute("x", String(cx(n)));
    text.setAttribute("y", String(cy(n)));
    text.textContent = isCycle ? "↺" : String(n.val);
    svg.appendChild(text);
  }

  return svg;
}

function renderListDiagram(listArr) {
  const wrap = document.createElement("div");
  wrap.className = "list-diagram";

  if (!Array.isArray(listArr) || listArr.length === 0) {
    const nul = document.createElement("span");
    nul.className = "list-null";
    nul.textContent = "null";
    wrap.appendChild(nul);
    return wrap;
  }

  listArr.forEach((item, idx) => {
    if (idx > 0) {
      const arrow = document.createElement("span");
      arrow.className = "list-arrow";
      arrow.textContent = "──▶";
      wrap.appendChild(arrow);
    }

    if (item === "<cycle>" || item === "...") {
      const badge = document.createElement("span");
      badge.className = "list-null";
      badge.textContent = item;
      wrap.appendChild(badge);
      return;
    }

    const box = document.createElement("div");
    box.className = `list-node${idx === 0 ? " head" : ""}`;
    const valEl = document.createElement("span");
    valEl.className = "list-node-val";
    valEl.textContent = String(item);
    const nextEl = document.createElement("span");
    nextEl.className = "list-node-next";
    nextEl.textContent = "•";
    box.appendChild(valEl);
    box.appendChild(nextEl);
    wrap.appendChild(box);
  });

  const last = listArr[listArr.length - 1];
  if (last !== "<cycle>" && last !== "...") {
    const arrow = document.createElement("span");
    arrow.className = "list-arrow";
    arrow.textContent = "──▶";
    const nul = document.createElement("span");
    nul.className = "list-null";
    nul.textContent = "null";
    wrap.appendChild(arrow);
    wrap.appendChild(nul);
  }

  return wrap;
}

function renderValueElement(val) {
  const container = document.createElement("div");

  if (val === null || val === undefined) {
    const s = document.createElement("span");
    s.className = "val-null";
    s.textContent = "null";
    container.appendChild(s);
    return container;
  }

  if (typeof val === "object" && !Array.isArray(val) && val.$type === "TreeNode") {
    const meta = document.createElement("span");
    meta.className = "var-type";
    meta.textContent = `TreeNode(val=${val.val}) ${JSON.stringify(val.tree || [])}`;
    container.appendChild(meta);

    const viz = document.createElement("div");
    viz.className = "viz-box";
    viz.appendChild(renderTreeSvg(val.tree || [val.val]));
    container.appendChild(viz);
    return container;
  }

  if (typeof val === "object" && !Array.isArray(val) && val.$type === "ListNode") {
    const meta = document.createElement("span");
    meta.className = "var-type";
    meta.textContent = `ListNode(val=${val.val})`;
    container.appendChild(meta);

    const viz = document.createElement("div");
    viz.className = "viz-box";
    viz.appendChild(renderListDiagram(val.list || [val.val]));
    container.appendChild(viz);
    return container;
  }

  const span = document.createElement("span");
  if (typeof val === "number") {
    span.className = "val-num";
    span.textContent = String(val);
  } else if (typeof val === "boolean") {
    span.className = "val-bool";
    span.textContent = String(val);
  } else if (typeof val === "string") {
    span.className = "val-str";
    span.textContent = JSON.stringify(val);
  } else {
    span.className = "val-json";
    span.textContent = JSON.stringify(val);
  }
  container.appendChild(span);
  return container;
}

function renderVariables(locals) {
  ui.varList.innerHTML = "";
  const entries = Object.entries(locals || {});
  if (entries.length === 0) {
    ui.varList.innerHTML = `<div class="empty-state">No local variables in current frame.</div>`;
    return;
  }

  for (const [name, val] of entries) {
    const card = document.createElement("div");
    card.className = "var-card";

    const isRich =
      val && typeof val === "object" && !Array.isArray(val) &&
      (val.$type === "TreeNode" || val.$type === "ListNode");

    const row = document.createElement("div");
    row.className = "var-row";
    const nameEl = document.createElement("span");
    nameEl.className = "var-name";
    nameEl.textContent = name;
    row.appendChild(nameEl);

    if (!isRich) {
      const eq = document.createElement("span");
      eq.className = "var-type";
      eq.textContent = "=";
      row.appendChild(eq);
      row.appendChild(renderValueElement(val));
      card.appendChild(row);
    } else {
      card.appendChild(row);
      card.appendChild(renderValueElement(val));
    }

    ui.varList.appendChild(card);
  }
}

function appendEvalResult(expr, ev) {
  const empty = ui.evalHistory.querySelector(".empty-state");
  if (empty) empty.remove();

  const item = document.createElement("div");
  item.className = "eval-item";

  const exprEl = document.createElement("div");
  exprEl.className = "eval-expr";
  exprEl.textContent = `> ${expr}`;
  item.appendChild(exprEl);

  if (ev.error) {
    const errEl = document.createElement("div");
    errEl.className = "eval-err";
    errEl.textContent = `Error: ${ev.error}`;
    item.appendChild(errEl);
  } else {
    item.appendChild(renderValueElement(ev.result));
  }

  ui.evalHistory.prepend(item);
}

// ============================================================================
// Adapter Lifecycle & Unified JSON Protocol Event Handler
// ============================================================================

async function ensureAdapter() {
  // Effective JS engine for JS/TS: explicit pref, or auto => CDP when the
  // debugger permission is already granted (never prompts from "auto").
  let useCdp = false;
  if (state.language === "javascript" || state.language === "typescript") {
    if (state.jsEngine === "cdp") useCdp = true;
    else if (state.jsEngine === "auto") useCdp = isChromeExtension && (await debuggerPermissionGranted());
  }

  const key =
    state.language === "javascript"
      ? useCdp ? "js-cdp" : "js"
      : state.language === "typescript"
        ? useCdp ? "ts-cdp" : "ts"
        : state.language === "go"
          ? `go:${state.unkernelConfig.goWasmUrl}`
          : `unkernel:${state.language}:${state.unkernelConfig.sdkUrl}:${state.unkernelConfig.distroUrl}`;

  // Reuse a live adapter (keeps the resident unkernel daemon / Go runtime warm).
  // Rebind it to the current generation so its events for the new run are accepted.
  if (state.adapter && state.adapterKey === key && state.adapter.ready && state.adapter.sessionGen !== -1) {
    state.adapter.sessionGen = state.sessionGen;
    state.reusedAdapterStart = true;
    return state.adapter;
  }

  if (state.adapter) {
    state.adapter.sessionGen = -1; // orphan: its events are now stale
    await state.adapter.dispose();
    state.adapter = null;
  }

  const gen = state.sessionGen;
  state.reusedAdapterStart = false;
  // Tag events with the adapter's *current* generation: it is rebound on reuse
  // and set to -1 when orphaned, so stale events are dropped either way.
  let adapterRef = null;
  const onEvent = (ev) => handleAdapterEvent({ ...ev, sessionGen: adapterRef ? adapterRef.sessionGen : gen });

  const adapter =
    state.language === "javascript" || state.language === "typescript"
      ? useCdp
        ? (state.usingCdp = true, new CdpJsAdapter(onEvent, { isTypeScript: state.language === "typescript" }))
        : (state.usingCdp = false, new BrowserJsAdapter(onEvent, { isTypeScript: state.language === "typescript" }))
      : state.language === "go"
        ? new (await loadGoAdapter())(onEvent, { wasmUrl: state.unkernelConfig.goWasmUrl })
        : new UnkernelAdapter(onEvent, {
            language: state.language,
            config: state.unkernelConfig,
          });

  adapter.sessionGen = gen;
  adapterRef = adapter;
  // If the generation moved on while we were booting (Stop pressed or another
  // Debug clicked), abandon this adapter instead of attaching it.
  if (state.sessionGen !== gen) {
    await adapter.dispose();
    throw new Error("Session cancelled.");
  }
  state.adapter = adapter;
  state.adapterKey = key;
  await adapter.init();
  if (state.sessionGen !== gen) {
    adapter.sessionGen = -1;
    await adapter.dispose();
    if (state.adapter === adapter) {
      state.adapter = null;
      state.adapterKey = "";
    }
    throw new Error("Session cancelled.");
  }
  return adapter;
}

function handleAdapterEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  // Drop stale events from an old adapter/session (after Stop, restart or a
  // language switch): only events from the current generation reach the UI.
  if (ev.sessionGen !== undefined && ev.sessionGen !== state.sessionGen) return;
  // A reused adapter may first report the end of the run that the new `start`
  // interrupted ("Stopped by user"); that belongs to the previous session.
  if (state.reusedAdapterStart && ev.event !== "status") {
    const interrupted = ev.event === "exited" && ev.error === "Stopped by user";
    if (ev.event !== "ready") state.reusedAdapterStart = false;
    if (interrupted) return;
  }
  if (state.adapter && ev.sessionGen === undefined) {
    // Adapters that do not tag events are still filtered by which adapter is
    // bound to the current generation.
    if (state.adapter.sessionGen !== undefined && state.adapter.sessionGen !== state.sessionGen) return;
  }

  switch (ev.event) {
    case "ready":
      setStatus("ready", `${ui.runtimeBadge.textContent} ready.`);
      break;

    case "status":
      setStatus("running", ev.message || "Working...");
      break;

    case "stopped":
      state.sessionState = "paused";
      state.activeLine = ev.line ?? null;
      state.activeFunction = ev.function || "";
      if (ev.stdout) {
        state.stdout += ev.stdout;
        ui.consoleOutput.textContent = state.stdout;
      }
      renderCodeView();
      renderVariables(ev.locals);
      updateControls();
      setStatus("paused", `Paused at ${state.activeFunction || "<frame>"} : line ${state.activeLine}`);
      break;

    case "evalResult": {
      const expr = state.pendingEvalExpr ?? "";
      state.pendingEvalExpr = null;
      appendEvalResult(expr, ev);
      break;
    }

    case "exited":
      state.sessionState = "idle";
      state.activeLine = null;
      if (ev.stdout) {
        state.stdout += ev.stdout;
        ui.consoleOutput.textContent = state.stdout;
      }
      renderCodeView();
      updateControls();

      ui.resultContainer.style.display = "block";
      ui.resultBanner.innerHTML = "";
      if (ev.error) {
        ui.resultBanner.className = "result-banner err";
        ui.resultBanner.textContent = `Error: ${ev.error}`;
        setStatus("error", `Exited with error: ${ev.error}`);
      } else {
        ui.resultBanner.className = "result-banner ok";
        const label = document.createElement("div");
        label.textContent = `Return: ${JSON.stringify(ev.returnValue)}`;
        ui.resultBanner.appendChild(label);
        if (state.metaData?.return?.type === "TreeNode" && Array.isArray(ev.returnValue)) {
          const viz = document.createElement("div");
          viz.className = "viz-box";
          viz.appendChild(renderTreeSvg(ev.returnValue));
          ui.resultBanner.appendChild(viz);
        } else if (state.metaData?.return?.type === "ListNode" && Array.isArray(ev.returnValue)) {
          const viz = document.createElement("div");
          viz.className = "viz-box";
          viz.appendChild(renderListDiagram(ev.returnValue));
          ui.resultBanner.appendChild(viz);
        }
        setStatus("ready", `Finished. Return = ${JSON.stringify(ev.returnValue)}`);
      }
      break;

    case "error":
      state.sessionState = "idle";
      state.activeLine = null;
      renderCodeView();
      updateControls();
      setStatus("error", ev.message || "Unknown adapter error");
      break;
  }
}

// ============================================================================
// Actions: Start, Step, Sync, Presets
// ============================================================================

async function startDebugSession() {
  // In-flight guard: a double-click on Debug must not boot two VMs.
  if (state.startingSession) return;
  if (state.editing) setEditing(false);

  // Sync metaData from settings textarea if edited
  try {
    const rawMeta = ui.cfgMetaData.value.trim();
    if (rawMeta) state.metaData = JSON.parse(rawMeta);
  } catch (err) {
    setStatus("error", `Invalid metaData JSON: ${err.message}`);
    return;
  }

  state.startingSession = true;
  state.sessionGen++; // invalidate any previous session's events
  state.stdout = "";
  ui.consoleOutput.textContent = "";
  ui.resultContainer.style.display = "none";
  ui.varList.innerHTML = `<div class="empty-state">Running...</div>`;
  state.sessionState = "running";
  state.activeLine = null;
  renderCodeView();
  updateControls();
  setStatus("running", "Starting debug session...");

  const gen = state.sessionGen;
  try {
    const adapter = await ensureAdapter();
    if (gen !== state.sessionGen) return; // cancelled meanwhile (Stop / restart)
    await adapter.send({
      cmd: "start",
      metaData: state.metaData || {},
      code: state.code,
      testCase: ui.testcaseInput.value,
      breakpoints: Array.from(state.breakpoints).sort((a, b) => a - b),
    });
  } catch (err) {
    if (gen === state.sessionGen) {
      state.sessionState = "idle";
      updateControls();
      setStatus("error", err?.message || String(err));
    }
  } finally {
    state.startingSession = false;
  }
}

async function sendStepCommand(cmd) {
  if (!state.adapter) return;
  if (cmd === "quit") {
    // Bump the generation first: every event the adapter still emits (its own
    // exited/error, a slow boot's ready/stopped) becomes stale and is dropped.
    state.sessionGen++;
    if (state.adapter) state.adapter.sessionGen = -1;
    try {
      await state.adapter.send({ cmd: "quit" });
    } catch {}
    if (state.adapter) {
      const dying = state.adapter;
      state.adapter = null;
      state.adapterKey = "";
      // Dispose asynchronously: a boot still in progress is torn down.
      dying.dispose().catch(() => {});
    }
    state.sessionState = "idle";
    state.activeLine = null;
    renderCodeView();
    updateControls();
    setStatus("ready", "Stopped.");
    return;
  }
  state.sessionState = "running";
  updateControls();
  setStatus("running", `Executing ${cmd}...`);
  await state.adapter.send({ cmd });
}

function loadProblemData(data) {
  state.title = data.title || data.slug || "Untitled";
  state.slug = data.slug || "";
  state.metaData = data.metaData || null;
  state.code = data.code || "";
  if (data.language) {
    state.language = data.language;
    ui.langSelect.value = data.language;
  }
  const isJsLang = state.language === "javascript" || state.language === "typescript";
  ui.jsEngineSelect.style.display = isJsLang ? "inline-block" : "none";
  state.breakpoints = new Set(Array.isArray(data.breakpoints) ? data.breakpoints : []);
  state.activeLine = null;
  state.sessionState = "idle";

  ui.problemBadge.textContent = state.title;
  ui.testcaseInput.value = data.testCase || "";
  ui.cfgMetaData.value = state.metaData ? JSON.stringify(state.metaData, null, 2) : "";
  ui.codeEditor.value = state.code;
  ui.consoleOutput.textContent = "";
  ui.resultContainer.style.display = "none";

  renderCodeView();
  updateControls();
}

async function syncFromLeetCode() {
  if (!isChromeExtension) {
    // In standalone preview mode, reload the selected preset.
    const key = ui.presetSelect.value || "twoSum";
    loadProblemData(PRESETS[key]);
    setStatus("ready", `Loaded standalone preset: ${PRESETS[key].title}`);
    return;
  }

  setStatus("running", "Syncing from active LeetCode tab...");
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      setStatus("error", "No active tab found.");
      return;
    }
    const res = await chrome.tabs.sendMessage(tab.id, { type: "GET_PROBLEM_STATE" });
    if (!res?.ok) {
      setStatus("error", res?.error || "Could not read LeetCode problem. Open a leetcode.com/problems/* page.");
      return;
    }
    loadProblemData({
      title: res.questionId ? `${res.questionId}. ${res.title}` : res.title,
      slug: res.slug,
      metaData: res.metaData,
      code: res.code,
      language: ["javascript", "typescript", "python", "go", "java", "cpp", "c", "rust"].includes(res.language)
        ? res.language
        : "python",
      testCase: res.testCase,
      breakpoints: [],
    });
    const warn = res.warnings?.length ? ` (${res.warnings[0]})` : "";
    setStatus("ready", `Synced ${res.title}${warn}`);
  } catch (err) {
    setStatus(
      "error",
      `Sync failed: ${err.message}. Reload the LeetCode tab or paste code manually via Edit Code.`
    );
  }
}

// ============================================================================
// Event Listeners & Initialization
// ============================================================================

function hydrateSettingsInputs() {
  ui.cfgSdkUrl.value = state.unkernelConfig.sdkUrl || "";
  ui.cfgDistroUrl.value = state.unkernelConfig.distroUrl || "";
  ui.cfgKernelUrl.value = state.unkernelConfig.kernelUrl || "";
  ui.cfgWispUrl.value = state.unkernelConfig.wispUrl || "";
  ui.cfgPyDaemon.value = state.unkernelConfig.pythonDaemonPath || "/opt/lc-debug/dbg_daemon.py";
  ui.cfgCppDaemon.value = state.unkernelConfig.cppDaemonPath || "/opt/lc-debug/gdb_daemon.py";
  ui.cfgRustDaemon.value = state.unkernelConfig.rustDaemonPath || "/opt/lc-debug/gdb_daemon.py";
}

function initUI() {
  hydrateSettingsInputs();

  // Tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $(`tab-${btn.dataset.tab}`)?.classList.add("active");
    });
  });

  ui.btnSync.addEventListener("click", syncFromLeetCode);
  ui.presetSelect.addEventListener("change", () => {
    const p = PRESETS[ui.presetSelect.value];
    if (p) {
      loadProblemData(p);
      setStatus("ready", `Loaded preset: ${p.title}`);
    }
  });

  ui.langSelect.addEventListener("change", () => {
    state.language = ui.langSelect.value;
    // Engine selector only applies to JS/TS.
    const isJs = state.language === "javascript" || state.language === "typescript";
    ui.jsEngineSelect.style.display = isJs ? "inline-block" : "none";
    // Rust starter: LeetCode's Rust shape (impl Solution only) when the
    // buffer is empty or from another language's template.
    if (state.language === "rust" && !state.code.trim().includes("impl Solution")) {
      state.code = RUST_STARTER;
      ui.codeEditor.value = state.code;
    }
    // Switching adapters invalidates the old session's events and any boot
    // still in flight for it.
    state.sessionGen++;
    if (state.adapter) {
      state.adapter.sessionGen = -1;
      const dying = state.adapter;
      state.adapter = null;
      state.adapterKey = "";
      dying.dispose().catch(() => {});
    }
    state.sessionState = "idle";
    state.activeLine = null;
    renderCodeView();
    updateControls();
  });

  ui.btnDebug.addEventListener("click", startDebugSession);

  // JS engine selector: switching engines drops the active session.
  ui.jsEngineSelect.value = state.jsEngine;
  ui.jsEngineSelect.addEventListener("change", async () => {
    state.jsEngine = ui.jsEngineSelect.value;
    saveEnginePref(state.jsEngine);
    // "cdp" needs the debugger permission; request it right here (this change
    // handler runs inside a user gesture). If declined, revert to Interpreter.
    if (state.jsEngine === "cdp" && isChromeExtension && !(await debuggerPermissionGranted())) {
      let ok = false;
      try {
        ok = await chrome.permissions.request({ permissions: ["debugger"] });
      } catch {}
      if (!ok) {
        state.jsEngine = "interp";
        ui.jsEngineSelect.value = "interp";
        saveEnginePref("interp");
        setStatus("ready", 'Debugger permission declined — JS engine set to Interpreter.');
      }
    }
    state.sessionGen++;
    if (state.adapter) {
      state.adapter.sessionGen = -1;
      const dying = state.adapter;
      state.adapter = null;
      state.adapterKey = "";
      dying.dispose().catch(() => {});
    }
    state.sessionState = "idle";
    state.activeLine = null;
    renderCodeView();
    updateControls();
  });
  ui.btnContinue.addEventListener("click", () => sendStepCommand("continue"));
  ui.btnStepOver.addEventListener("click", () => sendStepCommand("stepOver"));
  ui.btnStepInto.addEventListener("click", () => sendStepCommand("stepInto"));
  ui.btnStepOut.addEventListener("click", () => sendStepCommand("stepOut"));
  ui.btnStop.addEventListener("click", () => sendStepCommand("quit"));

  ui.btnToggleEdit.addEventListener("click", () => setEditing(!state.editing));
  ui.btnSettings.addEventListener("click", () => ui.settingsDrawer.classList.toggle("open"));

  ui.btnSaveSettings.addEventListener("click", () => {
    saveUnkernelConfig({
      sdkUrl: ui.cfgSdkUrl.value.trim(),
      distroUrl: ui.cfgDistroUrl.value.trim(),
      kernelUrl: ui.cfgKernelUrl.value.trim(),
      wispUrl: ui.cfgWispUrl.value.trim(),
      pythonDaemonPath: ui.cfgPyDaemon.value.trim() || "/opt/lc-debug/dbg_daemon.py",
      cppDaemonPath: ui.cfgCppDaemon.value.trim() || "/opt/lc-debug/gdb_daemon.py",
      rustDaemonPath: ui.cfgRustDaemon.value.trim() || "/opt/lc-debug/gdb_daemon.py",
    });
    try {
      const rawMeta = ui.cfgMetaData.value.trim();
      if (rawMeta) state.metaData = JSON.parse(rawMeta);
    } catch (err) {
      setStatus("error", `Invalid metaData JSON: ${err.message}`);
      return;
    }
    ui.settingsDrawer.classList.remove("open");
    setStatus("ready", "Settings saved.");
  });

  ui.evalForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const expr = ui.evalInput.value.trim();
    if (!expr) return;
    if (state.sessionState !== "paused" || !state.adapter) {
      appendEvalResult(expr, { error: "Pause at a breakpoint or step before evaluating." });
      return;
    }
    state.pendingEvalExpr = expr;
    await state.adapter.send({ cmd: "eval", expr });
    ui.evalInput.select();
  });

  // Keyboard shortcuts (F8, F10, F11, Shift+F11)
  window.addEventListener("keydown", (e) => {
    if (state.sessionState !== "paused") return;
    if (e.key === "F8") {
      e.preventDefault();
      sendStepCommand("continue");
    } else if (e.key === "F10") {
      e.preventDefault();
      sendStepCommand("stepOver");
    } else if (e.key === "F11") {
      e.preventDefault();
      sendStepCommand(e.shiftKey ? "stepOut" : "stepInto");
    }
  });

  // Standalone mode vs Chrome Extension mode
  if (!isChromeExtension) {
    ui.btnSync.style.display = "none";
    ui.presetSelect.style.display = "inline-block";
    const initialKey = new URLSearchParams(window.location.search).get("preset") || "invertTree";
    const preset = PRESETS[initialKey] || PRESETS.invertTree;
    ui.presetSelect.value = PRESETS[initialKey] ? initialKey : "invertTree";
    loadProblemData(preset);
    setStatus("ready", `Standalone preview ready (${preset.title}). Press ▶ Debug to step & inspect!`);
  } else {
    // Preload twoSum as a helpful default until user clicks Sync LeetCode.
    loadProblemData(PRESETS.twoSum);
    setStatus("ready", "Ready. Open a LeetCode problem and click Sync LeetCode, or press ▶ Debug.");
  }
}

initUI();
