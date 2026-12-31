// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
// Native in-page LeetCode Debugger UI (VS Code-style UX):
//   - Top toolbar native Debug button (next to Run/Submit)
//   - Floating draggable VS Code Debug Control Bar at top-center of Code Editor
//     (Continue / Step Over / Step Into / Step Out / Restart / Stop)
//   - Bottom "调试 / Debug" tab & Shadow DOM panel with:
//       * VARIABLES (auto-cleared on Stop/Exit/Error, TreeNode SVG & ListNode viz)
//       * WATCH (pinned expressions auto-evaluated on every pause)
//       * DEBUG CONSOLE (return/error banner, stdout, and one-off > eval prompt)

(() => {
  if (window.__LC_DEBUG_NATIVE_UI__) return;
  window.__LC_DEBUG_NATIVE_UI__ = true;

  const isZh = window.location.hostname.endsWith(".cn") || (document.documentElement.lang || "").startsWith("zh");
  const L = {
    debugBtn: isZh ? "调试" : "Debug",
    debugBtnRunning: isZh ? "调试中" : "Debugging",
    debugBtnPaused: isZh ? "已暂停" : "Paused",
    tabTitle: isZh ? "调试" : "Debug",
    varsIdle: isZh ? "未在调试，断点暂停后在此显示变量" : "Not debugging. Variables appear here when paused.",
    varsRunning: isZh ? "运行中，等待断点暂停..." : "Running, waiting for breakpoint...",
    noLocalsInFrame: isZh ? "当前栈帧暂无局部变量" : "No local variables in current frame.",
    idleHint: isZh
      ? "点击行号左侧设置断点，然后点击「开始调试」"
      : "Click the gutter to set breakpoints, then press Start debugging.",
    running: isZh ? "正在启动调试..." : "Starting debug session...",
    reused: isZh ? "已复用运行环境，正在执行..." : "Running with the existing runtime…",
    stopped: isZh ? "已停止" : "Stopped.",
    disconnected: isZh ? "调试连接已断开，请重新启动调试" : "Debugger disconnected. Restart debugging.",
    refresh: isZh ? "扩展已更新，下次调试前请刷新本页。" : "Extension updated. Refresh this page before debugging again.",
    watchEmpty: isZh ? "点击 + 添加监视表达式" : "Click + to add watch expressions",
    watchPlaceholder: isZh ? "输入表达式按 Enter 添加..." : "Expression to watch (Enter)...",
    evalPlaceholder: isZh ? "输入表达式求值 (Enter)..." : "Evaluate expression (Enter)...",
    evalNeedPause: isZh ? "请先暂停后再求值。" : "Pause at a breakpoint or step before evaluating.",
    varsTitle: isZh ? "变量" : "Variables",
    treeLabel: isZh ? "子树" : "Subtree",
    watchTitle: isZh ? "监视" : "Watch",
    watchAdd: isZh ? "添加监视表达式" : "Add watch expression",
    consoleTitle: isZh ? "输出" : "Output",
    consoleEmpty: isZh ? "返回值、标准输出和求值结果会显示在这里" : "Return value, stdout and eval results appear here.",
    stateIdle: isZh ? "就绪" : "Ready",
    stateStarting: isZh ? "初始化中" : "Initializing",
    stateRunning: isZh ? "运行中" : "Running",
    statePaused: isZh ? "已暂停" : "Paused",
    stateDone: isZh ? "已完成" : "Finished",
    stateError: isZh ? "出错" : "Error",
    returnLabel: isZh ? "返回值" : "Return",
    errorLabel: isZh ? "错误" : "Error",
    crashSnapshot: isZh ? "崩溃现场快照" : "Crash snapshot",
    notAvail: "<not available>",
    bpsTitle: isZh ? "断点" : "Breakpoints",
    bpsEmpty: isZh ? "点击行号左侧添加断点" : "Click the gutter to add breakpoints.",
    bpLine: (n) => (isZh ? `第 ${n} 行` : `Line ${n}`),
    bpRemove: isZh ? "移除断点" : "Remove breakpoint",
    bpClearAll: isZh ? "移除全部断点" : "Remove all breakpoints",
    btnContinue: isZh ? "继续 (F8)" : "Continue (F8)",
    btnStepOver: isZh ? "单步跳过 (F10)" : "Step Over (F10)",
    btnStepInto: isZh ? "单步进入 (F11)" : "Step Into (F11)",
    btnStepOut: isZh ? "单步跳出 (Shift+F11)" : "Step Out (Shift+F11)",
    btnRestart: isZh ? "重新调试" : "Restart",
    btnStart: isZh ? "开始调试" : "Start debugging",
    btnStartShort: isZh ? "调试" : "Debug",
    btnStop: isZh ? "停止" : "Stop",
    caseSelectTip: isZh ? "选择测试用例" : "Select test case",
    caseCustomBadge: isZh ? "自定义" : "Custom",
    caseMissingInput: isZh ? "请先在力扣「测试用例」中打开这条用例并确认输入。" : "Open this case in LeetCode’s Testcase panel and check its input first.",
    caseEmpty: isZh ? "暂无测试用例" : "No test cases",
    watchAddVar: isZh ? "添加到监视" : "Add to Watch",
    watchAddedVar: isZh ? "已在监视中" : "In Watch",
  };

  // Unified "Run and Debug" icon (play triangle + small bug, VS Code style)
  // shared by the top toolbar button, bottom Debug tab, and panel Start button.
  function debugIconSvg(size, cls = "") {
    const clsAttr = cls ? ` class="${cls}"` : "";
    return `<svg${clsAttr} width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M2 2.2a.6.6 0 0 1 .92-.51l6.2 3.9a.6.6 0 0 1 0 1.02L2.92 10.5a.6.6 0 0 1-.92-.51V2.2z" fill="currentColor"/>
        <ellipse cx="11.4" cy="11.6" rx="2.2" ry="2.6" stroke="currentColor" stroke-width="1.35"/>
        <path d="M10.1 9.2a1.4 1.4 0 0 1 2.6 0" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
        <path d="M10.2 8.2L9.6 7.3M12.6 8.2l.6-.9M7.9 10.6h1.3M7.7 12.3h1.5M13.6 10.6h1.3M13.6 12.3h1.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
      </svg>`;
  }

  // Step-control icons shared by the floating VS Code-style bar and the
  // IDEA-style toolbar in the Debug panel header.
  const ICONS = {
    continue: `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <rect x="2.5" y="3" width="2" height="10" rx="0.5"/>
        <path d="M6.2 3.2a.6.6 0 0 1 .93-.5l6.1 4.8a.6.6 0 0 1 0 .94l-6.1 4.8a.6.6 0 0 1-.93-.5V3.2z"/>
      </svg>`,
    stepOver: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M2.5 9.5a5.5 5.5 0 0 1 10.2-2.2"/>
        <polyline points="13.5 3.8 13 7.6 9.3 7"/>
        <circle cx="8" cy="12.2" r="1.5" fill="currentColor" stroke="none"/>
      </svg>`,
    stepInto: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="8" y1="2.2" x2="8" y2="9.5"/>
        <polyline points="4.8 6.8 8 10 11.2 6.8"/>
        <circle cx="8" cy="13" r="1.5" fill="currentColor" stroke="none"/>
      </svg>`,
    stepOut: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="8" y1="9.8" x2="8" y2="2.5"/>
        <polyline points="4.8 5.2 8 2 11.2 5.2"/>
        <circle cx="8" cy="13" r="1.5" fill="currentColor" stroke="none"/>
      </svg>`,
    restart: `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M13 8a5 5 0 1 1-1.4-3.5"/>
        <polyline points="13 2.5 13 6 9.5 6"/>
      </svg>`,
    stop: `<svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <rect x="3.5" y="3.5" width="9" height="9" rx="1.2"/>
      </svg>`,
    chevronDown: `<svg class="lc-dbg-chev" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3 4.5L6 7.5L9 4.5"/>
      </svg>`,
    check: `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M2.2 6.3L4.8 8.8L9.8 3.5"/>
      </svg>`,
    eye: `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8z"/>
        <circle cx="8" cy="8" r="2"/>
      </svg>`,
  };

  function stepButtonsHtml(prefix, opts = {}) {
    const activeButtons = `
      <button id="${prefix}-continue" class="vbtn blue" type="button" title="${L.btnContinue}" aria-label="${L.btnContinue}">${ICONS.continue}</button>
      <button id="${prefix}-over" class="vbtn blue" type="button" title="${L.btnStepOver}" aria-label="${L.btnStepOver}">${ICONS.stepOver}</button>
      <button id="${prefix}-into" class="vbtn blue" type="button" title="${L.btnStepInto}" aria-label="${L.btnStepInto}">${ICONS.stepInto}</button>
      <button id="${prefix}-out" class="vbtn blue" type="button" title="${L.btnStepOut}" aria-label="${L.btnStepOut}">${ICONS.stepOut}</button>
      <span class="sep"></span>
      <button id="${prefix}-restart" class="vbtn green" type="button" title="${L.btnRestart}" aria-label="${L.btnRestart}">${ICONS.restart}</button>
      <button id="${prefix}-stop" class="vbtn red" type="button" title="${L.btnStop}" aria-label="${L.btnStop}">${ICONS.stop}</button>
    `;
    if (opts.withStart) {
      return `
        <div id="${prefix}-start-group" class="start-split">
          <button id="${prefix}-start" class="start-split-main" type="button" title="${L.btnStart}" aria-label="${L.btnStart}">${debugIconSvg(15, "start-btn-icon")}<span>${L.btnStartShort}</span><span id="${prefix}-start-case" class="start-case-tag">Case 1</span></button>
          <span class="start-split-sep" aria-hidden="true"></span>
          <button id="${prefix}-start-drop" class="start-split-drop" type="button" aria-haspopup="listbox" aria-expanded="false" title="${L.caseSelectTip}" aria-label="${L.caseSelectTip}">${ICONS.chevronDown}</button>
        </div>
        <span id="${prefix}-active-controls" class="active-controls">${activeButtons}</span>
      `;
    }
    return activeButtons;
  }

  function queryStepButtons(root, prefix) {
    const $ = (id) => root.getElementById(`${prefix}-${id}`);
    return {
      startGroup: $("start-group"),
      btnStart: $("start"),
      btnStartCase: $("start-case"),
      btnStartDrop: $("start-drop"),
      activeControls: $("active-controls"),
      btnContinue: $("continue"),
      btnStepOver: $("over"),
      btnStepInto: $("into"),
      btnStepOut: $("out"),
      btnRestart: $("restart"),
      btnStop: $("stop"),
    };
  }

  // .vbtn / .sep / .start-split rules embedded in both shadow roots (each defines
  // --hover, --sep, --blue, --green, --red, --green-bg, --val-str).
  const STEP_BUTTON_CSS = `
        .active-controls {
          display: inline-flex;
          align-items: center;
          gap: 2px;
          flex-shrink: 0;
        }
        .start-split {
          display: inline-flex;
          align-items: stretch;
          height: 28px;
          border-radius: 5px;
          background: var(--green-bg);
          color: var(--val-str);
          flex-shrink: 0;
          overflow: hidden;
          transition: opacity 0.12s;
        }
        .start-split.disabled { opacity: 0.45; }
        .start-split-main, .start-split-drop {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border: none;
          background: transparent;
          color: inherit;
          font-family: inherit;
          font-size: 13px;
          font-weight: 500;
          line-height: 1;
          cursor: pointer;
          white-space: nowrap;
          transition: background 0.12s;
        }
        .start-split-main {
          gap: 6px;
          padding: 0 8px 0 10px;
        }
        .start-split-drop {
          width: 26px;
          padding: 0;
        }
        .start-split-main:hover:not(:disabled),
        .start-split-drop:hover:not(:disabled),
        .start-split-drop[aria-expanded="true"] {
          background: rgba(40, 194, 68, 0.22);
        }
        .start-split-main:disabled,
        .start-split-drop:disabled {
          cursor: default;
        }
        .start-split-main:focus-visible,
        .start-split-drop:focus-visible {
          outline: 2px solid var(--blue);
          outline-offset: -2px;
        }
        .start-split-sep {
          width: 1px;
          height: 14px;
          align-self: center;
          background: rgba(40, 194, 68, 0.3);
          flex-shrink: 0;
        }
        .start-case-tag {
          font-size: 11.5px;
          font-weight: 500;
          opacity: 0.85;
          padding: 2px 5px;
          border-radius: 4px;
          background: rgba(40, 194, 68, 0.14);
        }
        .start-split-drop .lc-dbg-chev {
          transition: transform 0.15s ease;
        }
        .start-split-drop[aria-expanded="true"] .lc-dbg-chev {
          transform: rotate(180deg);
        }
        .start-btn-icon { flex-shrink: 0; }
        .vbtn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 30px;
          height: 28px;
          border: none;
          border-radius: 5px;
          background: transparent;
          cursor: pointer;
          padding: 0;
          flex-shrink: 0;
          transition: background 0.1s;
        }
        .vbtn:hover:not(:disabled) { background: var(--hover); }
        .vbtn:disabled { opacity: 0.3; cursor: default; }
        .vbtn:focus-visible { outline: 2px solid var(--blue); outline-offset: -2px; }
        .vbtn.blue { color: var(--blue); }
        .vbtn.green { color: var(--green); }
        .vbtn.red { color: var(--red); }
        .sep {
          width: 1px;
          height: 16px;
          background: var(--sep);
          margin: 0 3px;
          flex-shrink: 0;
        }
  `;

  // Compiler-generated range-for temporaries (clang: __range1/__begin1/__end1,
  // GCC: __for_range/__for_begin/__for_end); hidden from C/C++ Variables.
  const CPP_ARTIFICIAL_LOCAL_RE = /^__(?:for_)?(?:range|begin|end)\d*$/;

  // ==========================================================================
  // State
  // ==========================================================================

  const state = {
    slug: "",
    metaData: null,
    language: "javascript",
    breakpoints: [],
    // line -> source text, sent by page_bridge with each breakpoint change
    bpSnippets: {},
    activeLine: null,
    activeFunction: "",
    sessionState: "idle", // "idle" | "running" | "paused"
    runtimeLabel: "",
    statusClass: "ready",
    statusText: L.idleHint,
    stdout: "",
    runId: null,
    pauseId: 0,
    requestId: 0,
    booted: false,
    starting: false,
    panelOpen: false,
    usingFallbackDrawer: false,
    // Watch list: [{ id, expr, value, error, hasValue }]
    watches: [],
    nextWatchId: 1,
    // Sequential eval queue: [{ kind: 'watch'|'console', id?, expr }]
    evalQueue: [],
    activeEval: null,
    prevLocals: null,
    // Test cases: [{ label: "Case 1", value: "...", custom: false }]
    cases: [],
    exampleValues: [],
    selectedCaseIndex: 0,
    runningCaseLabel: "",
    runningCasePreview: "",
    caseLoadSlug: "",
  };

  let port = null;
  let heartbeat = null;
  let installPrompt = null;
  let refreshRequired = false;
  const refreshIcon = `<svg class="lc-refresh-icon" aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
    <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.45"/>
    <path d="M8 4.6v4" stroke="currentColor" stroke-linecap="round" stroke-width="1.55"/>
    <circle cx="8" cy="11.2" r=".9" fill="currentColor"/>
  </svg>`;

  function checkExtension() {
    if (!refreshRequired) {
      try {
        if (chrome.runtime?.id) return true;
      } catch {}
      refreshRequired = true;
      clearSessionRuntimeUI("refresh", L.refresh);
    }
    return false;
  }

  function stopHeartbeat() {
    clearInterval(heartbeat);
    heartbeat = null;
  }
  let topBtnEl = null;
  let tabBtnEl = null;
  let panelHostEl = null;
  let floatingBarEl = null;
  let floatDom = null;
  let dom = null;
  let casePopoverEl = null;
  let casePopoverAnchor = null; // "top" | "bottom" | null
  let casePopoverCleanup = null;
  let refreshCasePopover = null;
  let observedTabbar = null;
  let tabbarEvents = null;
  let floatCustomPos = null; // { left, top } once user drags the floating bar

  // ==========================================================================
  // Visualizers (delegated to shared LcValueView in value_view.js)
  // ==========================================================================

  const VV = globalThis.LcValueView;
  let nextExpandReqId = 1;
  const pendingExpands = new Map();

  const expiredMessage = isZh ? "已离开此暂停位置" : "This pause has ended";

  function clearPendingExpands() {
    for (const { reject } of pendingExpands.values()) reject(new Error(expiredMessage));
    pendingExpands.clear();
    for (const button of dom?.evalHistory.querySelectorAll(".dv-more-btn") ?? []) {
      button.disabled = true;
      button.textContent = expiredMessage;
    }
  }

  function requestExpand(ref, start, count, isCurrent) {
    if (!globalThis.LC_LANGUAGES[state.language]?.capabilities.expand) {
      return Promise.reject(new Error("Expansion is unavailable for this runtime."));
    }
    if (!isCurrent()) return Promise.reject(new Error(expiredMessage));
    const reqId = nextExpandReqId++;
    return new Promise((resolve, reject) => {
      pendingExpands.set(reqId, { resolve, reject, ref, start, isCurrent });
      try {
        sendPortCmd("expand", { reqId, ref, start, count });
      } catch (error) {
        pendingExpands.delete(reqId);
        reject(error);
      }
    });
  }

  // A numeric ref can identify a different container at the next breakpoint.
  // Capture the owner when creating the row, including collapsed history rows.
  function valueOptions() {
    const { runId, pauseId } = state;
    const isCurrent = () => state.sessionState === "paused" && runId === state.runId && pauseId === state.pauseId;
    return {
      treeLabel: L.treeLabel, isZh, isCurrent, expiredMessage,
      onExpand: (ref, start, count) => requestExpand(ref, start, count, isCurrent),
    };
  }

  function resultDiagram(type, value) {
    if (!Array.isArray(value) || (type !== "TreeNode" && type !== "ListNode")) return null;
    // The result text stays complete even for inputs too large to diagram.
    const limit = 512;
    const truncated = value.length > limit;
    const items = truncated ? value.slice(0, limit) : value;
    const diagram = type === "TreeNode" ? VV.renderTreeSvg(items) : VV.renderListDiagram(items, undefined, truncated);
    if (!truncated) return diagram;
    const preview = document.createDocumentFragment();
    const caption = document.createElement("div");
    caption.className = "dv-type";
    caption.textContent = isZh ? `图中显示前 ${limit} 项，共 ${value.length} 项` : `Showing the first ${limit} of ${value.length} items`;
    preview.append(caption, diagram);
    return preview;
  }

  const renderValueElement = (val) => VV.renderValue(val, valueOptions());

  // ==========================================================================
  // Background Port Communication
  // ==========================================================================

  function ensurePort() {
    if (port) return port;
    port = chrome.runtime.connect({ name: "lc-debug-native" });
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object") return;
      if (!state.runId || msg.runId !== state.runId) return;
      if (msg.type === "EVENT") {
        if (msg.event.event === "stopped") state.pauseId = msg.pauseId;
        if (["evalResult", "expandResult"].includes(msg.event.event) && msg.pauseId !== state.pauseId) return;
        handleAdapterEvent(msg.event);
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      if (checkExtension() && state.sessionState !== "idle") {
        clearSessionRuntimeUI("error", L.disconnected);
      }
    });
    return port;
  }

  function sendPortCmd(cmd, payload = {}) {
    const p = ensurePort();
    if (cmd === "start" && heartbeat === null) {
      heartbeat = setInterval(() => {
        if (checkExtension()) p.postMessage({ cmd: "heartbeat" });
      }, 20000);
    }
    if (cmd === "stop") stopHeartbeat();
    p.postMessage({ cmd, payload, runId: state.runId, pauseId: state.pauseId, requestId: ++state.requestId });
  }

  // ==========================================================================
  // Eval Queue (coordinates Watch auto-eval & Console eval without collisions)
  // ==========================================================================

  function resetEvalQueue() {
    state.evalQueue = [];
    state.activeEval = null;
  }

  function enqueueEval(item) {
    state.evalQueue.push(item);
    pumpEvalQueue();
  }

  function pumpEvalQueue() {
    if (state.activeEval || state.evalQueue.length === 0) return;
    if (state.sessionState !== "paused") {
      state.evalQueue = [];
      return;
    }
    state.activeEval = state.evalQueue.shift();
    sendPortCmd("eval", { expr: state.activeEval.expr });
  }

  function evaluateAllWatches() {
    if (state.sessionState !== "paused" || state.watches.length === 0) return;
    for (const w of state.watches) {
      enqueueEval({ kind: "watch", id: w.id, expr: w.expr });
    }
  }

  function clearWatchValues() {
    for (const w of state.watches) {
      w.hasValue = false;
      w.value = undefined;
      w.error = null;
    }
    renderWatches();
  }

  // ==========================================================================
  // Monaco Bridge Sync
  // ==========================================================================

  function initMonacoBridge() {
    window.__LC_DEBUG_CONTENT__?.ensurePageBridge?.();
    window.postMessage({ type: "LC_DEBUG_INIT_MONACO" }, "*");
  }

  function setMonacoActiveLine(line, mode = "paused") {
    state.activeLine = line;
    window.postMessage({ type: "LC_DEBUG_SET_ACTIVE_LINE", line, mode }, "*");
    renderBreakpoints();
  }

  function revealEditorLine(line) {
    window.postMessage({ type: "LC_DEBUG_REVEAL_LINE", line }, "*");
  }

  function removeBreakpoint(line) {
    window.postMessage({ type: "LC_DEBUG_TOGGLE_BREAKPOINT", line }, "*");
  }

  function clearAllBreakpoints() {
    window.postMessage({ type: "LC_DEBUG_CLEAR_BREAKPOINTS" }, "*");
  }

  function resetMonacoBridge() {
    state.breakpoints = [];
    state.activeLine = null;
    window.postMessage({ type: "LC_DEBUG_RESET" }, "*");
    updateControls();
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "LC_DEBUG_BREAKPOINTS_CHANGED") {
      const previous = state.breakpoints;
      state.breakpoints = Array.isArray(msg.breakpoints) ? msg.breakpoints : [];
      state.bpSnippets = msg.snippets && typeof msg.snippets === "object" ? msg.snippets : {};
      updateControls();
      renderBreakpoints();
      const changed = previous.length !== state.breakpoints.length ||
        previous.some((line, index) => line !== state.breakpoints[index]);
      if (changed && (state.sessionState === "paused" || state.sessionState === "running")) {
        sendPortCmd("setBreakpoints", { breakpoints: state.breakpoints });
      }
    } else if (msg.type === "LC_DEBUG_MONACO_ATTACHED") {
      if (Array.isArray(msg.breakpoints)) {
        state.breakpoints = msg.breakpoints;
        if (msg.snippets && typeof msg.snippets === "object") state.bpSnippets = msg.snippets;
        updateControls();
        renderBreakpoints();
      }
    }
  });

  // ==========================================================================
  // Rendering & State Transitions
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

  function syncThemeClasses() {
    const dark = isDarkTheme();
    const theme = dark ? "dark" : "light";
    if (topBtnEl) topBtnEl.dataset.theme = theme;
    if (tabBtnEl) tabBtnEl.dataset.theme = theme;
    const tabDivider = document.getElementById("lc-debug-tab-divider");
    if (tabDivider) tabDivider.dataset.theme = theme;
    if (observedTabbar) observedTabbar.dataset.lcDbgTheme = theme;
    if (panelHostEl) panelHostEl.classList.toggle("light", !dark);
    if (floatingBarEl) floatingBarEl.classList.toggle("light", !dark);
    if (casePopoverEl) casePopoverEl.dataset.theme = theme;
  }

  // ==========================================================================
  // Test Case Selection & Split-Button Popover
  // ==========================================================================

  function formatCasePreview(rawValue, metaData) {
    const text = String(rawValue || "").trim();
    if (!text) return "";
    const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const params = Array.isArray(metaData?.params) ? metaData.params : [];
    if (params.length > 0 && !metaData?.classname && lines.length === params.length) {
      return lines.map((line, i) => `${params[i].name}=${line}`).join(", ");
    }
    return lines.join(", ");
  }

  function getSelectedCase() {
    if (state.cases.length === 0) {
      return { label: "Case 1", value: "", custom: false };
    }
    const idx = Math.max(0, Math.min(state.selectedCaseIndex, state.cases.length - 1));
    state.selectedCaseIndex = idx;
    return state.cases[idx];
  }

  function normalizeCaseText(s) {
    return String(s || "").replace(/\r\n/g, "\n").trim();
  }

  function recomputeCustomFlags() {
    const ex = state.exampleValues;
    if (ex.length === 0) return;
    for (let i = 0; i < state.cases.length; i++) {
      const c = state.cases[i];
      if (i >= ex.length) {
        c.custom = true;
      } else {
        c.custom = Boolean(c.value) && normalizeCaseText(c.value) !== normalizeCaseText(ex[i]);
      }
    }
  }

  function mergeExamplesIntoCases(examples) {
    if (!Array.isArray(examples) || examples.length === 0) return;
    state.exampleValues = examples.slice();
    if (state.cases.length === 0) {
      state.cases = examples.map((val, i) => ({
        label: `Case ${i + 1}`,
        value: val,
        custom: false,
      }));
      return;
    }
    for (let i = 0; i < examples.length; i++) {
      if (!state.cases[i]) {
        state.cases[i] = { label: `Case ${i + 1}`, value: examples[i], custom: false };
      } else if (!state.cases[i].value) {
        state.cases[i].value = examples[i];
      }
    }
    recomputeCustomFlags();
  }

  function syncCasesFromDom(options = {}) {
    const contentApi = window.__LC_DEBUG_CONTENT__;
    const snap = contentApi?.getDomTestCaseSnapshot?.();
    if (!snap) return;

    const { tabs, domValue, savedCases } = snap;
    const activeIndex = tabs.length === 0 && domValue ? 0 : snap.activeIndex;
    const caseCount = Math.max(tabs.length, savedCases.length, state.exampleValues.length, activeIndex + 1);
    for (let index = 0; index < caseCount; index++) {
      const current = state.cases[index];
      const saved = savedCases[index] ?? current?.value ?? state.exampleValues[index] ?? "";
      state.cases[index] = {
        label: tabs[index]?.label || current?.label || `Case ${index + 1}`,
        value: index === activeIndex && domValue ? domValue : saved,
        custom: current?.custom ?? false,
      };
    }
    if (tabs.length && state.cases.length > caseCount) {
      state.cases.length = caseCount;
    }

    recomputeCustomFlags();

    if (options.adoptActiveIndex && activeIndex >= 0 && state.sessionState === "idle") {
      state.selectedCaseIndex = Math.min(activeIndex, Math.max(0, state.cases.length - 1));
    } else if (state.selectedCaseIndex >= state.cases.length && state.cases.length > 0) {
      state.selectedCaseIndex = state.cases.length - 1;
    }

    updateCaseUi();
  }

  async function ensureCasesLoaded() {
    const contentApi = window.__LC_DEBUG_CONTENT__;
    const slug = state.slug || contentApi?.getProblemSlug?.() || "";
    if (!slug) return;

    if (state.caseLoadSlug !== slug) {
      state.caseLoadSlug = slug;
      const quick = contentApi?.getCachedOrPageQuestion?.(slug);
      if (quick) {
        if (!state.metaData && quick.metaData) state.metaData = quick.metaData;
        const examples =
          quick.exampleTestcaseList?.length > 0
            ? quick.exampleTestcaseList
            : quick.sampleTestCase
              ? [quick.sampleTestCase]
              : [];
        mergeExamplesIntoCases(examples);
      }
      syncCasesFromDom({ adoptActiveIndex: true });

      if (!quick?.exampleTestcaseList?.length && contentApi?.fetchProblemCases) {
        const fetched = await contentApi.fetchProblemCases(slug);
        if (fetched && state.slug === slug) {
          if (!state.metaData && fetched.metaData) state.metaData = fetched.metaData;
          mergeExamplesIntoCases(fetched.examples);
          syncCasesFromDom({ adoptActiveIndex: false });
          refreshCasePopover?.();
        }
      }
    } else {
      syncCasesFromDom({ adoptActiveIndex: false });
    }
  }

  function updateCaseUi() {
    const sel = getSelectedCase();
    const preview = formatCasePreview(sel.value, state.metaData);
    const active = state.sessionState === "running" || state.sessionState === "paused";
    const startTip = preview
      ? `${L.btnStart} · ${sel.label}: ${preview}`
      : `${L.btnStart} · ${sel.label}`;

    if (topBtnEl) {
      const tag = topBtnEl.querySelector(".lc-dbg-case-tag");
      if (tag) tag.textContent = sel.label;
      const mainBtn = topBtnEl.querySelector(".lc-dbg-split-main");
      if (mainBtn) {
        mainBtn.title = active
          ? (isZh ? "猫步 · 打开调试面板" : "Mousetap — Open debug panel")
          : startTip;
      }
      const dropBtn = topBtnEl.querySelector(".lc-dbg-split-drop");
      if (dropBtn) {
        dropBtn.setAttribute("aria-expanded", casePopoverAnchor === "top" ? "true" : "false");
      }
    }

    if (dom?.controls) {
      if (dom.controls.btnStartCase) dom.controls.btnStartCase.textContent = sel.label;
      if (dom.controls.btnStart) dom.controls.btnStart.title = startTip;
      if (dom.controls.btnStartDrop) {
        dom.controls.btnStartDrop.setAttribute(
          "aria-expanded",
          casePopoverAnchor === "bottom" ? "true" : "false"
        );
      }
    }

    if (dom?.activeCaseChip) {
      if (active && state.runningCaseLabel) {
        dom.activeCaseChip.style.display = "inline-flex";
        dom.activeCaseChip.textContent = state.runningCaseLabel;
        dom.activeCaseChip.title = state.runningCasePreview
          ? `${state.runningCaseLabel}: ${state.runningCasePreview}`
          : state.runningCaseLabel;
      } else {
        dom.activeCaseChip.style.display = "none";
      }
    }
  }

  function closeCasePopover() {
    refreshCasePopover = null;
    if (casePopoverCleanup) {
      casePopoverCleanup();
      casePopoverCleanup = null;
    }
    if (casePopoverEl) {
      casePopoverEl.style.display = "none";
      casePopoverEl.innerHTML = "";
    }
    casePopoverAnchor = null;
    updateCaseUi();
  }

  function openCasePopover(anchorKind, anchorEl, focusIndex = state.selectedCaseIndex) {
    if (state.sessionState !== "idle" || state.starting) return;
    if (!anchorEl) return;

    syncCasesFromDom({ adoptActiveIndex: false });

    if (!casePopoverEl || !document.contains(casePopoverEl)) {
      casePopoverEl = document.createElement("div");
      casePopoverEl.id = "lc-debug-case-popover";
      casePopoverEl.setAttribute("role", "listbox");
      casePopoverEl.setAttribute("aria-label", L.caseSelectTip);
      document.body.appendChild(casePopoverEl);
    }
    casePopoverEl.dataset.theme = isDarkTheme() ? "dark" : "light";
    casePopoverEl.innerHTML = "";

    const cases = state.cases.length > 0 ? state.cases : [{ label: "Case 1", value: "", custom: false }];
    let focusedIdx = Math.max(0, Math.min(focusIndex, cases.length - 1));
    const itemEls = [];

    const selectCase = (idx) => {
      if (state.sessionState !== "idle" || state.starting) {
        closeCasePopover();
        return;
      }
      state.selectedCaseIndex = idx;
      closeCasePopover();
      updateCaseUi();
    };

    cases.forEach((c, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `lc-dbg-case-opt${idx === state.selectedCaseIndex ? " selected" : ""}`;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", idx === state.selectedCaseIndex ? "true" : "false");

      const topRow = document.createElement("div");
      topRow.className = "lc-dbg-case-opt-head";

      const check = document.createElement("span");
      check.className = "lc-dbg-case-opt-check";
      if (idx === state.selectedCaseIndex) check.innerHTML = ICONS.check;
      topRow.appendChild(check);

      const labelEl = document.createElement("span");
      labelEl.className = "lc-dbg-case-opt-label";
      labelEl.textContent = c.label || `Case ${idx + 1}`;
      topRow.appendChild(labelEl);

      if (c.custom) {
        const badge = document.createElement("span");
        badge.className = "lc-dbg-case-opt-badge";
        badge.textContent = L.caseCustomBadge;
        topRow.appendChild(badge);
      }
      btn.appendChild(topRow);

      const previewText = formatCasePreview(c.value, state.metaData);
      if (previewText) {
        const prevEl = document.createElement("div");
        prevEl.className = "lc-dbg-case-opt-preview";
        prevEl.textContent = previewText;
        btn.appendChild(prevEl);
      }

      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        selectCase(idx);
      });
      casePopoverEl.appendChild(btn);
      itemEls.push(btn);
    });

    casePopoverAnchor = anchorKind;
    refreshCasePopover = () => {
      closeCasePopover();
      if (anchorEl.isConnected) openCasePopover(anchorKind, anchorEl, focusedIdx);
    };
    casePopoverEl.style.display = "block";
    casePopoverEl.style.visibility = "hidden";

    // Measure & position with auto-flip for bottom panel
    const rect = anchorEl.getBoundingClientRect();
    const popRect = casePopoverEl.getBoundingClientRect();
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = anchorKind === "top" ? rect.right - popRect.width : rect.left;
    left = Math.max(8, Math.min(left, vw - popRect.width - 8));

    const spaceBelow = vh - rect.bottom - gap;
    const spaceAbove = rect.top - gap;
    const openUp = anchorKind === "bottom" ? spaceBelow < popRect.height + 12 && spaceAbove > spaceBelow : spaceBelow < popRect.height + 12 && spaceAbove > popRect.height;
    let top = openUp ? rect.top - popRect.height - gap : rect.bottom + gap;
    top = Math.max(8, Math.min(top, vh - popRect.height - 8));

    casePopoverEl.style.left = `${Math.round(left)}px`;
    casePopoverEl.style.top = `${Math.round(top)}px`;
    casePopoverEl.style.visibility = "visible";

    updateCaseUi();
    itemEls[focusedIdx]?.focus({ preventScroll: true });

    const onOutsidePointer = (e) => {
      const path = e.composedPath ? e.composedPath() : [e.target];
      if (path.includes(casePopoverEl) || path.includes(anchorEl)) return;
      closeCasePopover();
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeCasePopover();
        anchorEl.focus?.();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        focusedIdx = (focusedIdx + 1) % itemEls.length;
        itemEls[focusedIdx]?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        focusedIdx = (focusedIdx - 1 + itemEls.length) % itemEls.length;
        itemEls[focusedIdx]?.focus();
      } else if (e.key === "Enter" || e.key === " ") {
        if (document.activeElement && itemEls.includes(document.activeElement)) {
          e.preventDefault();
          selectCase(itemEls.indexOf(document.activeElement));
        }
      }
    };
    const onViewportChange = () => closeCasePopover();

    window.addEventListener("pointerdown", onOutsidePointer, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);

    casePopoverCleanup = () => {
      window.removeEventListener("pointerdown", onOutsidePointer, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }

  function toggleCasePopover(anchorKind, anchorEl) {
    if (state.sessionState !== "idle" || state.starting) return;
    if (casePopoverAnchor === anchorKind) {
      closeCasePopover();
    } else {
      closeCasePopover();
      openCasePopover(anchorKind, anchorEl);
    }
  }

  const HEADLINES = {
    ready: () => L.stateIdle,
    starting: () => L.stateStarting,
    running: () => L.stateRunning,
    paused: () => L.statePaused,
    done: () => L.stateDone,
    error: () => L.stateError,
  };

  function setStatus(cls, text) {
    if (refreshRequired) return;
    state.statusClass = cls;
    state.statusText = text;
    if (dom) {
      dom.statusDot.className = `status-dot ${cls}`;
      dom.headline.className = `headline ${cls}`;
      dom.headlineText.textContent = (HEADLINES[cls] || HEADLINES.ready)();
      dom.statusMsg.textContent = text;
      dom.statusMsg.title = text;
    }
  }

  // LeetCode "Test Result"-style block: coloured label above a fill box.
  function resultText(value) {
    if (value?.k === "int" && typeof value.v === "string" && /^-?\d+$/.test(value.v)) return value.v;
    if (value?.k === "seq" && Array.isArray(value.items)) {
      const parts = value.items.map(resultText);
      if (value.len > parts.length) parts.push("…");
      return `[${parts.join(",")}]`;
    }
    if (["bool", "float", "str", "char"].includes(value?.k)) return JSON.stringify(value.v);
    if (value?.k === "null") return "null";
    return JSON.stringify(value);
  }

  function showResult(ok, text, vizEl = null) {
    if (!dom) return;
    const b = dom.resultBanner;
    b.innerHTML = "";
    b.className = `result-banner ${ok ? "ok" : "err"}`;
    const label = document.createElement("div");
    label.className = "out-label";
    label.textContent = ok ? L.returnLabel : L.errorLabel;
    const box = document.createElement("div");
    box.className = "result-box";
    box.textContent = text;
    if (vizEl) {
      const viz = document.createElement("div");
      viz.className = "viz-box";
      viz.appendChild(vizEl);
      box.appendChild(viz);
    }
    b.append(label, box);
    b.style.display = "block";
  }

  function clearVariables(msg = L.varsIdle) {
    state.prevLocals = null;
    if (!dom) return;
    dom.varList.innerHTML = `<div class="empty-state">${msg}</div>`;
  }

  function clearSessionRuntimeUI(statusCls = "ready", statusMsg = L.stopped) {
    installPrompt?.abort();
    installPrompt = null;
    stopHeartbeat();
    state.runId = null;
    state.starting = false;
    clearPendingExpands();
    state.sessionState = "idle";
    resetEvalQueue();
    setMonacoActiveLine(null);
    clearVariables(L.varsIdle);
    clearWatchValues();
    updateControls();
    setStatus(statusCls, statusMsg);
  }

  function positionFloatingBar() {
    if (!floatingBarEl) return;
    if (floatCustomPos) {
      floatingBarEl.style.left = `${floatCustomPos.left}px`;
      floatingBarEl.style.top = `${floatCustomPos.top}px`;
      floatingBarEl.style.transform = "none";
      return;
    }
    // Center over the Code Editor pane (VS Code style: top-center of editor)
    const editorEl = document.querySelector(".monaco-editor");
    if (editorEl) {
      const r = editorEl.getBoundingClientRect();
      if (r.width > 160 && r.height > 80) {
        const centerX = Math.round(r.left + r.width / 2);
        const topY = Math.max(8, Math.round(r.top + 6));
        floatingBarEl.style.left = `${centerX}px`;
        floatingBarEl.style.top = `${topY}px`;
        floatingBarEl.style.transform = "translateX(-50%)";
        return;
      }
    }
    floatingBarEl.style.left = "50%";
    floatingBarEl.style.top = "54px";
    floatingBarEl.style.transform = "translateX(-50%)";
  }

  function updateControls() {
    syncThemeClasses();
    const paused = state.sessionState === "paused";
    const active = state.sessionState === "running" || paused;

    if (active || state.starting) {
      if (casePopoverAnchor) closeCasePopover();
    }

    if (topBtnEl) {
      topBtnEl.classList.toggle("lc-dbg-active", active);
      topBtnEl.classList.toggle("lc-dbg-paused", paused);
      topBtnEl.classList.toggle("lc-dbg-starting", state.starting);
      const label = topBtnEl.querySelector(".lc-dbg-btn-label");
      if (label) {
        label.textContent = paused ? L.debugBtnPaused : active ? L.debugBtnRunning : L.debugBtn;
      }
      const mainBtn = topBtnEl.querySelector(".lc-dbg-split-main");
      const dropBtn = topBtnEl.querySelector(".lc-dbg-split-drop");
      if (mainBtn) mainBtn.disabled = state.starting;
      if (dropBtn) dropBtn.disabled = active || state.starting;
    }

    if (tabBtnEl) {
      if (refreshRequired && !tabBtnEl.classList.contains("lc-refresh")) {
        tabBtnEl.classList.add("lc-refresh");
        tabBtnEl.title = L.refresh;
        tabBtnEl.setAttribute("aria-label", `${L.tabTitle}. ${L.refresh}`);
      }
      tabBtnEl.classList.toggle("lc-dbg-tab-running", active);
      const badge = tabBtnEl.querySelector(".lc-dbg-tab-dot");
      if (badge) {
        badge.style.display = active ? "inline-block" : "none";
        badge.style.background = paused ? "#ffa116" : "#28c244";
      }
    }

    if (floatingBarEl && floatDom) {
      floatingBarEl.style.display = active ? "flex" : "none";
      if (active) positionFloatingBar();
    }

    for (const c of [floatDom, dom?.controls]) {
      if (!c) continue;
      c.btnContinue.disabled = !paused;
      c.btnStepOver.disabled = !paused;
      c.btnStepInto.disabled = !paused;
      c.btnStepOut.disabled = !paused;
      c.btnRestart.disabled = state.starting;
      c.btnStop.disabled = !active;
    }

    if (dom) {
      if (dom.controls.startGroup) {
        dom.controls.startGroup.style.display = active ? "none" : "inline-flex";
        dom.controls.startGroup.classList.toggle("disabled", state.starting);
      }
      if (dom.controls.btnStart) {
        dom.controls.btnStart.disabled = state.starting || refreshRequired;
      }
      if (dom.controls.btnStartDrop) {
        dom.controls.btnStartDrop.disabled = active || state.starting;
      }
      if (dom.controls.activeControls) {
        dom.controls.activeControls.style.display = active ? "inline-flex" : "none";
      }
      dom.controls.btnRestart.title = L.btnRestart;
      dom.controls.btnRestart.setAttribute("aria-label", L.btnRestart);
      // Runtime name (e.g. "unkernel (cpp)") stays available as a tooltip
      // on the status headline instead of a header chip.
      dom.headline.title = state.runtimeLabel || "";
      if (refreshRequired && !dom.statusMsg.classList.contains("refresh")) {
        dom.headline.style.display = "none";
        dom.statusMsg.classList.add("refresh");
        dom.statusMsg.setAttribute("role", "status");
        dom.statusMsg.title = L.refresh;
        dom.statusMsg.textContent = L.refresh;
        dom.statusMsg.insertAdjacentHTML("afterbegin", refreshIcon);
      }
    }
    if (panelHostEl) panelHostEl.dataset.runtime = state.runtimeLabel || "";
    updateCaseUi();
  }

  function bindStepButtons(c) {
    if (c.btnStart) {
      c.btnStart.addEventListener("click", () => startNativeDebug());
    }
    if (c.btnStartDrop) {
      c.btnStartDrop.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleCasePopover("bottom", c.startGroup || c.btnStartDrop);
      });
    }
    c.btnContinue.addEventListener("click", () => sendStepCommand("continue"));
    c.btnStepOver.addEventListener("click", () => sendStepCommand("stepOver"));
    c.btnStepInto.addEventListener("click", () => sendStepCommand("stepInto"));
    c.btnStepOut.addEventListener("click", () => sendStepCommand("stepOut"));
    c.btnRestart.addEventListener("click", () => {
      if (state.sessionState !== "idle") sendPortCmd("stop");
      startNativeDebug();
    });
    c.btnStop.addEventListener("click", () => sendStepCommand("stop"));
  }

  function renderBreakpoints() {
    if (!dom) return;
    const bps = [...state.breakpoints].sort((a, b) => a - b);
    dom.bpCount.textContent = bps.length ? String(bps.length) : "";
    dom.bpClearBtn.style.display = bps.length ? "inline-flex" : "none";
    dom.bpList.innerHTML = "";
    if (bps.length === 0) {
      dom.bpList.innerHTML = `<div class="empty-state">${L.bpsEmpty}</div>`;
      return;
    }
    const pausedLine = state.sessionState === "paused" ? state.activeLine : null;
    for (const line of bps) {
      const row = document.createElement("div");
      row.className = `bp-row${line === pausedLine ? " hit" : ""}`;
      row.tabIndex = 0;
      row.setAttribute("role", "button");

      const dot = document.createElement("span");
      dot.className = "bp-dot";
      const lineEl = document.createElement("span");
      lineEl.className = "bp-line";
      lineEl.textContent = L.bpLine(line);
      const code = document.createElement("span");
      code.className = "bp-code";
      code.textContent = String(state.bpSnippets[line] ?? "").trim();
      code.title = code.textContent;

      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "watch-rm";
      rm.title = L.bpRemove;
      rm.setAttribute("aria-label", L.bpRemove);
      rm.textContent = "×";
      rm.addEventListener("click", (e) => {
        e.stopPropagation();
        removeBreakpoint(line);
      });

      row.addEventListener("click", () => revealEditorLine(line));
      row.addEventListener("keydown", (e) => {
        if (e.target !== row) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          revealEditorLine(line);
        } else if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          removeBreakpoint(line);
        }
      });
      row.append(dot, lineEl, code, rm);
      dom.bpList.appendChild(row);
    }
  }

  function renderVariables(locals, options = {}) {
    if (!dom) return;
    dom.varList.innerHTML = "";
    const crash = options.crash || null;
    if (crash) {
      const banner = document.createElement("div");
      banner.className = "crash-snapshot-banner";
      const locParts = [];
      if (typeof crash.line === "number" && crash.line >= 1) {
        locParts.push(isZh ? `第 ${crash.line} 行` : `line ${crash.line}`);
      }
      if (crash.func) locParts.push(crash.func);
      banner.textContent = locParts.length
        ? `${L.crashSnapshot} · ${locParts.join(" · ")}`
        : L.crashSnapshot;
      if (typeof crash.line === "number" && crash.line >= 1) {
        banner.classList.add("clickable");
        banner.addEventListener("click", () => revealEditorLine(crash.line));
      }
      dom.varList.appendChild(banner);
    }
    let entries = Object.entries(locals || {});
    if (state.language === "cpp" || state.language === "c") {
      entries = entries.filter(([name]) => !CPP_ARTIFICIAL_LOCAL_RE.test(name));
    }
    if (entries.length === 0) {
      state.prevLocals = {};
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = L.noLocalsInFrame;
      dom.varList.appendChild(empty);
      return;
    }
    const prev = state.prevLocals;
    const opts = valueOptions();
    if (crash) opts.onExpand = null;
    for (const [name, val] of entries) {
      const isRich = VV.isRichDVal(val);
      const changed = Boolean(prev && Object.prototype.hasOwnProperty.call(prev, name) && !VV.dvalEqual(prev[name], val));
      const row = document.createElement("div");
      row.className = `kv-row var-row${isRich ? " rich" : ""}`;
      const nameEl = document.createElement("span");
      nameEl.className = "var-name";
      nameEl.textContent = name;
      const node = VV.renderNode(val, { ...opts, changed }, nameEl);
      const firstLine = node.querySelector(".dv-line");
      if (firstLine) {
        const watched = isWatchedExpr(name);
        const watchBtn = document.createElement("button");
        watchBtn.type = "button";
        watchBtn.className = `var-watch-btn${watched ? " watched" : ""}`;
        watchBtn.dataset.varName = name;
        watchBtn.dataset.tip = watched ? L.watchAddedVar : L.watchAddVar;
        watchBtn.setAttribute("aria-label", watched ? L.watchAddedVar : L.watchAddVar);
        watchBtn.innerHTML = ICONS.eye;
        watchBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!isWatchedExpr(name)) {
            addWatchExpression(name);
          }
        });
        firstLine.appendChild(watchBtn);
      }
      row.appendChild(node);
      dom.varList.appendChild(row);
    }
    state.prevLocals = locals || {};
  }

  function isWatchedExpr(expr) {
    return state.watches.some((w) => w.expr === expr);
  }

  function syncVariableWatchButtons() {
    if (!dom?.varList) return;
    const btns = dom.varList.querySelectorAll(".var-watch-btn");
    for (const btn of btns) {
      const name = btn.dataset.varName || "";
      const watched = isWatchedExpr(name);
      btn.classList.toggle("watched", watched);
      const tip = watched ? L.watchAddedVar : L.watchAddVar;
      btn.dataset.tip = tip;
      btn.setAttribute("aria-label", tip);
    }
  }

  function renderWatches() {
    if (!dom) return;
    if (state.watches.length === 0) {
      dom.watchList.innerHTML = `<div class="empty-state">${L.watchEmpty}</div>`;
      return;
    }
    dom.watchList.querySelector(".empty-state")?.remove();
    for (const w of state.watches) {
      if (w.row?.parentNode === dom.watchList && w.rendered === w.value && w.renderedError === w.error) continue;
      const isRich =
        w.hasValue &&
        !w.error &&
        VV.isRichDVal(w.value);

      const row = document.createElement("div");
      row.className = `kv-row watch-row${isRich ? " rich" : ""}`;

      const line = document.createElement("div");
      line.className = "kv-line";

      const exprEl = document.createElement("span");
      exprEl.className = "watch-expr";
      exprEl.textContent = w.expr;
      line.appendChild(exprEl);

      const sep = document.createElement("span");
      sep.className = "var-sep";
      sep.textContent = "=";
      line.appendChild(sep);

      if (!w.hasValue) {
        const na = document.createElement("span");
        na.className = "val-null";
        na.textContent = L.notAvail;
        line.appendChild(na);
      } else if (w.error) {
        const err = document.createElement("span");
        err.className = "val-err";
        err.textContent = w.error;
        line.appendChild(err);
      } else if (!isRich) {
        line.appendChild(renderValueElement(w.value));
      }

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "watch-rm";
      rmBtn.title = "Remove watch";
      rmBtn.textContent = "×";
      rmBtn.addEventListener("click", () => {
        row.remove();
        state.watches = state.watches.filter((x) => x.id !== w.id);
        renderWatches();
        syncVariableWatchButtons();
      });
      line.appendChild(rmBtn);
      row.appendChild(line);

      if (isRich) {
        row.appendChild(renderValueElement(w.value));
      }

      const previous = w.row;
      w.row = row;
      w.rendered = w.value;
      w.renderedError = w.error;
      if (previous?.parentNode === dom.watchList) {
        const expanded = previous.querySelector(".dv-children")?.style.display === "block";
        previous.replaceWith(row);
        if (expanded) row.querySelector(".dv-expandable")?.click();
      } else {
        dom.watchList.appendChild(row);
      }
    }
  }

  function addWatchExpression(rawExpr) {
    const expr = (rawExpr || "").trim();
    if (!expr) return;
    if (isWatchedExpr(expr)) return;
    const item = {
      id: state.nextWatchId++,
      expr,
      value: undefined,
      error: null,
      hasValue: false,
    };
    state.watches.push(item);
    renderWatches();
    syncVariableWatchButtons();
    if (state.sessionState === "paused") {
      enqueueEval({ kind: "watch", id: item.id, expr: item.expr });
    }
  }

  function appendConsoleEval(expr, ev) {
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
    dom.evalHistory.appendChild(item);
    dom.consoleScroll.scrollTop = dom.consoleScroll.scrollHeight;
  }

  // ==========================================================================
  // Debug Actions & Event Handling
  // ==========================================================================

  function handleAdapterEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    if (typeof ev.stdout === "string") {
      const mode = globalThis.LC_LANGUAGES[state.language]?.capabilities.stdoutSnapshot;
      const snapshot = mode === "always" || (mode === "exit" && ev.event === "exited");
      state.stdout = snapshot ? ev.stdout : state.stdout + ev.stdout;
      if (dom) dom.consoleOutput.textContent = state.stdout;
    }
    switch (ev.event) {
      case "reused":
      case "ready":
        state.booted = true;
        setStatus("running", ev.event === "reused" ? L.reused : `${state.runtimeLabel || state.language} ready`);
        break;
      case "status":
        setStatus(state.booted ? "running" : "starting", ev.message || "Working...");
        break;
      case "stopped":
        state.sessionState = "paused";
        state.booted = true;
        state.activeFunction = ev.function || "";
        resetEvalQueue();
        clearPendingExpands();
        setMonacoActiveLine(ev.line ?? null);
        renderVariables(ev.locals);
        updateControls();
        setStatus("paused", isZh
          ? `${state.activeFunction || "当前栈帧"} · 第 ${ev.line} 行`
          : `Paused at ${state.activeFunction || "<frame>"} : line ${ev.line}`);
        evaluateAllWatches();
        break;
      case "evalResult": {
        const cur = state.activeEval;
        state.activeEval = null;
        if (cur?.kind === "watch") {
          const w = state.watches.find((x) => x.id === cur.id);
          if (w) {
            w.hasValue = true;
            w.error = ev.error || null;
            w.value = ev.result;
            renderWatches();
          }
        } else if (cur?.kind === "console") {
          appendConsoleEval(cur.expr, ev);
        }
        pumpEvalQueue();
        break;
      }
      case "expandResult": {
        const p = pendingExpands.get(ev.reqId);
        if (p) {
          pendingExpands.delete(ev.reqId);
          if (!p.isCurrent()) p.reject(new Error(expiredMessage));
          else if (ev.error) p.reject(new Error(ev.error));
          else if ((ev.ref != null && ev.ref !== p.ref) || (ev.start != null && ev.start !== p.start)) {
            p.reject(new Error(isZh ? "变量分页不匹配" : "Mismatched variable page"));
          } else p.resolve(ev.value);
        }
        break;
      }
      case "exited": {
        stopHeartbeat();
        state.runId = null;
        state.sessionState = "idle";
        resetEvalQueue();
        clearPendingExpands();
        const crashLine = typeof ev.line === "number" && ev.line >= 1 ? ev.line : null;
        const hasCrashLocals = Boolean(ev.error && ev.locals && typeof ev.locals === "object");
        const hasCrashSnapshot = Boolean(ev.error && (crashLine != null || hasCrashLocals));
        if (hasCrashSnapshot) {
          setMonacoActiveLine(crashLine, "crash");
          if (hasCrashLocals) {
            renderVariables(ev.locals, { crash: { line: crashLine, func: ev.function || "" } });
          } else {
            clearVariables(L.varsIdle);
          }
        } else {
          setMonacoActiveLine(null);
          clearVariables(L.varsIdle);
        }
        clearWatchValues();
        updateControls();
        if (ev.error) {
          showResult(false, String(ev.error));
          if (crashLine != null && hasCrashLocals) {
            setStatus(
              "error",
              isZh ? `第 ${crashLine} 行崩溃（已冻结变量快照）` : `Crashed at line ${crashLine} (snapshot preserved)`
            );
          } else if (crashLine != null) {
            setStatus("error", isZh ? `第 ${crashLine} 行运行出错` : `Runtime error at line ${crashLine}`);
          } else {
            setStatus("error", isZh ? "运行/编译出错（见右侧输出）" : "Exited with error (see Output)");
          }
        } else {
          const vizEl = resultDiagram(state.metaData?.return?.type, ev.returnValue);
          const text = resultText(ev.returnValue);
          showResult(true, text, vizEl);
          setStatus("done", `${L.returnLabel} = ${text}`);
        }
        break;
      }
      case "error":
        clearSessionRuntimeUI("error", ev.message || "Debugger error");
        showResult(false, ev.message || "Unknown debugger error");
        break;
    }
  }

  async function startNativeDebug() {
    if (state.starting) return;
    closeCasePopover();
    ensureMounted();
    openDebugPanel();
    if (!checkExtension()) return;

    syncCasesFromDom({ adoptActiveIndex: false });
    const chosenCase = getSelectedCase();
    state.runningCaseLabel = chosenCase.label || "Case 1";
    state.runningCasePreview = formatCasePreview(chosenCase.value, state.metaData);

    state.starting = true;
    const runId = crypto.randomUUID();
    state.runId = runId;
    state.pauseId = 0;
    clearPendingExpands();
    state.stdout = "";
    resetEvalQueue();
    state.sessionState = "running";
    setMonacoActiveLine(null);
    clearWatchValues();
    if (dom) {
      dom.consoleOutput.textContent = "";
      dom.evalHistory.innerHTML = "";
      dom.resultBanner.style.display = "none";
      clearVariables(L.running);
    }
    updateControls();
    state.booted = false;
    setStatus("running", L.running);

    try {
      const contentApi = window.__LC_DEBUG_CONTENT__;
      if (!contentApi?.getProblemState) {
        throw new Error("LeetCode page extractor not ready.");
      }
      const prob = await contentApi.getProblemState();
      if (!checkExtension() || state.runId !== runId) return;
      if (!prob?.ok) {
        throw new Error(prob?.error || "Failed to read LeetCode problem state.");
      }
      state.metaData = prob.metaData || {};
      state.language = prob.language;
      mergeExamplesIntoCases(prob.exampleTestcaseList);
      const selected = getSelectedCase();
      if (!selected.value.trim() && (selected.custom || state.selectedCaseIndex > 0)) {
        throw new Error(`${selected.label}: ${L.caseMissingInput}`);
      }
      const effectiveTestCase = selected.value || prob.testCase || "";
      state.runningCaseLabel = selected.label || "Case 1";
      state.runningCasePreview = formatCasePreview(effectiveTestCase, state.metaData);
      const spec = globalThis.LC_LANGUAGES[state.language];
      state.runtimeLabel = `${spec.backend} (${spec.id})`;
      updateControls();

      if (globalThis.LC_PROFILE === "full" && !["javascript", "typescript", "python"].includes(spec.id)) {
        installPrompt = new AbortController();
        const ready = await globalThis.ensureLanguageInstalled(spec.id, installPrompt.signal);
        if (state.runId !== runId) return;
        installPrompt = null;
        if (!ready) {
          clearSessionRuntimeUI();
          return;
        }
      }

      sendPortCmd("start", {
        language: state.language,
        metaData: state.metaData,
        code: prob.code || "",
        testCase: effectiveTestCase,
        breakpoints: state.breakpoints,
      });
    } catch (err) {
      if (checkExtension() && state.runId === runId) clearSessionRuntimeUI("error", err?.message || String(err));
    } finally {
      if (state.runId === runId) state.starting = false;
      updateControls();
    }
  }

  function sendStepCommand(cmd) {
    if (cmd === "stop") {
      sendPortCmd("stop");
      clearSessionRuntimeUI("ready", L.stopped);
      return;
    }
    if (state.sessionState !== "paused") return;
    clearPendingExpands();
    resetEvalQueue();
    state.sessionState = "running";
    if (cmd === "continue") clearVariables(L.varsRunning);
    updateControls();
    setStatus("running", `Executing ${cmd}...`);
    sendPortCmd(cmd);
  }

  // ==========================================================================
  // Floating VS Code Debug Control Bar (Shadow DOM, Draggable)
  // ==========================================================================

  function ensureFloatingBar() {
    if (floatingBarEl && document.contains(floatingBarEl)) return floatingBarEl;
    if (!floatingBarEl) {
      floatingBarEl = document.createElement("div");
      floatingBarEl.id = "lc-debug-floating-bar";
      const root = floatingBarEl.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = `
        :host {
          --bar-bg: #303030;
          --bar-border: rgba(255, 255, 255, 0.1);
          --bar-shadow: 0 4px 16px rgba(0, 0, 0, 0.4), 0 1px 3px rgba(0, 0, 0, 0.3);
          --hover: rgba(255, 255, 255, 0.1);
          --sep: rgba(255, 255, 255, 0.12);
          --grip: rgba(219, 221, 226, 0.4);
          --blue: #3b9eff;
          --green: #28c244;
          --red: #f8615c;
          position: fixed;
          z-index: 10000;
          display: none;
          align-items: center;
          gap: 2px;
          padding: 3px 4px;
          border-radius: 8px;
          background: var(--bar-bg);
          border: 1px solid var(--bar-border);
          box-shadow: var(--bar-shadow);
          user-select: none;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }
        :host(.light) {
          --bar-bg: #ffffff;
          --bar-border: rgba(0, 0, 0, 0.08);
          --bar-shadow: 0 4px 16px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.08);
          --hover: rgba(0, 10, 32, 0.05);
          --sep: rgba(0, 0, 0, 0.08);
          --grip: rgba(60, 60, 67, 0.36);
          --blue: #007bff;
          --green: #01b328;
          --red: #ef4743;
        }
        .grip {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 14px;
          height: 24px;
          color: var(--grip);
          cursor: grab;
        }
        .grip:active { cursor: grabbing; }
        ${STEP_BUTTON_CSS}
      `;
      root.appendChild(style);

      const frag = document.createElement("div");
      frag.style.cssText = "display:flex;align-items:center;gap:2px;";
      frag.innerHTML = `
        <div id="f-grip" class="grip" title="Drag toolbar">
          <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
            <circle cx="3" cy="3" r="1.1"/><circle cx="7" cy="3" r="1.1"/>
            <circle cx="3" cy="7" r="1.1"/><circle cx="7" cy="7" r="1.1"/>
            <circle cx="3" cy="11" r="1.1"/><circle cx="7" cy="11" r="1.1"/>
          </svg>
        </div>
        ${stepButtonsHtml("f")}
      `;
      root.appendChild(frag);

      floatDom = { grip: root.getElementById("f-grip"), ...queryStepButtons(root, "f") };

      bindStepButtons(floatDom);

      // Drag behavior on grip
      let dragging = false;
      let startX = 0;
      let startY = 0;
      let origLeft = 0;
      let origTop = 0;
      floatDom.grip.addEventListener("mousedown", (e) => {
        e.preventDefault();
        dragging = true;
        const rect = floatingBarEl.getBoundingClientRect();
        origLeft = rect.left;
        origTop = rect.top;
        startX = e.clientX;
        startY = e.clientY;
        floatingBarEl.style.transform = "none";
        floatingBarEl.style.left = `${origLeft}px`;
        floatingBarEl.style.top = `${origTop}px`;
      });
      window.addEventListener("mousemove", (e) => {
        if (!dragging) return;
        const left = Math.max(4, Math.min(window.innerWidth - 180, origLeft + (e.clientX - startX)));
        const top = Math.max(4, Math.min(window.innerHeight - 40, origTop + (e.clientY - startY)));
        floatCustomPos = { left, top };
        floatingBarEl.style.left = `${left}px`;
        floatingBarEl.style.top = `${top}px`;
      });
      window.addEventListener("mouseup", () => {
        dragging = false;
      });
    }

    if (document.body && floatingBarEl.parentElement !== document.body) {
      document.body.appendChild(floatingBarEl);
    }
    return floatingBarEl;
  }

  // ==========================================================================
  // Bottom Shadow DOM Panel Builder (Variables + Watch + Debug Console)
  // ==========================================================================

  function addPanelSplitter(container, vertical, label) {
    const first = container.firstElementChild;
    const handle = document.createElement("div");
    handle.className = "splitter";
    handle.tabIndex = 0;
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-label", label);
    handle.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
    first.after(handle);

    const dimension = vertical ? "width" : "height";
    const coordinate = vertical ? "clientX" : "clientY";
    const size = () => first.getBoundingClientRect()[dimension];
    const available = () => container.getBoundingClientRect()[dimension] - 1;
    function resize(pixels) {
      const total = available();
      if (total <= 0) return;
      const minimum = Math.min(vertical ? 120 : 56, total * 0.45);
      const ratio = Math.max(minimum, Math.min(total - minimum, pixels)) / total;
      first.style.flex = `0 0 calc(${ratio * 100}% - ${ratio}px)`;
      first.style.maxHeight = "none";
      handle.setAttribute("aria-valuenow", Math.round(ratio * 100));
    }
    function reset() {
      first.style.removeProperty("flex");
      first.style.removeProperty("max-height");
      handle.removeAttribute("aria-valuenow");
    }

    let offset = 0;
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      event.stopPropagation();
      offset = event[coordinate] - size();
      handle.setPointerCapture(event.pointerId);
      handle.classList.add("dragging");
    });
    handle.addEventListener("pointermove", (event) => {
      if (handle.hasPointerCapture(event.pointerId)) resize(event[coordinate] - offset);
    });
    handle.addEventListener("lostpointercapture", () => handle.classList.remove("dragging"));
    handle.addEventListener("dblclick", reset);
    handle.addEventListener("keydown", (event) => {
      const keys = vertical ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
      if (event.key === "Enter") reset();
      else if (keys.includes(event.key)) resize(size() + (event.key === keys[0] ? -12 : 12));
      else return;
      event.preventDefault();
      event.stopPropagation();
    });
  }

  function buildPanelShadowDom(host) {
    const root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      ${VV.STYLES}
      :host {
        /* LeetCode dark tokens (measured from leetcode.com) */
        --bg: #262626;
        --fill-1: rgba(255, 255, 255, 0.06);
        --fill-2: rgba(255, 255, 255, 0.14);
        --fill-3: rgba(255, 255, 255, 0.1);
        --divider: rgba(255, 255, 255, 0.1);
        --text: #f5f5f5;
        --label-2: rgba(239, 241, 246, 0.75);
        --label-3: rgba(219, 221, 226, 0.6);
        --label-4: rgba(219, 221, 226, 0.36);
        --green: #28c244;
        --red: #f8615c;
        --orange: #ffa116;
        --blue: #3b9eff;
        --green-bg: rgba(40, 194, 68, 0.12);
        --red-bg: rgba(248, 97, 92, 0.12);
        --var-name: #f5f5f5;
        --val-num: #ffa116;
        --val-str: #28c244;
        --val-bool: #3b9eff;
        --hover: var(--fill-3);
        --sep: var(--divider);
        --mono: Menlo, Monaco, Consolas, "Courier New", monospace;
        --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji";
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        background: var(--bg);
        color: var(--text);
        font-family: var(--sans);
        font-size: 14px;
        box-sizing: border-box;
        overflow: hidden;
      }
      :host(.light) {
        --bg: #ffffff;
        --fill-1: rgba(0, 0, 0, 0.02);
        --fill-2: rgba(0, 10, 32, 0.08);
        --fill-3: rgba(0, 10, 32, 0.05);
        --divider: rgba(0, 0, 0, 0.08);
        --text: #262626;
        --label-2: rgba(60, 60, 67, 0.75);
        --label-3: rgba(60, 60, 67, 0.6);
        --label-4: rgba(60, 60, 67, 0.36);
        --green: #01b328;
        --red: #ef4743;
        --orange: #e68a00;
        --blue: #007bff;
        --green-bg: rgba(1, 179, 40, 0.08);
        --red-bg: rgba(239, 71, 67, 0.08);
        --var-name: #262626;
        --val-num: #c06c00;
        --val-str: #01892a;
        --val-bool: #007bff;
      }
      * { box-sizing: border-box; }
      button { font-family: inherit; }

      /* Header: LeetCode "Test Result" style headline + meta chips */
      .infobar {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 16px 8px;
        flex-shrink: 0;
        min-width: 0;
      }
      .headline {
        display: inline-flex;
        margin-left: auto;
        align-items: center;
        gap: 6px;
        font-size: 16px;
        font-weight: 600;
        color: var(--label-2);
        flex-shrink: 0;
      }
      .headline.starting { color: var(--label-2); }
      .headline.running { color: var(--blue); }
      .headline.paused { color: var(--orange); }
      .headline.done { color: var(--green); }
      .headline.error { color: var(--red); }
      .status-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex-shrink: 0;
        background: currentColor;
      }
      .status-dot.starting, .status-dot.running { animation: lc-pulse 1.1s ease-in-out infinite; }
      @keyframes lc-pulse { 50% { opacity: 0.3; } }
      @media (prefers-reduced-motion: reduce) { .status-dot.starting, .status-dot.running { animation: none; } }
      .status-msg {
        color: var(--label-3);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        font-size: 13px;
        min-width: 0;
      }
      .status-msg.refresh {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: 1;
        color: #e8bd67;
        white-space: normal;
        font-size: 12px;
        line-height: 1.45;
      }
      .status-msg.refresh .lc-refresh-icon { flex: none; }
      :host(.light) .status-msg.refresh { color: #895b08; }
      /* IDEA-style step toolbar inside the panel header */
      .toolbar { display: flex; align-items: center; gap: 2px; flex-shrink: 0; margin-left: -4px; }
      ${STEP_BUTTON_CSS}
      .close-btn {
        display: none;
        width: 24px;
        height: 24px;
        align-items: center;
        justify-content: center;
        border: none;
        border-radius: 5px;
        background: transparent;
        color: var(--label-3);
        cursor: pointer;
        font-size: 14px;
      }
      .close-btn:hover { background: var(--fill-3); color: var(--text); }
      :host(.drawer-mode) .close-btn { display: inline-flex; }

      /* Body: two columns separated by a LeetCode-style hairline */
      .body {
        display: flex;
        flex: 1;
        min-height: 0;
        overflow: hidden;
        border-top: 1px solid var(--divider);
      }
      .col {
        display: flex;
        flex: 1;
        min-width: 0;
        flex-direction: column;
        min-height: 0;
        overflow: hidden;
      }
      .col:first-child { flex: 1.1; }
      .splitter {
        position: relative;
        z-index: 1;
        flex: 0 0 1px;
        background: var(--divider);
        cursor: row-resize;
        touch-action: none;
        user-select: none;
      }
      .splitter::before { content: ""; position: absolute; inset: -4px 0; }
      .body > .splitter { cursor: col-resize; z-index: 2; }
      .body > .splitter::before { inset: 0 -4px; }
      .splitter:is(:hover, :focus-visible, .dragging) {
        background: var(--blue);
        box-shadow: 0 0 0 1px var(--blue);
      }
      .pane-section {
        display: flex;
        flex-direction: column;
        min-height: 0;
        overflow: hidden;
      }
      .pane-section.vars-sec { flex: 1.3; }
      .pane-section.watch-sec { flex: 1; }
      .pane-section.bp-sec { flex: 0 1 auto; max-height: 40%; }
      .pane-section.out-sec-wrap { flex: 1; }
      .bp-sec .scroll { gap: 2px; padding-bottom: 8px; }
      .sec-count { margin-left: 6px; color: var(--label-4); font-variant-numeric: tabular-nums; }
      .sec-title { display: inline-flex; align-items: center; }
      .bp-row {
        display: flex;
        align-items: center;
        gap: 8px;
        min-height: 26px;
        padding: 0 4px 0 8px;
        border-radius: 6px;
        font-size: 13px;
        cursor: pointer;
        flex-shrink: 0;
        outline: none;
      }
      .bp-row:hover, .bp-row:focus-visible { background: var(--fill-3); }
      .bp-row:focus-visible { box-shadow: inset 0 0 0 1px var(--blue); }
      .bp-row.hit { background: rgba(255, 161, 22, 0.14); }
      .bp-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--red); flex-shrink: 0; }
      .bp-row.hit .bp-dot { background: var(--orange); }
      .bp-line { color: var(--label-3); font-size: 12px; flex-shrink: 0; min-width: 44px; font-variant-numeric: tabular-nums; }
      .bp-code {
        flex: 1;
        min-width: 0;
        font-family: var(--mono);
        font-size: 12px;
        color: var(--label-2);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .bp-row:hover .watch-rm, .bp-row:focus-within .watch-rm { opacity: 1; }
      .sec-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        height: 32px;
        padding: 0 10px 0 16px;
        font-size: 12px;
        font-weight: 500;
        color: var(--label-3);
        flex-shrink: 0;
      }
      .sec-action {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        border: none;
        background: transparent;
        color: var(--label-3);
        cursor: pointer;
        padding: 0;
        border-radius: 5px;
      }
      .sec-action:hover { background: var(--fill-3); color: var(--text); }
      .scroll {
        flex: 1;
        min-height: 0;
        overflow: auto;
        overscroll-behavior: contain;
        padding: 0 16px 12px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .empty-state {
        color: var(--label-4);
        font-size: 13px;
        padding: 2px 0;
      }
      .crash-snapshot-banner {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 10px;
        border-radius: 6px;
        background: rgba(239, 71, 67, 0.14);
        border: 1px solid rgba(239, 71, 67, 0.35);
        color: #ef4743;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.3;
      }
      .crash-snapshot-banner.clickable {
        cursor: pointer;
      }
      .crash-snapshot-banner.clickable:hover {
        background: rgba(239, 71, 67, 0.22);
      }

      /* Variable / watch rows: LeetCode testcase value boxes */
      .kv-row {
        padding: 6px 12px;
        border-radius: 8px;
        background: var(--fill-3);
        font-family: var(--mono);
        font-size: 13px;
        line-height: 20px;
        flex-shrink: 0;
      }
      .kv-line {
        display: flex;
        align-items: baseline;
        gap: 6px;
        min-width: 0;
      }
      .var-name, .watch-expr { color: var(--var-name); font-weight: 600; flex-shrink: 0; }
      .var-sep { color: var(--label-3); flex-shrink: 0; }
      .val-wrap { min-width: 0; word-break: break-all; }
      .var-type { color: var(--label-3); font-size: 12px; }
      .val-num { color: var(--val-num); }
      .val-bool { color: var(--val-bool); }
      .val-str { color: var(--val-str); }
      .val-null { color: var(--label-3); font-style: italic; }
      .val-err { color: var(--red); font-size: 12px; font-family: var(--sans); }
      .val-json { color: var(--text); }
      .watch-rm {
        margin-left: auto;
        align-self: center;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        border: none;
        border-radius: 4px;
        background: transparent;
        color: var(--label-3);
        cursor: pointer;
        font-size: 14px;
        opacity: 0;
        padding: 0;
        flex-shrink: 0;
      }
      .watch-row:hover .watch-rm, .watch-rm:focus-visible { opacity: 1; }
      .watch-rm:hover { color: var(--red); background: var(--fill-3); }
      .var-watch-btn {
        position: relative;
        margin-left: auto;
        align-self: center;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        border: none;
        border-radius: 4px;
        background: transparent;
        color: var(--label-3);
        cursor: pointer;
        opacity: 0;
        padding: 0;
        flex-shrink: 0;
        transition: opacity 0.12s, color 0.12s, background 0.12s;
      }
      .var-row:hover .var-watch-btn,
      .var-row:focus-within .var-watch-btn,
      .var-watch-btn:focus-visible {
        opacity: 1;
      }
      .var-watch-btn:hover {
        color: var(--blue);
        background: var(--fill-2);
      }
      .var-watch-btn.watched {
        opacity: 0.65;
        color: var(--blue);
        cursor: default;
      }
      .var-watch-btn.watched:hover {
        opacity: 0.9;
        background: transparent;
      }
      .var-watch-btn:focus-visible {
        outline: 2px solid var(--blue);
        outline-offset: 1px;
      }
      .var-watch-btn::after {
        content: attr(data-tip);
        position: absolute;
        right: calc(100% + 6px);
        top: 50%;
        transform: translateY(-50%) translateX(2px);
        padding: 3px 7px;
        border-radius: 5px;
        background: var(--text);
        color: var(--bg);
        font-family: var(--sans);
        font-size: 11.5px;
        font-weight: 500;
        line-height: 16px;
        white-space: nowrap;
        pointer-events: none;
        opacity: 0;
        z-index: 20;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
        transition: opacity 0.12s ease 0s, transform 0.12s ease 0s;
      }
      .var-watch-btn:hover::after,
      .var-watch-btn:focus-visible::after {
        opacity: 1;
        transform: translateY(-50%) translateX(0);
        transition-delay: 0.35s;
      }
      .watch-add-form { display: none; padding: 0 16px 8px; }
      .watch-add-form.open { display: flex; }

      /* Inputs: LeetCode fill boxes with focus ring */
      .watch-input, .eval-input {
        flex: 1;
        min-width: 0;
        height: 32px;
        padding: 0 12px;
        border-radius: 8px;
        border: 1px solid transparent;
        background: var(--fill-3);
        color: var(--text);
        font-family: var(--mono);
        font-size: 13px;
        outline: none;
        transition: border-color 0.12s, background 0.12s;
      }
      .watch-input:focus, .eval-input:focus { border-color: var(--blue); background: transparent; }
      .watch-input::placeholder, .eval-input::placeholder { color: var(--label-4); font-family: var(--sans); }

      /* Visualizers */
      .viz-box {
        margin-top: 6px;
        padding: 6px;
        background: var(--bg);
        border-radius: 6px;
        overflow-x: auto;
      }
      .tree-edge { stroke: var(--label-4); stroke-width: 1.5; }
      .tree-node-circle { fill: var(--bg); stroke: var(--blue); stroke-width: 1.6; }
      .tree-node-circle.root { stroke: var(--orange); stroke-width: 2; }
      .tree-node-circle.cycle { stroke: var(--red); }
      .tree-node-text { fill: var(--text); font-size: 11px; text-anchor: middle; dominant-baseline: central; font-family: var(--mono); }
      .list-diagram { display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; padding: 2px 0; }
      .list-node { display: inline-flex; border: 1px solid var(--blue); border-radius: 5px; overflow: hidden; background: var(--bg); color: var(--text); }
      .list-node.head { border-color: var(--orange); }
      .list-node-val { padding: 2px 7px; font-family: var(--mono); font-size: 12px; }
      .list-node-next { padding: 2px 4px; background: var(--fill-3); color: var(--label-3); }
      .list-arrow { color: var(--label-3); font-size: 12px; }
      .list-null { color: var(--label-3); font-family: var(--mono); font-size: 12px; }

      /* Output column: Return / Stdout blocks like LeetCode Test Result */
      .out-label { font-size: 12px; font-weight: 500; color: var(--label-3); margin-bottom: 6px; }
      .result-banner {
        display: none;
        flex-shrink: 0;
      }
      .result-box {
        padding: 8px 12px;
        border-radius: 8px;
        background: var(--fill-3);
        font-family: var(--mono);
        font-size: 13px;
        line-height: 20px;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .result-banner.ok .out-label { color: var(--green); }
      .result-banner.err .out-label { color: var(--red); }
      .result-banner.err .result-box { background: var(--red-bg); color: var(--red); }
      .out-sec { flex-shrink: 0; }
      .out-sec:has(.console-out:empty) { display: none; }
      .console-out {
        margin: 0;
        padding: 8px 12px;
        border-radius: 8px;
        background: var(--fill-3);
        font-family: var(--mono);
        font-size: 13px;
        line-height: 20px;
        white-space: pre-wrap;
        word-break: break-word;
        color: var(--text);
        overflow-x: auto;
      }
      #p-eval-history { display: flex; flex-direction: column; gap: 6px; flex-shrink: 0; }
      #p-eval-history:empty { display: none; }
      .eval-item {
        flex-shrink: 0;
        font-family: var(--mono);
        font-size: 13px;
        line-height: 20px;
        padding: 6px 12px;
        border-radius: 8px;
        background: var(--fill-3);
      }
      .eval-expr { color: var(--label-3); }
      .eval-err { color: var(--red); }
      .console-empty { display: none; }
      .scroll.out:not(:has(.result-banner[style*="block"])):has(.console-out:empty):has(#p-eval-history:empty) .console-empty { display: block; }
      .console-prompt {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 8px 16px 10px;
        flex-shrink: 0;
      }
      .prompt-chevron { color: var(--label-3); font-family: var(--mono); font-size: 13px; }
      .active-case-chip {
        display: none;
        align-items: center;
        padding: 1px 6px;
        border-radius: 4px;
        background: var(--fill-3);
        color: var(--label-3);
        font-size: 12px;
        font-weight: 500;
        line-height: 18px;
        white-space: nowrap;
        flex-shrink: 0;
      }
      .sec-action:focus-visible, .close-btn:focus-visible { outline: 2px solid var(--blue); outline-offset: 1px; }
    `;
    root.appendChild(style);

    const wrap = document.createElement("div");
    wrap.style.cssText = "display:flex;flex-direction:column;width:100%;height:100%;min-height:0;overflow:hidden;";
    wrap.innerHTML = `
      <div class="infobar">
        <div class="toolbar" role="toolbar">${stepButtonsHtml("p", { withStart: true })}</div>
        <span id="p-headline" class="headline">
          <span id="p-dot" class="status-dot ready"></span>
          <span id="p-headline-text">${L.stateIdle}</span>
          <span id="p-active-case" class="active-case-chip"></span>
        </span>
        <span id="p-status" class="status-msg">${L.idleHint}</span>
        <button id="p-close" class="close-btn" type="button" title="Close" aria-label="Close">✕</button>
      </div>
      <div class="body">
        <div class="col">
          <div class="pane-section vars-sec">
            <div class="sec-head"><span>${L.varsTitle}</span></div>
            <div id="p-vars" class="scroll"><div class="empty-state">${L.varsIdle}</div></div>
          </div>
          <div class="pane-section watch-sec">
            <div class="sec-head">
              <span>${L.watchTitle}</span>
              <button id="p-watch-add-btn" class="sec-action" type="button" title="${L.watchAdd}" aria-label="${L.watchAdd}">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>
              </button>
            </div>
            <form id="p-watch-form" class="watch-add-form">
              <input id="p-watch-input" class="watch-input" type="text" placeholder="${L.watchPlaceholder}" autocomplete="off" spellcheck="false" />
            </form>
            <div id="p-watches" class="scroll"><div class="empty-state">${L.watchEmpty}</div></div>
          </div>
        </div>
        <div class="col">
          <div class="pane-section bp-sec">
            <div class="sec-head">
              <span class="sec-title">${L.bpsTitle}<span id="p-bp-count" class="sec-count"></span></span>
              <button id="p-bp-clear" class="sec-action" type="button" title="${L.bpClearAll}" aria-label="${L.bpClearAll}" style="display:none">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>
              </button>
            </div>
            <div id="p-bps" class="scroll"><div class="empty-state">${L.bpsEmpty}</div></div>
          </div>
          <div class="pane-section out-sec-wrap">
          <div class="sec-head"><span>${L.consoleTitle}</span></div>
          <div id="p-console-scroll" class="scroll out">
            <div id="p-result" class="result-banner"></div>
            <div class="out-sec">
              <div class="out-label">Stdout</div>
              <pre id="p-console" class="console-out"></pre>
            </div>
            <div id="p-eval-history"></div>
            <div class="empty-state console-empty">${L.consoleEmpty}</div>
          </div>
          <form id="p-eval-form" class="console-prompt">
            <span class="prompt-chevron">&gt;</span>
            <input id="p-eval-input" class="eval-input" type="text" placeholder="${L.evalPlaceholder}" autocomplete="off" spellcheck="false" />
          </form>
          </div>
        </div>
      </div>
    `;
    root.appendChild(wrap);
    const body = wrap.querySelector(".body");
    const [left, right] = body.children;
    addPanelSplitter(body, true, `${L.varsTitle}, ${L.watchTitle}`);
    addPanelSplitter(left, false, L.varsTitle);
    addPanelSplitter(right, false, L.bpsTitle);

    const $ = (id) => root.getElementById(id);
    dom = {
      btnClose: $("p-close"),
      controls: queryStepButtons(root, "p"),
      bpList: $("p-bps"),
      bpCount: $("p-bp-count"),
      bpClearBtn: $("p-bp-clear"),
      statusDot: $("p-dot"),
      headline: $("p-headline"),
      headlineText: $("p-headline-text"),
      activeCaseChip: $("p-active-case"),
      statusMsg: $("p-status"),
      varList: $("p-vars"),
      watchAddBtn: $("p-watch-add-btn"),
      watchForm: $("p-watch-form"),
      watchInput: $("p-watch-input"),
      watchList: $("p-watches"),
      consoleScroll: $("p-console-scroll"),
      resultBanner: $("p-result"),
      consoleOutput: $("p-console"),
      evalHistory: $("p-eval-history"),
      evalForm: $("p-eval-form"),
      evalInput: $("p-eval-input"),
    };

    dom.btnClose.addEventListener("click", () => closeDebugPanel());
    bindStepButtons(dom.controls);
    dom.bpClearBtn.addEventListener("click", () => clearAllBreakpoints());

    dom.watchAddBtn.addEventListener("click", () => {
      dom.watchForm.classList.add("open");
      dom.watchInput.focus();
    });
    dom.watchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        dom.watchForm.classList.remove("open");
        dom.watchInput.value = "";
      }
    });
    dom.watchForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const expr = dom.watchInput.value.trim();
      dom.watchInput.value = "";
      dom.watchForm.classList.remove("open");
      if (expr) addWatchExpression(expr);
    });

    dom.evalForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const expr = dom.evalInput.value.trim();
      if (!expr) return;
      if (state.sessionState !== "paused") {
        appendConsoleEval(expr, { error: L.evalNeedPause });
        return;
      }
      enqueueEval({ kind: "console", expr });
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
      /* Top toolbar split button: same shell as LeetCode's Run/Submit group
         (bg-fill-tertiary, 5px radius, 32px tall, 14px/500 text). */
      #lc-debug-native-btn {
        display: inline-flex;
        align-items: stretch;
        height: 32px;
        border-radius: 5px;
        background: rgba(255, 255, 255, 0.08);
        color: #f5f5f5;
        font-family: inherit;
        user-select: none;
        white-space: nowrap;
        overflow: hidden;
        transition: opacity 0.12s, color 0.12s;
      }
      #lc-debug-native-btn[data-theme="light"] {
        background: rgba(0, 0, 0, 0.04);
        color: #1a1a1a;
      }
      #lc-debug-native-btn.lc-dbg-starting { opacity: 0.55; }
      #lc-debug-native-btn .lc-dbg-split-main,
      #lc-debug-native-btn .lc-dbg-split-drop {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: none;
        background: transparent;
        color: inherit;
        font-family: inherit;
        font-size: 14px;
        font-weight: 500;
        line-height: 1;
        cursor: pointer;
        white-space: nowrap;
        transition: background 0.12s, color 0.12s;
      }
      #lc-debug-native-btn .lc-dbg-split-main {
        gap: 6px;
        padding: 0 9px 0 11px;
      }
      #lc-debug-native-btn.lc-dbg-active .lc-dbg-split-main {
        padding: 0 12px;
      }
      #lc-debug-native-btn .lc-dbg-split-drop {
        width: 26px;
        padding: 0;
      }
      #lc-debug-native-btn .lc-dbg-split-main:hover:not(:disabled),
      #lc-debug-native-btn .lc-dbg-split-drop:hover:not(:disabled),
      #lc-debug-native-btn .lc-dbg-split-drop[aria-expanded="true"] {
        background: rgba(255, 255, 255, 0.12);
      }
      #lc-debug-native-btn[data-theme="light"] .lc-dbg-split-main:hover:not(:disabled),
      #lc-debug-native-btn[data-theme="light"] .lc-dbg-split-drop:hover:not(:disabled),
      #lc-debug-native-btn[data-theme="light"] .lc-dbg-split-drop[aria-expanded="true"] {
        background: rgba(0, 0, 0, 0.07);
      }
      #lc-debug-native-btn .lc-dbg-split-main:disabled,
      #lc-debug-native-btn .lc-dbg-split-drop:disabled {
        cursor: default;
      }
      #lc-debug-native-btn .lc-dbg-split-main:focus-visible,
      #lc-debug-native-btn .lc-dbg-split-drop:focus-visible {
        outline: 2px solid #007bff;
        outline-offset: -2px;
      }
      #lc-debug-native-btn .lc-dbg-split-sep {
        width: 1px;
        height: 16px;
        align-self: center;
        background: rgba(255, 255, 255, 0.14);
        flex-shrink: 0;
      }
      #lc-debug-native-btn[data-theme="light"] .lc-dbg-split-sep {
        background: rgba(0, 0, 0, 0.1);
      }
      #lc-debug-native-btn .lc-dbg-case-tag {
        font-size: 12px;
        font-weight: 500;
        color: rgba(245, 245, 245, 0.72);
        padding: 2px 5px;
        border-radius: 4px;
        background: rgba(255, 255, 255, 0.08);
      }
      #lc-debug-native-btn[data-theme="light"] .lc-dbg-case-tag {
        color: rgba(26, 26, 26, 0.68);
        background: rgba(0, 0, 0, 0.06);
      }
      #lc-debug-native-btn .lc-dbg-chev {
        opacity: 0.78;
        transition: transform 0.15s ease;
      }
      #lc-debug-native-btn .lc-dbg-split-drop[aria-expanded="true"] .lc-dbg-chev {
        transform: rotate(180deg);
      }
      #lc-debug-native-btn.lc-dbg-active .lc-dbg-split-sep,
      #lc-debug-native-btn.lc-dbg-active .lc-dbg-split-drop,
      #lc-debug-native-btn.lc-dbg-active .lc-dbg-case-tag {
        display: none;
      }
      #lc-debug-native-btn .lc-dbg-btn-icon { color: #ffa116; flex-shrink: 0; }
      #lc-debug-native-btn.lc-dbg-active .lc-dbg-btn-icon { color: #28c244; }
      #lc-debug-native-btn[data-theme="light"].lc-dbg-active .lc-dbg-btn-icon { color: #01b328; }
      #lc-debug-native-btn.lc-dbg-active { color: #28c244; }
      #lc-debug-native-btn[data-theme="light"].lc-dbg-active { color: #01b328; }
      #lc-debug-native-btn.lc-dbg-paused,
      #lc-debug-native-btn.lc-dbg-paused .lc-dbg-btn-icon { color: #ffa116; }
      #lc-debug-native-btn[data-theme="light"].lc-dbg-paused,
      #lc-debug-native-btn[data-theme="light"].lc-dbg-paused .lc-dbg-btn-icon { color: #e68a00; }

      /* Shared Testcase Popover (fixed on body so Shadow DOM overflow:hidden never clips it) */
      #lc-debug-case-popover {
        display: none;
        position: fixed;
        z-index: 2147483000;
        min-width: 224px;
        max-width: 280px;
        max-height: 260px;
        overflow-y: auto;
        padding: 4px;
        border-radius: 8px;
        background: #2c2c2c;
        border: 1px solid rgba(255, 255, 255, 0.12);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
        color: #f5f5f5;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
        box-sizing: border-box;
      }
      #lc-debug-case-popover[data-theme="light"] {
        background: #ffffff;
        border-color: rgba(0, 0, 0, 0.08);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
        color: #262626;
      }
      #lc-debug-case-popover .lc-dbg-case-opt {
        display: flex;
        flex-direction: column;
        gap: 2px;
        width: 100%;
        padding: 7px 9px;
        border: none;
        border-radius: 6px;
        background: transparent;
        color: inherit;
        text-align: left;
        cursor: pointer;
        font-family: inherit;
        transition: background 0.1s;
      }
      #lc-debug-case-popover .lc-dbg-case-opt:hover,
      #lc-debug-case-popover .lc-dbg-case-opt:focus-visible {
        background: rgba(255, 255, 255, 0.08);
        outline: none;
      }
      #lc-debug-case-popover[data-theme="light"] .lc-dbg-case-opt:hover,
      #lc-debug-case-popover[data-theme="light"] .lc-dbg-case-opt:focus-visible {
        background: rgba(0, 10, 32, 0.05);
      }
      #lc-debug-case-popover .lc-dbg-case-opt.selected {
        background: rgba(40, 194, 68, 0.12);
      }
      #lc-debug-case-popover[data-theme="light"] .lc-dbg-case-opt.selected {
        background: rgba(1, 179, 40, 0.08);
      }
      #lc-debug-case-popover .lc-dbg-case-opt-head {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      #lc-debug-case-popover .lc-dbg-case-opt-check {
        width: 14px;
        height: 14px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: #28c244;
        flex-shrink: 0;
      }
      #lc-debug-case-popover[data-theme="light"] .lc-dbg-case-opt-check {
        color: #01b328;
      }
      #lc-debug-case-popover .lc-dbg-case-opt-label {
        font-size: 13px;
        font-weight: 500;
        line-height: 18px;
      }
      #lc-debug-case-popover .lc-dbg-case-opt-badge {
        margin-left: auto;
        font-size: 11px;
        font-weight: 500;
        padding: 1px 5px;
        border-radius: 4px;
        background: rgba(255, 161, 22, 0.16);
        color: #ffa116;
        flex-shrink: 0;
      }
      #lc-debug-case-popover[data-theme="light"] .lc-dbg-case-opt-badge {
        background: rgba(230, 138, 0, 0.12);
        color: #c06c00;
      }
      #lc-debug-case-popover .lc-dbg-case-opt-preview {
        padding-left: 20px;
        font-family: Menlo, Monaco, Consolas, "Courier New", monospace;
        font-size: 11.5px;
        line-height: 16px;
        color: rgba(219, 221, 226, 0.6);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #lc-debug-case-popover[data-theme="light"] .lc-dbg-case-opt-preview {
        color: rgba(60, 60, 67, 0.6);
      }

      /* Bottom tab: mirrors .flexlayout__tab_button (4px 8px, 14px, 5px radius,
         coloured FA-style icon, selected = label-1 + 500 weight). */
      #lc-debug-tab-divider {
        width: 1px;
        height: 14px;
        margin: 0 2px;
        align-self: center;
        background: rgba(255, 255, 255, 0.1);
        flex-shrink: 0;
      }
      #lc-debug-tab-divider[data-theme="light"] { background: rgba(0, 0, 0, 0.08); }
      #lc-debug-tab-btn {
        position: relative;
        z-index: 2;
        flex-shrink: 0;
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 28px;
        padding: 4px 8px;
        border-radius: 5px;
        font-size: 14px;
        font-weight: 400;
        line-height: 20px;
        color: rgba(255, 255, 255, 0.6);
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
        transition: background 0.12s, color 0.12s;
      }
      #lc-debug-tab-btn[data-theme="light"] { color: rgba(0, 0, 0, 0.55); }
      #lc-debug-tab-btn:hover { background: rgba(255, 255, 255, 0.06); }
      #lc-debug-tab-btn[data-theme="light"]:hover { background: rgba(0, 0, 0, 0.04); }
      #lc-debug-tab-btn.lc-dbg-tab-active { color: #f5f5f5; font-weight: 500; }
      #lc-debug-tab-btn[data-theme="light"].lc-dbg-tab-active { color: #1a1a1a; }
      #lc-debug-tab-btn .lc-dbg-tab-icon { color: #ffa116; flex-shrink: 0; }
      #lc-debug-tab-btn .lc-refresh-icon { display: none; color: #e8bd67; }
      #lc-debug-tab-btn[data-theme="light"] .lc-refresh-icon { color: #895b08; }
      #lc-debug-tab-btn.lc-refresh:not(.lc-dbg-tab-active) .lc-dbg-tab-icon { display: none; }
      #lc-debug-tab-btn.lc-refresh:not(.lc-dbg-tab-active) .lc-refresh-icon { display: block; }
      #lc-debug-tab-btn .lc-dbg-tab-dot {
        display: none;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        margin-left: 2px;
        background: #28c244;
      }
      /* When our Debug tab is active, render LeetCode's native selected tab
         as visually unselected without mutating its React-managed classes. */
      [data-lc-dbg-open="1"] .flexlayout__tab_button--selected {
        opacity: 0.58 !important;
      }
      [data-lc-dbg-open="1"] .flexlayout__tab_button--selected,
      [data-lc-dbg-open="1"] .flexlayout__tab_button--selected * {
        font-weight: 400 !important;
      }
      [data-lc-dbg-open="1"] .flexlayout__tab_button--selected:hover {
        opacity: 0.88 !important;
      }
      [data-lc-dbg-open="1"] .flexlayout__tab_button--selected::before,
      [data-lc-dbg-open="1"] .flexlayout__tab_button--selected::after {
        opacity: 0 !important;
      }
      #lc-debug-panel-host.lc-dbg-panel-inline {
        position: absolute;
        inset: 0;
        min-height: 0;
        overflow: hidden;
        z-index: 30;
        display: none;
      }
      #lc-debug-panel-host.lc-dbg-panel-drawer {
        position: fixed;
        right: 12px;
        bottom: 12px;
        width: min(680px, calc(100vw - 24px));
        height: 290px;
        z-index: 9999;
        border-radius: 8px;
        overflow: hidden;
        border: 1px solid rgba(128, 128, 128, 0.2);
        box-shadow: 0 4px 24px rgba(0, 0, 0, 0.24);
        display: none;
      }
      @media (min-width: 960px) {
        #lc-debug-panel-host.lc-dbg-panel-drawer.over-collapsed-panel {
          left: 12px;
          right: auto;
          width: calc(50vw - 24px);
          height: min(420px, 75vh);
        }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function findTopToolbarAnchor() {
    const ideTop = document.getElementById("ide-top-btns");
    if (ideTop) return { container: ideTop };

    const submitBtn = document.querySelector('[data-e2e-locator="console-submit-button"]');
    const runBtn = document.querySelector('[data-e2e-locator="console-run-button"]');
    const refBtn = submitBtn || runBtn;
    if (refBtn) {
      let group = refBtn.parentElement;
      if (group?.parentElement && group.parentElement.children.length <= 8) {
        const cls = group.parentElement.className || "";
        if (typeof cls === "string" && cls.includes("flex")) {
          group = group.parentElement;
        }
      }
      if (group) return { container: group };
    }
    return null;
  }

  function findBottomPanelAnchor() {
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
      let contentContainer = tabset?.querySelector(".flexlayout__tabset_content") || null;
      if (!contentContainer && tabset) {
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
    return null;
  }

  function createTopButton() {
    const group = document.createElement("div");
    group.id = "lc-debug-native-btn";
    group.innerHTML = `
      <button type="button" class="lc-dbg-split-main" title="${isZh ? "猫步 · 本地单步调试" : "Mousetap — Local step-by-step debugger"}">
        ${debugIconSvg(16, "lc-dbg-btn-icon")}
        <span class="lc-dbg-btn-label">${L.debugBtn}</span>
        <span class="lc-dbg-case-tag">Case 1</span>
      </button>
      <span class="lc-dbg-split-sep" aria-hidden="true"></span>
      <button type="button" class="lc-dbg-split-drop" aria-haspopup="listbox" aria-expanded="false" title="${L.caseSelectTip}" aria-label="${L.caseSelectTip}">
        ${ICONS.chevronDown}
      </button>
    `;
    const mainBtn = group.querySelector(".lc-dbg-split-main");
    const dropBtn = group.querySelector(".lc-dbg-split-drop");
    mainBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (state.sessionState === "idle") {
        startNativeDebug();
      } else {
        openDebugPanel();
      }
    });
    dropBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleCasePopover("top", group);
    });
    return group;
  }

  function bindTabButtonEvents(tab) {
    if (!tab || tab.dataset.lcTabBound === "1") return;
    tab.dataset.lcTabBound = "1";
    tab.tabIndex = 0;
    tab.setAttribute("aria-selected", state.panelOpen ? "true" : "false");
    const activateTab = (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      openDebugPanel();
    };
    const stopPropagationOnly = (e) => {
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    // flexlayout-react initiates tab drag/capture on pointerdown/mousedown and swallows click
    tab.addEventListener("pointerdown", activateTab);
    tab.addEventListener("mousedown", activateTab);
    tab.addEventListener("touchstart", activateTab, { passive: false });
    tab.addEventListener("click", activateTab);
    tab.addEventListener("pointerup", stopPropagationOnly);
    tab.addEventListener("mouseup", stopPropagationOnly);
    tab.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        openDebugPanel();
      }
    });
  }

  function createTabButton() {
    const tab = document.createElement("div");
    tab.id = "lc-debug-tab-btn";
    tab.setAttribute("role", "tab");
    tab.innerHTML = `
      ${debugIconSvg(14, "lc-dbg-tab-icon")}
      ${refreshIcon}
      <span>${L.tabTitle}</span>
      <span class="lc-dbg-tab-dot"></span>
    `;
    bindTabButtonEvents(tab);
    return tab;
  }

  function ensurePanelHost() {
    if (!panelHostEl) {
      panelHostEl = document.createElement("div");
      panelHostEl.id = "lc-debug-panel-host";
      // LeetCode's flexlayout tabset (our ancestor) has a non-passive wheel
      // handler that cancels the event, so the panel's own scroll areas never
      // scrolled. Stop wheel/touch events at the host; the browser still
      // scrolls the inner .scroll element under the pointer.
      for (const type of ["wheel", "touchmove"]) {
        panelHostEl.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
      }
      buildPanelShadowDom(panelHostEl);
      renderBreakpoints();
    }
    return panelHostEl;
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message.type === "OPEN_DEBUG" && state.slug) {
      ensureMounted();
      openDebugPanel();
    }
  });

  function syncTabbarOpenState() {
    if (!observedTabbar) return;
    if (state.panelOpen && !state.usingFallbackDrawer) {
      observedTabbar.dataset.lcDbgOpen = "1";
      observedTabbar.dataset.lcDbgTheme = isDarkTheme() ? "dark" : "light";
    } else {
      delete observedTabbar.dataset.lcDbgOpen;
    }
  }

  function openDebugPanel() {
    checkExtension();
    state.panelOpen = true;
    ensureMounted();
    if (panelHostEl) {
      panelHostEl.style.display = "flex";
      if (!state.usingFallbackDrawer && panelHostEl.parentElement) {
        panelHostEl.parentElement.scrollTop = 0;
      }
    }
    if (tabBtnEl) {
      tabBtnEl.classList.add("lc-dbg-tab-active");
      tabBtnEl.setAttribute("aria-selected", "true");
    }
    syncTabbarOpenState();
  }

  function closeDebugPanel() {
    state.panelOpen = false;
    if (panelHostEl) panelHostEl.style.display = "none";
    if (tabBtnEl) {
      tabBtnEl.classList.remove("lc-dbg-tab-active");
      tabBtnEl.setAttribute("aria-selected", "false");
    }
    syncTabbarOpenState();
  }

  let observedContent = null;
  const panelResize = new ResizeObserver(scheduleMount);

  function ensureMounted() {
    if (!window.__LC_DEBUG_CONTENT__?.getProblemSlug?.()) return;
    ensureHostStyles();
    initMonacoBridge();
    ensureFloatingBar();

    if (!topBtnEl || !document.contains(topBtnEl)) {
      const topAnchor = findTopToolbarAnchor();
      if (topAnchor) {
        topBtnEl = document.getElementById("lc-debug-native-btn") || createTopButton();
        topAnchor.container.appendChild(topBtnEl);
      }
    }

    const host = ensurePanelHost();
    const bottomAnchor = findBottomPanelAnchor();

    if (bottomAnchor) {
      if (!tabBtnEl || !document.contains(tabBtnEl)) {
        tabBtnEl = document.getElementById("lc-debug-tab-btn") || createTabButton();
        bindTabButtonEvents(tabBtnEl);
        const divider = document.getElementById("lc-debug-tab-divider") || document.createElement("div");
        divider.id = "lc-debug-tab-divider";
        bottomAnchor.tabbar.appendChild(divider);
        bottomAnchor.tabbar.appendChild(tabBtnEl);
      }

      if (observedTabbar !== bottomAnchor.tabbar) {
        if (observedTabbar) {
          delete observedTabbar.dataset.lcDbgOpen;
          delete observedTabbar.dataset.lcDbgTheme;
        }
        tabbarEvents?.abort();
        tabbarEvents = new AbortController();
        observedTabbar = bottomAnchor.tabbar;
        const isDebugTabTarget = (target) =>
          Boolean(target && target.closest && target.closest("#lc-debug-tab-btn, #lc-debug-tab-divider"));
        const onTabbarInteract = (e) => {
          if (isDebugTabTarget(e.target)) return;
          closeDebugPanel();
        };
        for (const type of ["pointerdown", "mousedown", "click"]) {
          observedTabbar.addEventListener(type, onTabbarInteract, { capture: true, signal: tabbarEvents.signal });
        }
      }

    }
    const content = bottomAnchor?.contentContainer ?? null;
    if (observedContent !== content) {
      panelResize.disconnect();
      observedContent = content;
      if (content) panelResize.observe(content);
    }
    const collapsed = content && content.clientHeight < 120;
    host.classList.toggle("over-collapsed-panel", Boolean(collapsed));
    if (bottomAnchor && !collapsed) {
      state.usingFallbackDrawer = false;
      host.classList.remove("lc-dbg-panel-drawer", "drawer-mode");
      host.classList.add("lc-dbg-panel-inline");
      const containerStyle = getComputedStyle(bottomAnchor.contentContainer);
      if (containerStyle.position === "static") {
        bottomAnchor.contentContainer.style.position = "relative";
      }
      if (host.parentElement !== bottomAnchor.contentContainer) {
        bottomAnchor.contentContainer.appendChild(host);
      }
    } else {
      state.usingFallbackDrawer = true;
      host.classList.remove("lc-dbg-panel-inline");
      host.classList.add("lc-dbg-panel-drawer", "drawer-mode");
      if (host.parentElement !== document.body && document.body) {
        document.body.appendChild(host);
      }
    }

    host.style.display = state.panelOpen ? "flex" : "none";
    syncTabbarOpenState();
    ensureCasesLoaded();
    updateControls();
  }

  // Sync changes when user interacts with LeetCode's native Testcase panel
  let nativeCaseSyncTimer = null;
  function scheduleNativeCaseSync(adoptActiveIndex) {
    clearTimeout(nativeCaseSyncTimer);
    nativeCaseSyncTimer = setTimeout(() => {
      nativeCaseSyncTimer = null;
      if (state.sessionState === "idle") {
        syncCasesFromDom({ adoptActiveIndex });
      }
    }, 80);
  }
  function isNativeRunOrSubmitTarget(target) {
    if (!target || !target.closest) return false;
    if (target.closest('[data-e2e-locator="console-run-button"], [data-e2e-locator="console-submit-button"]')) {
      return true;
    }
    const topBtn = target.closest("#ide-top-btns button");
    if (topBtn && !topBtn.closest("#lc-debug-native-btn")) {
      const label = [
        topBtn.textContent || "",
        topBtn.getAttribute("aria-label") || "",
        topBtn.getAttribute("title") || "",
      ].join(" ");
      if (/\b(?:run|submit)\b|运行|提交/i.test(label)) return true;
    }
    return false;
  }

  document.addEventListener(
    "click",
    (e) => {
      const target = e.target;
      if (!target || !target.closest) return;
      if (target.closest("#lc-debug-native-btn, #lc-debug-case-popover, #lc-debug-panel-host")) return;
      if (state.panelOpen && isNativeRunOrSubmitTarget(target)) {
        closeDebugPanel();
        return;
      }
      const text = (target.textContent || "").trim();
      if (/^(?:Case|测试样例)\s*\d+$/i.test(text) || target.closest('[data-e2e-locator="console-testcase-tab"], [data-e2e-locator="console-testcase-tag"]')) {
        scheduleNativeCaseSync(true);
      }
    },
    true
  );
  document.addEventListener(
    "input",
    (e) => {
      const target = e.target;
      if (!target || !target.closest) return;
      if (target.closest('[data-e2e-locator="console-testcase-input"], textarea[data-cy="testcase-input"]')) {
        scheduleNativeCaseSync(false);
      }
    },
    true
  );

  // ==========================================================================
  // Keyboard Shortcuts, Resize & SPA Route Watcher
  // ==========================================================================

  window.addEventListener("keydown", (e) => {
    if (state.panelOpen && (e.ctrlKey || e.metaKey) && (e.key === "'" || e.key === "Enter")) {
      closeDebugPanel();
    }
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

  window.addEventListener("resize", () => {
    if (state.sessionState !== "idle") positionFloatingBar();
  });

  function checkRouteChange() {
    const slug = window.__LC_DEBUG_CONTENT__?.getProblemSlug?.() || "";
    if (slug === state.slug) return;
    if (state.slug) {
      observer.disconnect();
      clearTimeout(mountTimer);
      mountTimer = null;
      if (state.sessionState !== "idle") clearSessionRuntimeUI();
      port?.disconnect();
      port = null;
      closeCasePopover();
      resetMonacoBridge();
      state.metaData = null;
      state.cases = [];
      state.exampleValues = [];
      state.selectedCaseIndex = 0;
      state.runningCaseLabel = "";
      state.runningCasePreview = "";
      state.caseLoadSlug = "";
      closeDebugPanel();
      tabbarEvents?.abort();
      observedTabbar = null;
      panelResize.disconnect();
      observedContent = null;
      topBtnEl?.remove();
      tabBtnEl?.remove();
      panelHostEl?.remove();
      floatingBarEl?.remove();
      casePopoverEl?.remove();
      document.getElementById("lc-debug-tab-divider")?.remove();
      document.getElementById("lc-debug-native-host-css")?.remove();
      topBtnEl = tabBtnEl = panelHostEl = casePopoverEl = dom = null;
    }
    state.slug = slug;
    if (slug) {
      observer.observe(document.body, { childList: true, subtree: true });
      scheduleMount();
    }
  }

  let mountTimer = null;
  function scheduleMount() {
    if (mountTimer) return;
    mountTimer = setTimeout(() => {
      mountTimer = null;
      ensureMounted();
    }, 250);
  }

  // Follow LeetCode's light/dark toggle (class on <html>) immediately.
  new MutationObserver(syncThemeClasses).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });

  const observer = new MutationObserver(scheduleMount);
  window.addEventListener("focus", checkExtension);
  window.addEventListener("pageshow", checkExtension);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) checkExtension();
  });
  window.navigation.addEventListener("currententrychange", checkRouteChange);
  checkRouteChange();
  ensureMounted();
  setTimeout(ensureMounted, 1200);
  setTimeout(ensureMounted, 3000);
})();
