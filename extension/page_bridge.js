// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Injected into the LeetCode page main world (via web_accessible_resources) to read
// Monaco editor models directly without violating page CSP.

(() => {
  if (window.__LC_DEBUG_PAGE_BRIDGE__) return;
  window.__LC_DEBUG_PAGE_BRIDGE__ = true;

  function readMonacoState() {
    try {
      const monacoApi = window.monaco;
      if (!monacoApi?.editor?.getModels) {
        return { found: false };
      }
      const models = monacoApi.editor.getModels();
      if (!Array.isArray(models) || models.length === 0) {
        return { found: false };
      }

      // Prefer a model that looks like a code editor (non-plaintext, or largest content).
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

      return {
        found: true,
        code: typeof best.getValue === "function" ? best.getValue() : "",
        languageId: typeof best.getLanguageId === "function" ? best.getLanguageId() : "",
      };
    } catch (err) {
      return { found: false, error: String(err) };
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.type !== "LC_DEBUG_READ_MONACO") return;
    const result = readMonacoState();
    window.postMessage(
      {
        type: "LC_DEBUG_MONACO_RESULT",
        requestId: msg.requestId,
        ...result,
      },
      "*"
    );
  });
})();
