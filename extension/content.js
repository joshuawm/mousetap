// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Content script for leetcode.com/problems/* and leetcode.cn/problems/*.
// Fetches problem metaData via same-origin /graphql and extracts editor code, language & testcase.

(() => {
  let bridgeInjected = false;

  function ensurePageBridge() {
    if (bridgeInjected) return;
    bridgeInjected = true;
    try {
      const script = document.createElement("script");
      script.src = chrome.runtime.getURL("page_bridge.js");
      script.async = false;
      (document.head || document.documentElement).appendChild(script);
      script.addEventListener("load", () => script.remove());
    } catch {
      // Fallback DOM scraping will still run.
    }
  }

  function getProblemSlug() {
    const match = window.location.pathname.match(/^\/problems\/([^/?#]+)/);
    return match ? match[1] : null;
  }

  function normalizeLanguage(raw) {
    const s = String(raw || "").trim().toLowerCase();
    if (!s) return "";
    if (s.includes("python")) return "python";
    if (s === "cpp" || s === "c++" || s.includes("c++")) return "cpp";
    if (s === "c") return "c";
    if (s === "javascript" || s === "js") return "javascript";
    if (s === "typescript" || s === "ts") return "typescript";
    if (s === "golang" || s === "go") return "go";
    if (s === "java") return "java";
    if (s === "rust" || s.includes("rust")) return "rust";
    if (s === "php") return "php";
    if (s === "ruby") return "ruby";
    if (s === "csharp" || s === "c#" || s.includes("c#")) return "csharp";
    if (s === "kotlin") return "kotlin";
    if (s === "dart") return "dart";
    if (s === "swift") return "swift";
    if (s === "scala") return "scala";
    if (s === "racket") return "racket";
    if (s === "erlang") return "erlang";
    if (s === "elixir") return "elixir";
    return s;
  }

  function requestMonacoFromBridge(timeoutMs = 350) {
    ensurePageBridge();
    return new Promise((resolve) => {
      const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          window.removeEventListener("message", onMessage);
          resolve({ found: false });
        }
      }, timeoutMs);

      function onMessage(event) {
        if (event.source !== window) return;
        const msg = event.data;
        if (!msg || msg.type !== "LC_DEBUG_MONACO_RESULT" || msg.requestId !== requestId) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          window.removeEventListener("message", onMessage);
          resolve(msg);
        }
      }

      window.addEventListener("message", onMessage);
      window.postMessage({ type: "LC_DEBUG_READ_MONACO", requestId }, "*");
    });
  }

  function extractCodeFromDom() {
    // Monaco renders visible lines inside .monaco-editor .view-lines .view-line
    const linesContainer = document.querySelector(".monaco-editor .view-lines");
    if (linesContainer) {
      const lineEls = Array.from(linesContainer.querySelectorAll(".view-line"));
      if (lineEls.length > 0) {
        // Sort by visual top offset because Monaco virtualizes/reorders DOM nodes.
        lineEls.sort((a, b) => {
          const topA = parseFloat(a.style.top || "0");
          const topB = parseFloat(b.style.top || "0");
          return topA - topB;
        });
        const text = lineEls
          .map((el) => (el.textContent || "").replace(/\u00a0/g, " "))
          .join("\n");
        if (text.trim()) return text;
      }
    }

    // CodeMirror fallback (older LeetCode UI)
    const cmLines = document.querySelectorAll(".CodeMirror-code .CodeMirror-line");
    if (cmLines.length > 0) {
      const text = Array.from(cmLines)
        .map((el) => (el.textContent || "").replace(/\u200b/g, ""))
        .join("\n");
      if (text.trim()) return text;
    }

    return "";
  }

  // Languages the side panel can select (sidepanel.html lang-select).
  const KNOWN_LANGS = ["javascript", "typescript", "python", "go", "java", "cpp", "c", "rust", "php", "ruby", "csharp", "kotlin", "dart", "swift", "scala", "racket", "erlang", "elixir"];

  function extractLanguageFromDom() {
    const selectors = [
      'button[id^="headlessui-listbox-button"]',
      '[data-cy="lang-select"]',
      '.ant-select-selection-selected-value',
      'button[aria-haspopup="dialog"]',
    ];
    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      for (const el of nodes) {
        const text = (el.textContent || "").trim();
        const norm = normalizeLanguage(text);
        if (KNOWN_LANGS.includes(norm)) {
          return norm;
        }
      }
    }
    return "";
  }

  function extractTestCaseFromDom() {
    // Newer LeetCode testcase panel uses contenteditable / CodeMirror or multiple inputs.
    const cmContents = document.querySelectorAll('[data-e2e-locator="console-testcase-input"] .cm-content');
    if (cmContents.length > 0) {
      return Array.from(cmContents)
        .map((el) => (el.textContent || "").trim())
        .filter(Boolean)
        .join("\n");
    }

    const inputs = document.querySelectorAll('[data-e2e-locator="console-testcase-input"] textarea, textarea[data-cy="testcase-input"]');
    if (inputs.length > 0) {
      return Array.from(inputs)
        .map((el) => el.value.trim())
        .filter(Boolean)
        .join("\n");
    }

    return "";
  }

  async function fetchProblemGraphQL(titleSlug) {
    const query = `
      query questionData($titleSlug: String!) {
        question(titleSlug: $titleSlug) {
          questionId
          questionFrontendId
          title
          titleSlug
          metaData
          sampleTestCase
          exampleTestcaseList
          codeSnippets {
            lang
            langSlug
            code
          }
        }
      }
    `;

    const res = await fetch(`${window.location.origin}/graphql`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        operationName: "questionData",
        variables: { titleSlug },
        query,
      }),
    });

    if (!res.ok) {
      throw new Error(`GraphQL HTTP ${res.status}`);
    }
    const payload = await res.json();
    const q = payload?.data?.question;
    if (!q) {
      throw new Error("Question not found in GraphQL response");
    }

    let metaData = null;
    if (typeof q.metaData === "string" && q.metaData.trim()) {
      try {
        metaData = JSON.parse(q.metaData);
      } catch {
        metaData = null;
      }
    }

    return {
      questionId: q.questionFrontendId || q.questionId || "",
      title: q.title || titleSlug,
      titleSlug: q.titleSlug || titleSlug,
      metaData,
      sampleTestCase: q.sampleTestCase || "",
      exampleTestcaseList: Array.isArray(q.exampleTestcaseList) ? q.exampleTestcaseList : [],
      codeSnippets: Array.isArray(q.codeSnippets) ? q.codeSnippets : [],
    };
  }

  async function getProblemState() {
    const slug = getProblemSlug();
    if (!slug) {
      return {
        ok: false,
        error: "Not on a LeetCode problem page (/problems/<slug>).",
      };
    }

    const warnings = [];
    let gqlData = null;
    try {
      gqlData = await fetchProblemGraphQL(slug);
    } catch (err) {
      warnings.push(`GraphQL fetch failed: ${err.message}`);
    }

    const monaco = await requestMonacoFromBridge();
    let code = monaco.found ? monaco.code : "";
    let language = normalizeLanguage(monaco.languageId);

    if (!code) {
      code = extractCodeFromDom();
      if (code) {
        warnings.push("Code extracted from Monaco DOM (virtualized long files may be partial; paste if needed).");
      }
    }
    if (!language) {
      language = extractLanguageFromDom();
    }

    // If editor code could not be read, fall back to the problem's starter snippet.
    if (!code && gqlData?.codeSnippets?.length) {
      const targetLang = language || "python";
      const snippet = gqlData.codeSnippets.find(
        (s) => normalizeLanguage(s.langSlug) === targetLang || normalizeLanguage(s.lang) === targetLang
      );
      if (snippet) {
        code = snippet.code;
        language = normalizeLanguage(snippet.langSlug) || targetLang;
        warnings.push("Used GraphQL starter snippet (could not read live editor buffer).");
      }
    }

    const domTestCase = extractTestCaseFromDom();
    const testCase =
      domTestCase ||
      gqlData?.exampleTestcaseList?.[0] ||
      gqlData?.sampleTestCase ||
      "";

    return {
      ok: true,
      origin: window.location.origin,
      slug,
      questionId: gqlData?.questionId || "",
      title: gqlData?.title || slug,
      metaData: gqlData?.metaData || null,
      code,
      language: language || "python",
      testCase,
      exampleTestcaseList: gqlData?.exampleTestcaseList || [],
      warnings,
    };
  }

  // Expose helpers for native_ui.js running in the same content-script world.
  window.__LC_DEBUG_CONTENT__ = {
    ensurePageBridge,
    getProblemSlug,
    getProblemState,
    normalizeLanguage,
    extractTestCaseFromDom,
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "GET_PROBLEM_STATE") return undefined;
    getProblemState()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true; // keep message channel open for async response
  });
})();
