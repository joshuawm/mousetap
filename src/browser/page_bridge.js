// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
// Injected into the LeetCode page main world (via web_accessible_resources).
// Provides:
//   1. Live Monaco buffer & language reading (LC_DEBUG_READ_MONACO)
//   2. Native Monaco gutter-click breakpoint toggling (red dots)
//   3. Native Monaco active execution line highlighting & auto-scroll
//   4. Breakpoint list support: source snippets per line, reveal-line, clear-all

(() => {
  if (window.__LC_DEBUG_PAGE_BRIDGE__) return;
  window.__LC_DEBUG_PAGE_BRIDGE__ = true;

  const STYLE_ID = "lc-debug-monaco-styles";
  const breakpoints = new Set();
  let activeLine = null;
  let activeLineMode = "paused";
  let boundEditor = null;
  let boundModel = null;
  let editorMouseDisposable = null;
  let decorationIds = [];
  let modelDecorationIds = [];
  let domFallbackBound = false;
  let contentChangeDisposable = null;
  let contentNotifyTimer = null;

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .monaco-editor [class*="monacoDebuggerBreakpoint"]::before,
      .monaco-editor [class*="monacoDebuggerBreakpoint"]::after {
        display: none !important;
        content: none !important;
      }
      .monaco-editor .cgmr.lc-dbg-bp-glyph {
        display: flex !important;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        background: none !important;
      }
      .monaco-editor .cgmr.lc-dbg-bp-glyph::before {
        content: "" !important;
        display: block !important;
        width: 10px;
        height: 10px;
        border-radius: 50%;
        background: #ef4743;
      }
      .monaco-editor .cgmr.lc-dbg-bp-glyph::after,
      .monaco-editor .cgmr.lc-dbg-active-glyph::after,
      .monaco-editor .cgmr.lc-dbg-bp-active-glyph::after,
      .monaco-editor .cgmr.lc-dbg-crash-glyph::after,
      .monaco-editor .cgmr.lc-dbg-bp-crash-glyph::after {
        display: none !important;
        content: none !important;
      }
      .monaco-editor .cgmr.lc-dbg-active-glyph,
      .monaco-editor .cgmr.lc-dbg-crash-glyph {
        display: flex !important;
        align-items: center;
        justify-content: center;
        background: none !important;
      }
      .monaco-editor .cgmr.lc-dbg-active-glyph::before {
        content: "▶" !important;
        display: block !important;
        color: #ffa116;
        font-size: 11px;
        line-height: 1;
      }
      .monaco-editor .cgmr.lc-dbg-crash-glyph::before {
        content: "✕" !important;
        display: block !important;
        color: #ef4743;
        font-size: 12px;
        font-weight: 700;
        line-height: 1;
      }
      .monaco-editor .cgmr.lc-dbg-bp-active-glyph,
      .monaco-editor .cgmr.lc-dbg-bp-crash-glyph {
        display: flex !important;
        align-items: center;
        justify-content: center;
        background: none !important;
      }
      .monaco-editor .cgmr.lc-dbg-bp-active-glyph::before {
        content: "" !important;
        display: block !important;
        width: 10px;
        height: 10px;
        border-radius: 50%;
        background: #ffa116;
        box-shadow: 0 0 0 2px #ef4743;
      }
      .monaco-editor .cgmr.lc-dbg-bp-crash-glyph::before {
        content: "✕" !important;
        display: block !important;
        color: #ffffff;
        background: #ef4743;
        width: 14px;
        height: 14px;
        border-radius: 50%;
        font-size: 10px;
        font-weight: 700;
        line-height: 14px;
        text-align: center;
      }
      .monaco-editor .lc-dbg-bp-line {
        background: rgba(239, 71, 67, 0.06) !important;
      }
      .monaco-editor .lc-dbg-active-line {
        background: rgba(255, 161, 22, 0.16) !important;
        box-shadow: inset 2px 0 0 #ffa116;
      }
      .monaco-editor .lc-dbg-crash-line {
        background: rgba(239, 71, 67, 0.18) !important;
        box-shadow: inset 2px 0 0 #ef4743;
      }
      .monaco-editor .margin-view-overlays .line-numbers {
        cursor: pointer;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function findVisibleEditor() {
    const monacoApi = window.monaco;
    if (!monacoApi?.editor?.getEditors) return null;
    const editors = monacoApi.editor.getEditors();
    if (!Array.isArray(editors) || editors.length === 0) return null;
    return (
      editors.find((ed) => {
        try {
          const dom = typeof ed.getDomNode === "function" ? ed.getDomNode() : null;
          return dom && dom.offsetWidth > 0 && dom.offsetHeight > 0;
        } catch {
          return false;
        }
      }) || editors[0]
    );
  }

  function pickBestModel() {
    const monacoApi = window.monaco;
    const visibleEditor = findVisibleEditor();
    if (visibleEditor) {
      try {
        const m = typeof visibleEditor.getModel === "function" ? visibleEditor.getModel() : null;
        if (m && (!m.isDisposed || !m.isDisposed())) return m;
      } catch {}
    }
    if (!monacoApi?.editor?.getModels) return null;
    const models = monacoApi.editor.getModels();
    if (!Array.isArray(models) || models.length === 0) return null;

    let best = models[0];
    for (const m of models) {
      const lang = typeof m.getLanguageId === "function" ? m.getLanguageId() : "";
      const bestLang = typeof best.getLanguageId === "function" ? best.getLanguageId() : "";
      const val = typeof m.getValue === "function" ? m.getValue() : "";
      const bestVal = typeof best.getValue === "function" ? best.getValue() : "";
      if (bestLang === "plaintext" && lang && lang !== "plaintext") {
        best = m;
      } else if (val.length > bestVal.length && (lang !== "plaintext" || bestLang === "plaintext")) {
        best = m;
      }
    }
    return best;
  }

  function findEditorViaReactFiber() {
    const el = document.querySelector(".monaco-editor");
    if (!el) return null;
    let cur = el;
    for (let depth = 0; cur && depth < 12; depth++, cur = cur.parentElement) {
      const keys = Object.keys(cur);
      for (const k of keys) {
        if (!k.startsWith("__reactFiber$") && !k.startsWith("__reactInternalInstance$")) continue;
        let fiber = cur[k];
        for (let steps = 0; fiber && steps < 25; steps++, fiber = fiber.return) {
          const candidates = [
            fiber.memoizedProps?.editor,
            fiber.stateNode?.editor,
            fiber.stateNode?._editor,
            fiber.memoizedState?.memoizedState?.current,
          ];
          for (const c of candidates) {
            if (c && typeof c.getModel === "function" && typeof c.deltaDecorations === "function") {
              return c;
            }
          }
        }
      }
    }
    return null;
  }

  function pickBestEditor(bestModel) {
    const monacoApi = window.monaco;
    if (monacoApi?.editor?.getEditors) {
      const editors = monacoApi.editor.getEditors();
      if (Array.isArray(editors) && editors.length > 0) {
        const visible = findVisibleEditor();
        if (visible && (!bestModel || visible.getModel?.() === bestModel)) return visible;
        if (bestModel) {
          const match = editors.find((ed) => {
            try {
              return typeof ed.getModel === "function" && ed.getModel() === bestModel;
            } catch {
              return false;
            }
          });
          if (match) return match;
        }
        return visible || editors[0];
      }
    }
    return findEditorViaReactFiber();
  }

  function makeRange(lineNumber) {
    const monacoApi = window.monaco;
    if (monacoApi?.Range) {
      return new monacoApi.Range(lineNumber, 1, lineNumber, 1);
    }
    return {
      startLineNumber: lineNumber,
      startColumn: 1,
      endLineNumber: lineNumber,
      endColumn: 1,
    };
  }

  function buildDecorations(lineCount) {
    const list = [];
    const isCrash = activeLineMode === "crash";
    for (const bpLine of breakpoints) {
      if (lineCount && (bpLine < 1 || bpLine > lineCount)) continue;
      const isBoth = activeLine === bpLine;
      list.push({
        range: makeRange(bpLine),
        options: {
          isWholeLine: true,
          className: isBoth ? (isCrash ? "lc-dbg-crash-line" : "lc-dbg-active-line") : "lc-dbg-bp-line",
          glyphMarginClassName: isBoth
            ? (isCrash ? "lc-dbg-bp-crash-glyph" : "lc-dbg-bp-active-glyph")
            : "lc-dbg-bp-glyph",
          glyphMarginHoverMessage: {
            value: isBoth && isCrash ? `Crashed at line ${bpLine}` : `Breakpoint at line ${bpLine}`,
          },
          stickiness: 1, // NeverGrowsWhenTypingAtEdges
        },
      });
    }
    if (activeLine != null && !breakpoints.has(activeLine)) {
      if (!lineCount || (activeLine >= 1 && activeLine <= lineCount)) {
        list.push({
          range: makeRange(activeLine),
          options: {
            isWholeLine: true,
            className: isCrash ? "lc-dbg-crash-line" : "lc-dbg-active-line",
            glyphMarginClassName: isCrash ? "lc-dbg-crash-glyph" : "lc-dbg-active-glyph",
            glyphMarginHoverMessage: isCrash ? { value: `Crashed at line ${activeLine}` } : undefined,
            stickiness: 1,
          },
        });
      }
    }
    return list;
  }

  function applyDecorations() {
    ensureStyles();
    const model = pickBestModel();
    const editor = pickBestEditor(model);

    if (editor && editor !== boundEditor) {
      bindEditor(editor);
    }
    if (model && model !== boundModel) {
      if (boundModel && modelDecorationIds.length > 0 && typeof boundModel.deltaDecorations === "function") {
        try { boundModel.deltaDecorations(modelDecorationIds, []); } catch {}
      }
      modelDecorationIds = [];
      boundModel = model;
      watchModelContent(model);
    }

    const lineCount =
      model && typeof model.getLineCount === "function" ? model.getLineCount() : 0;
    const decs = buildDecorations(lineCount);

    if (boundEditor && typeof boundEditor.deltaDecorations === "function") {
      try {
        decorationIds = boundEditor.deltaDecorations(decorationIds, decs);
        if (activeLine != null && typeof boundEditor.revealLineInCenterIfOutsideViewport === "function") {
          boundEditor.revealLineInCenterIfOutsideViewport(activeLine);
        }
        return;
      } catch {
        decorationIds = [];
      }
    }

    if (boundModel && typeof boundModel.deltaDecorations === "function") {
      try {
        modelDecorationIds = boundModel.deltaDecorations(modelDecorationIds, decs);
      } catch {
        modelDecorationIds = [];
      }
    }
  }

  function sortedBreakpoints() {
    return Array.from(breakpoints).sort((a, b) => a - b);
  }

  // line -> source text for the Breakpoints list in the Debug panel.
  function breakpointSnippets() {
    const model = boundModel || pickBestModel();
    const out = {};
    if (!model || typeof model.getLineContent !== "function") return out;
    const count = typeof model.getLineCount === "function" ? model.getLineCount() : 0;
    for (const line of breakpoints) {
      if (count && line > count) continue;
      try {
        out[line] = String(model.getLineContent(line)).slice(0, 200);
      } catch {}
    }
    return out;
  }

  function notifyBreakpoints() {
    window.postMessage(
      {
        type: "LC_DEBUG_BREAKPOINTS_CHANGED",
        breakpoints: sortedBreakpoints(),
        snippets: breakpointSnippets(),
      },
      "*"
    );
  }

  // Keep breakpoint snippets current while the user edits.
  function watchModelContent(model) {
    if (contentChangeDisposable) {
      try {
        contentChangeDisposable.dispose();
      } catch {}
      contentChangeDisposable = null;
    }
    if (!model || typeof model.onDidChangeContent !== "function") return;
    contentChangeDisposable = model.onDidChangeContent(() => {
      if (breakpoints.size === 0) return;
      clearTimeout(contentNotifyTimer);
      contentNotifyTimer = setTimeout(notifyBreakpoints, 300);
    });
  }

  function revealLine(lineNumber) {
    const editor = boundEditor || pickBestEditor(pickBestModel());
    if (!editor || !Number.isInteger(lineNumber) || lineNumber < 1) return;
    try {
      if (typeof editor.revealLineInCenter === "function") editor.revealLineInCenter(lineNumber);
      else if (typeof editor.revealLineInCenterIfOutsideViewport === "function") {
        editor.revealLineInCenterIfOutsideViewport(lineNumber);
      }
      if (typeof editor.setPosition === "function") editor.setPosition({ lineNumber, column: 1 });
      if (typeof editor.focus === "function") editor.focus();
    } catch {}
  }

  function toggleBreakpoint(lineNumber) {
    if (!isProblemPage()) return;
    if (!Number.isInteger(lineNumber) || lineNumber < 1) return;
    if (breakpoints.has(lineNumber)) {
      breakpoints.delete(lineNumber);
    } else {
      breakpoints.add(lineNumber);
    }
    applyDecorations();
    notifyBreakpoints();
  }

  function bindEditor(editor) {
    if (editorMouseDisposable) {
      try {
        editorMouseDisposable.dispose();
      } catch {}
      editorMouseDisposable = null;
    }
    boundEditor = editor;
    decorationIds = [];

    try {
      if (typeof editor.updateOptions === "function") {
        editor.updateOptions({ glyphMargin: true });
      }
    } catch {}

    if (typeof editor.onMouseDown === "function") {
      const mtt = window.monaco?.editor?.MouseTargetType || {
        GUTTER_GLYPH_MARGIN: 2,
        GUTTER_LINE_NUMBERS: 3,
        GUTTER_LINE_DECORATIONS: 4,
      };
      editorMouseDisposable = editor.onMouseDown((e) => {
        const type = e?.target?.type;
        if (
          type === mtt.GUTTER_GLYPH_MARGIN ||
          type === mtt.GUTTER_LINE_NUMBERS ||
          type === mtt.GUTTER_LINE_DECORATIONS
        ) {
          const line = e?.target?.position?.lineNumber;
          if (line != null) {
            toggleBreakpoint(line);
          }
        }
      });
    }
  }

  function bindDomGutterFallback() {
    if (domFallbackBound) return;
    domFallbackBound = true;
    document.addEventListener(
      "click",
      (ev) => {
        // Only handle clicks when Monaco ICodeEditor mouse hook is not attached.
        if (boundEditor && editorMouseDisposable) return;
        const target = ev.target;
        if (!target || typeof target.closest !== "function") return;
        const margin = target.closest(".monaco-editor .margin");
        if (!margin) return;
        const lineNumEl = target.closest(".line-numbers") || target.parentElement?.querySelector?.(".line-numbers");
        if (!lineNumEl) return;
        const line = parseInt((lineNumEl.textContent || "").trim(), 10);
        if (Number.isInteger(line) && line >= 1) {
          toggleBreakpoint(line);
        }
      },
      true
    );
  }

  function isProblemPage() {
    return /^\/problems\/[^/]+/.test(location.pathname);
  }

  function tryAttachMonaco() {
    if (!isProblemPage()) return;
    ensureStyles();
    bindDomGutterFallback();
    const model = pickBestModel();
    const editor = pickBestEditor(model);
    if (model && model !== boundModel) {
      if (boundModel && modelDecorationIds.length > 0 && typeof boundModel.deltaDecorations === "function") {
        try { boundModel.deltaDecorations(modelDecorationIds, []); } catch {}
      }
      modelDecorationIds = [];
      boundModel = model;
      watchModelContent(model);
    }
    if (editor && editor !== boundEditor) {
      bindEditor(editor);
      applyDecorations();
    }
  }

  function readMonacoState() {
    try {
      tryAttachMonaco();
      const best = pickBestModel();
      if (!best) {
        return { found: false };
      }
      return {
        found: true,
        code: typeof best.getValue === "function" ? best.getValue() : "",
        languageId: typeof best.getLanguageId === "function" ? best.getLanguageId() : "",
        breakpoints: Array.from(breakpoints).sort((a, b) => a - b),
      };
    } catch (err) {
      return { found: false, error: String(err) };
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (!isProblemPage()) {
      if (msg.type === "LC_DEBUG_RESET") {
        breakpoints.clear();
        activeLine = null;
        clearTimeout(contentNotifyTimer);
        watchModelContent(null);
        try { editorMouseDisposable?.dispose(); } catch {}
        try { boundEditor?.deltaDecorations(decorationIds, []); } catch {}
        try { boundModel?.deltaDecorations(modelDecorationIds, []); } catch {}
        editorMouseDisposable = boundEditor = boundModel = null;
        decorationIds = [];
        modelDecorationIds = [];
        document.getElementById(STYLE_ID)?.remove();
      }
      return;
    }

    if (msg.type === "LC_DEBUG_READ_MONACO") {
      const result = readMonacoState();
      window.postMessage(
        {
          type: "LC_DEBUG_MONACO_RESULT",
          requestId: msg.requestId,
          ...result,
        },
        "*"
      );
      return;
    }

    if (msg.type === "LC_DEBUG_INIT_MONACO") {
      tryAttachMonaco();
      window.postMessage(
        {
          type: "LC_DEBUG_MONACO_ATTACHED",
          hasEditor: !!boundEditor,
          hasModel: !!boundModel,
          breakpoints: sortedBreakpoints(),
          snippets: breakpointSnippets(),
        },
        "*"
      );
      return;
    }

    if (msg.type === "LC_DEBUG_SET_ACTIVE_LINE") {
      activeLine = typeof msg.line === "number" && msg.line >= 1 ? msg.line : null;
      activeLineMode = activeLine != null && msg.mode === "crash" ? "crash" : "paused";
      applyDecorations();
      return;
    }

    if (msg.type === "LC_DEBUG_SET_BREAKPOINTS") {
      breakpoints.clear();
      if (Array.isArray(msg.breakpoints)) {
        for (const bp of msg.breakpoints) {
          const n = Number(bp);
          if (Number.isInteger(n) && n >= 1) breakpoints.add(n);
        }
      }
      applyDecorations();
      return;
    }

    if (msg.type === "LC_DEBUG_TOGGLE_BREAKPOINT") {
      toggleBreakpoint(Number(msg.line));
      return;
    }

    if (msg.type === "LC_DEBUG_REVEAL_LINE") {
      revealLine(Number(msg.line));
      return;
    }

    if (msg.type === "LC_DEBUG_CLEAR_BREAKPOINTS") {
      breakpoints.clear();
      applyDecorations();
      notifyBreakpoints();
      return;
    }

    if (msg.type === "LC_DEBUG_RESET") {
      breakpoints.clear();
      activeLine = null;
      activeLineMode = "paused";
      applyDecorations();
      notifyBreakpoints();
    }
  });

  // Auto-attach once Monaco finishes mounting in LeetCode's SPA.
  let attachAttempts = 0;
  const attachTimer = setInterval(() => {
    attachAttempts++;
    tryAttachMonaco();
    if ((boundEditor && boundModel) || attachAttempts >= 40) {
      clearInterval(attachTimer);
    }
  }, 500);
})();
