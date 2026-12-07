// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Native in-page LeetCode Debugger UI:
//   - Injects a native Debug button into LeetCode's top toolbar (next to Run/Submit)
//   - Injects a native "调试 / Debug" tab & Shadow DOM Debug Panel into LeetCode's
//     bottom-right Testcase/Result panel (with docked-drawer fallback)
//   - Syncs breakpoints & active-line highlight directly with LeetCode's Monaco editor
//   - Streams Unified JSON Debug Protocol over chrome.runtime.connect("lc-debug-native")

(() => {
  if (window.__LC_DEBUG_NATIVE_UI__) return;
  window.__LC_DEBUG_NATIVE_UI__ = true;

  const isZh = window.location.hostname.endsWith(".cn") || (document.documentElement.lang || "").startsWith("zh");
  const L = {
    debugBtn: "Debug",
    tabTitle: isZh ? "调试" : "Debug",
    noVars: isZh ? "当前栈帧暂无局部变量" : "No local variables in current frame.",
    idleHint: isZh
      ? "点击代码行号左侧打断点，点击顶部 Debug 开始本地单步调试（无需手动 Sync）"
      : "Click the Monaco gutter to set breakpoints, then press Debug in the top bar.",
    running: isZh ? "正在启动调试..." : "Starting debug session...",
    stopped: isZh ? "已停止" : "Stopped.",
    evalPlaceholder: isZh ? "暂停时输入表达式求值 (Enter)..." : "Evaluate expression while paused (Enter)...",
    evalNeedPause: isZh ? "请先在断点或单步处暂停后再求值。" : "Pause at a breakpoint or step before evaluating.",
    varsTitle: isZh ? "变量" : "Variables",
    watchTitle: isZh ? "表达式求值" : "Evaluate",
    consoleTitle: isZh ? "输出 & 结果" : "Output & Result",
    bps: (n) => (isZh ? `${n} 个断点` : `${n} bp${n === 1 ? "" : "s"}`),
  };

  // ==========================================================================
  // State
  // ==========================================================================

  const state = {
    slug: "",
    metaData: null,
    language: "javascript",
    breakpoints: [],
    activeLine: null,
    activeFunction: "",
    sessionState: "idle", // "idle" | "running" | "paused"
    runtimeLabel: "",
    statusClass: "ready",
    statusText: L.idleHint,
    stdout: "",
    pendingEvalExpr: null,
    sessionGen: 0,
    starting: false,
    panelOpen: false,
    usingFallbackDrawer: false,
  };

  let port = null;
  let topBtnEl = null;
  let tabBtnEl = null;
  let panelHostEl = null;
  let shadowRoot = null;
  let dom = null;
  let observedTabbar = null;

  // ==========================================================================
  // Visualizers (TreeNode SVG + ListNode Box-and-Arrow + Values)
  // ==========================================================================

  function renderTreeSvg(treeArr) {
    if (!Array.isArray(treeArr) || treeArr.length === 0) {
      const empty = document.createElement("span");
      empty.className = "val-null";
      empty.textContent = "empty tree";
      return empty;
    }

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

    const nodeR = 13;
    const stepX = 34;
    const stepY = 40;
    const padX = 22;
    const padY = 20;
    const width = Math.max(120, (order - 1) * stepX + padX * 2);
    const height = maxDepth * stepY + padY * 2;

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "tree-svg");
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

    const cx = (n) => padX + n.x * stepX;
    const cy = (n) => padY + n.depth * stepY;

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

    for (const n of nodes) {
      const circle = document.createElementNS(svgNS, "circle");
      const isRoot = n.id === 0;
      const isCycle = n.val === "<cycle>";
      circle.setAttribute("class", `tree-node-circle${isRoot ? " root" : ""}${isCycle ? " cycle" : ""}`);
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
        arrow.textContent = "→";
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
      arrow.textContent = "→";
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
      meta.textContent = `TreeNode(${val.val}) ${JSON.stringify(val.tree || [])}`;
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
      meta.textContent = `ListNode(${val.val})`;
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

  // ==========================================================================
  // Background Port Communication
  // ==========================================================================

  function ensurePort() {
    if (port) return port;
    port = chrome.runtime.connect({ name: "lc-debug-native" });
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "RUNTIME_INFO") {
        state.runtimeLabel = msg.runtime || "";
        updatePanelControls();
        return;
      }
      if (msg.type === "EVENT") {
        handleAdapterEvent(msg.event);
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      if (state.sessionState !== "idle") {
        state.sessionState = "idle";
        setMonacoActiveLine(null);
        updatePanelControls();
      }
    });
    return port;
  }

  function sendPortCmd(cmd, payload = {}) {
    const p = ensurePort();
    p.postMessage({ cmd, payload });
  }

  // ==========================================================================
  // Monaco Bridge Sync
  // ==========================================================================

  function initMonacoBridge() {
    window.__LC_DEBUG_CONTENT__?.ensurePageBridge?.();
    window.postMessage({ type: "LC_DEBUG_INIT_MONACO" }, "*");
  }

  function setMonacoActiveLine(line) {
    state.activeLine = line;
    window.postMessage({ type: "LC_DEBUG_SET_ACTIVE_LINE", line }, "*");
  }

  function resetMonacoBridge() {
    state.breakpoints = [];
    state.activeLine = null;
    window.postMessage({ type: "LC_DEBUG_RESET" }, "*");
    updatePanelControls();
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "LC_DEBUG_BREAKPOINTS_CHANGED") {
      state.breakpoints = Array.isArray(msg.breakpoints) ? msg.breakpoints : [];
      updatePanelControls();
      if (state.sessionState === "paused" || state.sessionState === "running") {
        sendPortCmd("setBreakpoints", { breakpoints: state.breakpoints });
      }
    } else if (msg.type === "LC_DEBUG_MONACO_ATTACHED") {
      if (Array.isArray(msg.breakpoints)) {
        state.breakpoints = msg.breakpoints;
        updatePanelControls();
      }
    }
  });

  // ==========================================================================
  // Debug Actions & Event Handling
  // ==========================================================================

  function setStatus(cls, text) {
    state.statusClass = cls;
    state.statusText = text;
    if (dom) {
      dom.statusDot.className = `status-dot ${cls}`;
      dom.statusMsg.textContent = text;
    }
  }

  function updatePanelControls() {
    const paused = state.sessionState === "paused";
    const active = state.sessionState === "running" || paused;

    if (topBtnEl) {
      topBtnEl.classList.toggle("lc-dbg-active", active);
      topBtnEl.classList.toggle("lc-dbg-paused", paused);
      const label = topBtnEl.querySelector(".lc-dbg-btn-label");
      if (label) {
        label.textContent = paused ? "Paused" : active ? "Running..." : L.debugBtn;
      }
    }

    if (tabBtnEl) {
      tabBtnEl.classList.toggle("lc-dbg-tab-running", active);
      const badge = tabBtnEl.querySelector(".lc-dbg-tab-dot");
      if (badge) {
        badge.style.display = active ? "inline-block" : "none";
        badge.style.background = paused ? "#f59e0b" : "#22c55e";
      }
    }

    if (!dom) return;
    dom.btnDebug.disabled = active;
    dom.btnContinue.disabled = !paused;
    dom.btnStepOver.disabled = !paused;
    dom.btnStepInto.disabled = !paused;
    dom.btnStepOut.disabled = !paused;
    dom.btnStop.disabled = !active;
    dom.bpBadge.textContent = L.bps(state.breakpoints.length);
    dom.runtimeBadge.textContent = state.runtimeLabel || state.language || "ready";
  }

  function renderVariables(locals) {
    if (!dom) return;
    dom.varList.innerHTML = "";
    const entries = Object.entries(locals || {});
    if (entries.length === 0) {
      dom.varList.innerHTML = `<div class="empty-state">${L.noVars}</div>`;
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
        eq.className = "var-eq";
        eq.textContent = "=";
        row.appendChild(eq);
        row.appendChild(renderValueElement(val));
        card.appendChild(row);
      } else {
        card.appendChild(row);
        card.appendChild(renderValueElement(val));
      }
      dom.varList.appendChild(card);
    }
  }

  function appendEvalResult(expr, ev) {
    if (!dom) return;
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
    dom.evalHistory.prepend(item);
  }

  function handleAdapterEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    switch (ev.event) {
      case "ready":
        setStatus("ready", `${state.runtimeLabel || state.language} ready.`);
        break;
      case "status":
        setStatus("running", ev.message || "Working...");
        break;
      case "stopped":
        state.sessionState = "paused";
        state.activeFunction = ev.function || "";
        setMonacoActiveLine(ev.line ?? null);
        if (ev.stdout) {
          state.stdout += ev.stdout;
          if (dom) dom.consoleOutput.textContent = state.stdout;
        }
        renderVariables(ev.locals);
        updatePanelControls();
        setStatus("paused", `Paused at ${state.activeFunction || "<frame>"} : line ${ev.line}`);
        break;
      case "evalResult": {
        const expr = state.pendingEvalExpr ?? "";
        state.pendingEvalExpr = null;
        appendEvalResult(expr, ev);
        break;
      }
      case "exited":
        state.sessionState = "idle";
        setMonacoActiveLine(null);
        if (ev.stdout) {
          state.stdout += ev.stdout;
          if (dom) dom.consoleOutput.textContent = state.stdout;
        }
        updatePanelControls();
        if (dom) {
          dom.resultBanner.style.display = "block";
          dom.resultBanner.innerHTML = "";
          if (ev.error) {
            dom.resultBanner.className = "result-banner err";
            dom.resultBanner.textContent = `Error: ${ev.error}`;
            setStatus("error", `Error: ${ev.error}`);
          } else {
            dom.resultBanner.className = "result-banner ok";
            const label = document.createElement("div");
            label.textContent = `Return: ${JSON.stringify(ev.returnValue)}`;
            dom.resultBanner.appendChild(label);
            if (state.metaData?.return?.type === "TreeNode" && Array.isArray(ev.returnValue)) {
              const viz = document.createElement("div");
              viz.className = "viz-box";
              viz.appendChild(renderTreeSvg(ev.returnValue));
              dom.resultBanner.appendChild(viz);
            } else if (state.metaData?.return?.type === "ListNode" && Array.isArray(ev.returnValue)) {
              const viz = document.createElement("div");
              viz.className = "viz-box";
              viz.appendChild(renderListDiagram(ev.returnValue));
              dom.resultBanner.appendChild(viz);
            }
            setStatus("ready", `Finished. Return = ${JSON.stringify(ev.returnValue)}`);
          }
        }
        break;
      case "error":
        state.sessionState = "idle";
        setMonacoActiveLine(null);
        updatePanelControls();
        setStatus("error", ev.message || "Unknown debugger error");
        break;
    }
  }

  async function startNativeDebug() {
    if (state.starting) return;
    ensureMounted();
    openDebugPanel();

    state.starting = true;
    state.sessionGen++;
    state.stdout = "";
    state.sessionState = "running";
    setMonacoActiveLine(null);
    if (dom) {
      dom.consoleOutput.textContent = "";
      dom.resultBanner.style.display = "none";
      dom.varList.innerHTML = `<div class="empty-state">${L.running}</div>`;
    }
    updatePanelControls();
    setStatus("running", L.running);

    try {
      const contentApi = window.__LC_DEBUG_CONTENT__;
      if (!contentApi?.getProblemState) {
        throw new Error("LeetCode page extractor not ready.");
      }
      const prob = await contentApi.getProblemState();
      if (!prob?.ok) {
        throw new Error(prob?.error || "Failed to read LeetCode problem state.");
      }
      state.metaData = prob.metaData || {};
      state.language = prob.language || "javascript";

      // Read optional user preferences saved in chrome.storage.local
      let jsEngine = "auto";
      let config = null;
      try {
        const stored = await chrome.storage.local.get(["lc_debug_js_engine", "lc_debug_unkernel_cfg"]);
        if (stored?.lc_debug_js_engine) jsEngine = stored.lc_debug_js_engine;
        if (stored?.lc_debug_unkernel_cfg) config = stored.lc_debug_unkernel_cfg;
      } catch {}

      sendPortCmd("start", {
        language: state.language,
        jsEngine,
        metaData: state.metaData,
        code: prob.code || "",
        testCase: prob.testCase || "",
        breakpoints: state.breakpoints,
        config,
      });
    } catch (err) {
      state.sessionState = "idle";
      updatePanelControls();
      setStatus("error", err?.message || String(err));
    } finally {
      state.starting = false;
    }
  }

  function sendStepCommand(cmd) {
    if (cmd === "quit") {
      sendPortCmd("quit");
      state.sessionState = "idle";
      setMonacoActiveLine(null);
      updatePanelControls();
      setStatus("ready", L.stopped);
      return;
    }
    if (state.sessionState !== "paused") return;
    state.sessionState = "running";
    updatePanelControls();
    setStatus("running", `Executing ${cmd}...`);
    sendPortCmd(cmd);
  }

  // ==========================================================================
  // Shadow DOM Panel Builder
  // ==========================================================================

  function isDarkTheme() {
    if (document.documentElement.classList.contains("dark")) return true;
    const bg = getComputedStyle(document.body).backgroundColor || "";
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) {
      const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
      return lum < 128;
    }
    return true;
  }

  function buildPanelShadowDom(host) {
    const root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host {
        --bg: #1a1a1a;
        --bg-elev: #262626;
        --bg-card: #222222;
        --border: rgba(255, 255, 255, 0.1);
        --text: #eff1f6;
        --text-dim: #9ca3af;
        --accent: #f59e0b;
        --green: #22c55e;
        --red: #ef4444;
        --blue: #60a5fa;
        --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        background: var(--bg);
        color: var(--text);
        font-family: var(--sans);
        font-size: 12px;
        box-sizing: border-box;
        overflow: hidden;
      }
      :host(.light) {
        --bg: #ffffff;
        --bg-elev: #f7f8fa;
        --bg-card: #f3f4f6;
        --border: rgba(0, 0, 0, 0.1);
        --text: #1f2937;
        --text-dim: #6b7280;
        --blue: #2563eb;
      }
      * { box-sizing: border-box; }
      .bar {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 10px;
        background: var(--bg-elev);
        border-bottom: 1px solid var(--border);
        flex-shrink: 0;
        flex-wrap: wrap;
      }
      .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        height: 24px;
        padding: 0 8px;
        border-radius: 5px;
        border: 1px solid var(--border);
        background: var(--bg-card);
        color: var(--text);
        font-size: 12px;
        cursor: pointer;
        user-select: none;
      }
      .btn:hover:not(:disabled) { border-color: rgba(255,255,255,0.28); filter: brightness(1.12); }
      .btn:disabled { opacity: 0.4; cursor: not-allowed; }
      .btn-run { background: #16a34a; border-color: #16a34a; color: #fff; font-weight: 600; }
      .btn-stop { color: var(--red); }
      .btn-icon { width: 26px; padding: 0; font-size: 13px; }
      .badge {
        font-size: 11px;
        padding: 2px 7px;
        border-radius: 999px;
        background: rgba(255,255,255,0.08);
        color: var(--text-dim);
        font-family: var(--mono);
      }
      :host(.light) .badge { background: rgba(0,0,0,0.06); }
      .badge.accent { color: var(--accent); background: rgba(245, 158, 11, 0.14); }
      .status-wrap {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-left: auto;
        min-width: 0;
        max-width: 45%;
      }
      .status-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex-shrink: 0;
        background: var(--green);
      }
      .status-dot.running { background: var(--blue); }
      .status-dot.paused { background: var(--accent); }
      .status-dot.error { background: var(--red); }
      .status-msg {
        color: var(--text-dim);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        font-size: 11px;
      }
      .close-btn {
        display: none;
        margin-left: 4px;
      }
      :host(.drawer-mode) .close-btn { display: inline-flex; }
      .body {
        display: grid;
        grid-template-columns: 1.2fr 1fr;
        gap: 0;
        flex: 1;
        min-height: 0;
        overflow: hidden;
      }
      .col {
        display: flex;
        flex-direction: column;
        min-height: 0;
        overflow: hidden;
      }
      .col + .col {
        border-left: 1px solid var(--border);
      }
      .sec-title {
        font-size: 11px;
        font-weight: 600;
        color: var(--text-dim);
        text-transform: uppercase;
        letter-spacing: 0.04em;
        padding: 6px 10px 4px;
        flex-shrink: 0;
      }
      .scroll {
        flex: 1;
        overflow: auto;
        padding: 4px 10px 8px;
      }
      .empty-state {
        color: var(--text-dim);
        font-size: 12px;
        padding: 8px 2px;
      }
      .var-card {
        background: var(--bg-card);
        border: 1px solid var(--border);
        border-radius: 6px;
        padding: 5px 8px;
        margin-bottom: 6px;
        font-family: var(--mono);
        font-size: 12px;
      }
      .var-row {
        display: flex;
        align-items: baseline;
        gap: 6px;
        flex-wrap: wrap;
      }
      .var-name { color: #93c5fd; font-weight: 600; }
      :host(.light) .var-name { color: #1d4ed8; }
      .var-eq, .var-type { color: var(--text-dim); font-size: 11px; }
      .val-num { color: #fca5a5; }
      .val-bool { color: #c4b5fd; }
      .val-str { color: #86efac; }
      .val-null { color: var(--text-dim); font-style: italic; }
      .val-json { color: var(--text); word-break: break-all; }
      :host(.light) .val-num { color: #b91c1c; }
      :host(.light) .val-str { color: #15803d; }
      .viz-box {
        margin-top: 6px;
        padding: 6px;
        background: rgba(0, 0, 0, 0.22);
        border-radius: 5px;
        overflow-x: auto;
      }
      :host(.light) .viz-box { background: rgba(0, 0, 0, 0.04); }
      .tree-edge { stroke: #64748b; stroke-width: 1.5; }
      .tree-node-circle { fill: #1e293b; stroke: #60a5fa; stroke-width: 1.6; }
      .tree-node-circle.root { stroke: #f59e0b; stroke-width: 2; }
      .tree-node-circle.cycle { stroke: #ef4444; }
      .tree-node-text { fill: #f8fafc; font-size: 11px; text-anchor: middle; dominant-baseline: central; font-family: var(--mono); }
      .list-diagram { display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; padding: 2px 0; }
      .list-node { display: inline-flex; border: 1px solid #60a5fa; border-radius: 4px; overflow: hidden; background: #1e293b; color: #f8fafc; }
      .list-node.head { border-color: #f59e0b; }
      .list-node-val { padding: 2px 7px; font-family: var(--mono); font-size: 11px; }
      .list-node-next { padding: 2px 5px; background: rgba(255,255,255,0.08); color: #94a3b8; }
      .list-arrow { color: #94a3b8; font-size: 12px; }
      .list-null { color: #94a3b8; font-family: var(--mono); font-size: 11px; }
      .eval-form {
        display: flex;
        gap: 4px;
        padding: 6px 10px;
        border-top: 1px solid var(--border);
        background: var(--bg-elev);
        flex-shrink: 0;
      }
      .eval-input {
        flex: 1;
        height: 24px;
        padding: 0 8px;
        border-radius: 5px;
        border: 1px solid var(--border);
        background: var(--bg);
        color: var(--text);
        font-family: var(--mono);
        font-size: 12px;
        outline: none;
      }
      .eval-input:focus { border-color: var(--accent); }
      .eval-history { max-height: 90px; overflow: auto; padding: 0 10px 4px; }
      .eval-item { font-family: var(--mono); font-size: 11px; padding: 3px 0; border-bottom: 1px dashed var(--border); }
      .eval-expr { color: var(--text-dim); }
      .eval-err { color: var(--red); }
      .result-banner {
        display: none;
        padding: 6px 8px;
        border-radius: 6px;
        margin-bottom: 6px;
        font-family: var(--mono);
        font-size: 12px;
        word-break: break-all;
      }
      .result-banner.ok { background: rgba(34, 197, 94, 0.14); border: 1px solid rgba(34, 197, 94, 0.35); color: #86efac; }
      .result-banner.err { background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.35); color: #fca5a5; }
      :host(.light) .result-banner.ok { color: #166534; }
      :host(.light) .result-banner.err { color: #991b1b; }
      .console-out {
        margin: 0;
        font-family: var(--mono);
        font-size: 11.5px;
        white-space: pre-wrap;
        word-break: break-word;
        color: var(--text);
      }
    `;
    root.appendChild(style);

    const wrap = document.createElement("div");
    wrap.style.cssText = "display:flex;flex-direction:column;width:100%;height:100%;";
    wrap.innerHTML = `
      <div class="bar">
        <button id="p-debug" class="btn btn-run" title="Start local debugging">▶ Debug</button>
        <button id="p-continue" class="btn btn-icon" disabled title="Continue (F8)">⏭</button>
        <button id="p-over" class="btn btn-icon" disabled title="Step Over (F10)">⤵</button>
        <button id="p-into" class="btn btn-icon" disabled title="Step Into (F11)">↓</button>
        <button id="p-out" class="btn btn-icon" disabled title="Step Out (Shift+F11)">↑</button>
        <button id="p-stop" class="btn btn-icon btn-stop" disabled title="Stop">■</button>
        <span id="p-runtime" class="badge accent">ready</span>
        <span id="p-bps" class="badge">${L.bps(0)}</span>
        <div class="status-wrap">
          <span id="p-dot" class="status-dot ready"></span>
          <span id="p-status" class="status-msg">${L.idleHint}</span>
        </div>
        <button id="p-close" class="btn btn-icon close-btn" title="Close">✕</button>
      </div>
      <div class="body">
        <div class="col">
          <div class="sec-title">${L.varsTitle}</div>
          <div id="p-vars" class="scroll"><div class="empty-state">${L.idleHint}</div></div>
          <div id="p-eval-history" class="eval-history"></div>
          <form id="p-eval-form" class="eval-form">
            <input id="p-eval-input" class="eval-input" type="text" placeholder="${L.evalPlaceholder}" autocomplete="off" />
            <button type="submit" class="btn">Eval</button>
          </form>
        </div>
        <div class="col">
          <div class="sec-title">${L.consoleTitle}</div>
          <div class="scroll">
            <div id="p-result" class="result-banner"></div>
            <pre id="p-console" class="console-out"></pre>
          </div>
        </div>
      </div>
    `;
    root.appendChild(wrap);

    const $ = (id) => root.getElementById(id);
    dom = {
      btnDebug: $("p-debug"),
      btnContinue: $("p-continue"),
      btnStepOver: $("p-over"),
      btnStepInto: $("p-into"),
      btnStepOut: $("p-out"),
      btnStop: $("p-stop"),
      btnClose: $("p-close"),
      runtimeBadge: $("p-runtime"),
      bpBadge: $("p-bps"),
      statusDot: $("p-dot"),
      statusMsg: $("p-status"),
      varList: $("p-vars"),
      evalHistory: $("p-eval-history"),
      evalForm: $("p-eval-form"),
      evalInput: $("p-eval-input"),
      resultBanner: $("p-result"),
      consoleOutput: $("p-console"),
    };

    dom.btnDebug.addEventListener("click", () => startNativeDebug());
    dom.btnContinue.addEventListener("click", () => sendStepCommand("continue"));
    dom.btnStepOver.addEventListener("click", () => sendStepCommand("stepOver"));
    dom.btnStepInto.addEventListener("click", () => sendStepCommand("stepInto"));
    dom.btnStepOut.addEventListener("click", () => sendStepCommand("stepOut"));
    dom.btnStop.addEventListener("click", () => sendStepCommand("quit"));
    dom.btnClose.addEventListener("click", () => closeDebugPanel());

    dom.evalForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const expr = dom.evalInput.value.trim();
      if (!expr) return;
      if (state.sessionState !== "paused") {
        appendEvalResult(expr, { error: L.evalNeedPause });
        return;
      }
      state.pendingEvalExpr = expr;
      sendPortCmd("eval", { expr });
      dom.evalInput.select();
    });

    return root;
  }

  // ==========================================================================
  // Page Styles & Native Anchor Discovery
  // ==========================================================================

  function ensureHostStyles() {
    if (document.getElementById("lc-debug-native-host-css")) return;
    const style = document.createElement("style");
    style.id = "lc-debug-native-host-css";
    style.textContent = `
      #lc-debug-native-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 32px;
        padding: 0 11px;
        margin-left: 6px;
        border-radius: 6px;
        border: 1px solid rgba(245, 158, 11, 0.38);
        background: rgba(245, 158, 11, 0.14);
        color: #fbbf24;
        font-size: 13px;
        font-weight: 500;
        line-height: 1;
        cursor: pointer;
        user-select: none;
        transition: background 0.15s, border-color 0.15s;
        white-space: nowrap;
      }
      #lc-debug-native-btn:hover {
        background: rgba(245, 158, 11, 0.24);
        border-color: rgba(245, 158, 11, 0.65);
      }
      #lc-debug-native-btn.lc-dbg-active {
        background: rgba(34, 197, 94, 0.18);
        border-color: rgba(34, 197, 94, 0.55);
        color: #4ade80;
      }
      #lc-debug-native-btn.lc-dbg-paused {
        background: rgba(245, 158, 11, 0.28);
        border-color: #f59e0b;
        color: #fde68a;
      }
      #lc-debug-tab-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 4px 10px;
        margin-left: 4px;
        border-radius: 5px;
        font-size: 12px;
        font-weight: 500;
        color: #9ca3af;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
        transition: background 0.12s, color 0.12s;
      }
      #lc-debug-tab-btn:hover {
        background: rgba(255, 255, 255, 0.08);
        color: #f3f4f6;
      }
      #lc-debug-tab-btn.lc-dbg-tab-active {
        background: rgba(245, 158, 11, 0.16);
        color: #fbbf24;
      }
      #lc-debug-tab-btn .lc-dbg-tab-dot {
        display: none;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #22c55e;
      }
      #lc-debug-panel-host.lc-dbg-panel-inline {
        position: absolute;
        inset: 0;
        z-index: 30;
        display: none;
      }
      #lc-debug-panel-host.lc-dbg-panel-drawer {
        position: fixed;
        right: 12px;
        bottom: 12px;
        width: min(680px, calc(100vw - 24px));
        height: 280px;
        z-index: 9999;
        border-radius: 10px;
        overflow: hidden;
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
        display: none;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function findTopToolbarAnchor() {
    const ideTop = document.getElementById("ide-top-btns");
    if (ideTop) return { container: ideTop, mode: "append" };

    const submitBtn = document.querySelector('[data-e2e-locator="console-submit-button"]');
    const runBtn = document.querySelector('[data-e2e-locator="console-run-button"]');
    const refBtn = submitBtn || runBtn;
    if (refBtn) {
      // Walk up 1-2 levels to the flex toolbar group holding Run / Submit / Notes / AI
      let group = refBtn.parentElement;
      if (group?.parentElement && group.parentElement.children.length <= 8) {
        const cls = group.parentElement.className || "";
        if (typeof cls === "string" && cls.includes("flex")) {
          group = group.parentElement;
        }
      }
      if (group) return { container: group, mode: "append" };
    }
    return null;
  }

  function findBottomPanelAnchor() {
    // Strategy 1: flexlayout-react tabset containing Testcase / Test Result (测试用例 / 测试结果)
    const tabButtons = Array.from(document.querySelectorAll(".flexlayout__tab_button"));
    const matchBtn = tabButtons.find((el) => {
      const t = (el.textContent || "").trim();
      return (
        t.includes("测试结果") ||
        t.includes("测试用例") ||
        t.includes("Test Result") ||
        t.includes("Testcase")
      );
    });
    if (matchBtn) {
      const tabbar =
        matchBtn.closest(".flexlayout__tabset_tabbar_inner_tab_container") ||
        matchBtn.parentElement;
      const tabset = matchBtn.closest(".flexlayout__tabset");
      // In flexlayout-react, tab content panels (.flexlayout__tab) are siblings of
      // .flexlayout__tabset inside .flexlayout__layout, OR inside .flexlayout__tabset_content.
      let contentContainer = tabset?.querySelector(".flexlayout__tabset_content") || null;
      if (!contentContainer && tabset) {
        // Find the visible .flexlayout__tab matching this tabset's horizontal/vertical bounds.
        const barRect = tabset.getBoundingClientRect();
        const tabs = Array.from(document.querySelectorAll(".flexlayout__tab"));
        const matchTab = tabs.find((tab) => {
          const r = tab.getBoundingClientRect();
          return (
            r.width > 120 &&
            r.height > 60 &&
            Math.abs(r.left - barRect.left) < 40 &&
            r.top >= barRect.top - 10
          );
        });
        if (matchTab) contentContainer = matchTab;
      }
      if (tabbar && contentContainer) {
        return { tabbar, contentContainer };
      }
    }

    // Strategy 2: custom/mocked or classic testcase/result container
    const tcInput = document.querySelector('[data-e2e-locator="console-testcase-input"]');
    if (tcInput) {
      const tabPanel = tcInput.closest('[data-lc-debug-bottom-panel]') || tcInput.closest(".flexlayout__tab");
      const tabbar = document.querySelector("[data-lc-debug-bottom-tabbar]");
      if (tabbar && tabPanel) {
        return { tabbar, contentContainer: tabPanel };
      }
    }

    return null;
  }

  function createTopButton() {
    const btn = document.createElement("button");
    btn.id = "lc-debug-native-btn";
    btn.type = "button";
    btn.title = isZh ? "本地单步调试 (LeetCode Local Debugger)" : "Local step-by-step debugger";
    btn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m8 2 1.88 1.88"/><path d="M14.12 3.88 16 2"/>
        <path d="M9 7.13v-1a3.003 3.003 0 1 1 6 0v1"/>
        <path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6"/>
        <path d="M12 20v-9"/><path d="M6.53 9C4.6 8.8 3 7.1 3 5"/>
        <path d="M6 13H2"/><path d="M3 21c0-2.1 1.7-3.9 3.8-4"/>
        <path d="M20.97 5c0 2.1-1.6 3.8-3.5 4"/><path d="M22 13h-4"/>
        <path d="M17.2 17c2.1.1 3.8 1.9 3.8 4"/>
      </svg>
      <span class="lc-dbg-btn-label">${L.debugBtn}</span>
    `;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (state.sessionState === "idle") {
        startNativeDebug();
      } else {
        openDebugPanel();
      }
    });
    return btn;
  }

  function createTabButton() {
    const tab = document.createElement("div");
    tab.id = "lc-debug-tab-btn";
    tab.setAttribute("role", "tab");
    tab.innerHTML = `
      <span class="lc-dbg-tab-dot"></span>
      <span>🐛 ${L.tabTitle}</span>
    `;
    tab.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openDebugPanel();
    });
    return tab;
  }

  function ensurePanelHost() {
    if (!panelHostEl) {
      panelHostEl = document.createElement("div");
      panelHostEl.id = "lc-debug-panel-host";
      shadowRoot = buildPanelShadowDom(panelHostEl);
    }
    const light = !isDarkTheme();
    panelHostEl.classList.toggle("light", light);
    return panelHostEl;
  }

  function openDebugPanel() {
    ensureMounted();
    state.panelOpen = true;
    if (panelHostEl) {
      panelHostEl.style.display = "flex";
    }
    if (tabBtnEl) {
      tabBtnEl.classList.add("lc-dbg-tab-active");
    }
  }

  function closeDebugPanel() {
    state.panelOpen = false;
    if (panelHostEl) {
      panelHostEl.style.display = "none";
    }
    if (tabBtnEl) {
      tabBtnEl.classList.remove("lc-dbg-tab-active");
    }
  }

  function ensureMounted() {
    if (!window.__LC_DEBUG_CONTENT__?.getProblemSlug?.()) return;
    ensureHostStyles();
    initMonacoBridge();

    // 1. Top toolbar Debug button
    if (!topBtnEl || !document.contains(topBtnEl)) {
      const topAnchor = findTopToolbarAnchor();
      if (topAnchor) {
        topBtnEl = document.getElementById("lc-debug-native-btn") || createTopButton();
        topAnchor.container.appendChild(topBtnEl);
      }
    }

    // 2. Bottom panel tab + Shadow DOM panel
    const host = ensurePanelHost();
    const bottomAnchor = findBottomPanelAnchor();

    if (bottomAnchor) {
      state.usingFallbackDrawer = false;
      host.classList.remove("lc-dbg-panel-drawer", "drawer-mode");
      host.classList.add("lc-dbg-panel-inline");

      if (!tabBtnEl || !document.contains(tabBtnEl)) {
        tabBtnEl = document.getElementById("lc-debug-tab-btn") || createTabButton();
        bottomAnchor.tabbar.appendChild(tabBtnEl);
      }

      if (observedTabbar !== bottomAnchor.tabbar) {
        observedTabbar = bottomAnchor.tabbar;
        // Clicking any native tab (Testcase / Test Result) hides our overlay cleanly.
        bottomAnchor.tabbar.addEventListener(
          "click",
          (e) => {
            if (tabBtnEl && (e.target === tabBtnEl || tabBtnEl.contains(e.target))) return;
            closeDebugPanel();
          },
          true
        );
      }

      const containerStyle = getComputedStyle(bottomAnchor.contentContainer);
      if (containerStyle.position === "static") {
        bottomAnchor.contentContainer.style.position = "relative";
      }
      if (host.parentElement !== bottomAnchor.contentContainer) {
        bottomAnchor.contentContainer.appendChild(host);
      }
    } else {
      // Fallback: docked drawer if LeetCode's bottom panel isn't present in DOM
      state.usingFallbackDrawer = true;
      host.classList.remove("lc-dbg-panel-inline");
      host.classList.add("lc-dbg-panel-drawer", "drawer-mode");
      if (host.parentElement !== document.body && document.body) {
        document.body.appendChild(host);
      }
    }

    host.style.display = state.panelOpen ? "flex" : "none";
    updatePanelControls();
  }

  // ==========================================================================
  // Keyboard Shortcuts & SPA Route Watcher
  // ==========================================================================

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

  function checkRouteChange() {
    const slug = window.__LC_DEBUG_CONTENT__?.getProblemSlug?.() || "";
    if (slug && slug !== state.slug) {
      if (state.slug) {
        // Navigated to another problem in LeetCode SPA: reset active session & breakpoints.
        if (state.sessionState !== "idle") sendStepCommand("quit");
        resetMonacoBridge();
        state.metaData = null;
      }
      state.slug = slug;
    }
  }

  let mountTimer = null;
  function scheduleMount() {
    if (mountTimer) return;
    mountTimer = setTimeout(() => {
      mountTimer = null;
      checkRouteChange();
      ensureMounted();
    }, 250);
  }

  const observer = new MutationObserver(scheduleMount);
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Initial mount
  checkRouteChange();
  ensureMounted();
  setTimeout(ensureMounted, 1200);
  setTimeout(ensureMounted, 3000);
})();
