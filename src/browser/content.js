// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
// Content script for leetcode.com/problems/* and leetcode.cn/problems/*.
// Fetches problem metaData via same-origin /graphql and extracts editor code, language & testcase.

(() => {
  let bridgeInjected = false;
  const questionCache = new Map();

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
    const name = String(raw || "").trim().toLowerCase();
    return Object.values(globalThis.LC_LANGUAGES).find(spec =>
      spec.id === name || spec.aliases.includes(name)
    )?.id || "";
  }

  function requestMonacoFromBridge(timeoutMs = 1000) {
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
        if (norm) {
          return norm;
        }
      }
    }
    return "";
  }

  function extractTestCaseFromDom() {
    const fields = document.querySelectorAll('[data-e2e-locator="console-testcase-input"][contenteditable="true"]');
    if (fields.length) {
      return Array.from(fields, field => field.textContent.trim()).join("\n");
    }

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

  const CASE_TAB_RE = /^(?:Case|测试样例)\s*(\d+)$/i;

  function isActiveCaseTabEl(el) {
    if (!el) return false;
    if (el.getAttribute("aria-selected") === "true" || el.dataset?.state === "active") {
      return true;
    }
    const tokens = String(el.className || "").split(/\s+/).filter(Boolean);
    return tokens.some(
      (t) =>
        t === "bg-fill-3" ||
        t === "dark:bg-dark-fill-3" ||
        t === "bg-fill-2" ||
        t === "dark:bg-dark-fill-2" ||
        t === "bg-sd-accent"
    );
  }

  function readSavedTestCases() {
    const slug = getProblemSlug();
    if (!slug) return [];
    try {
      const cases = JSON.parse(sessionStorage.getItem(`QD_TESTCASE_CACHE_${slug}`));
      if (!Array.isArray(cases)) return [];
      return cases.map(fields => {
        if (!Array.isArray(fields) || !fields.every(value => typeof value === "string")) return null;
        return fields.join("\n");
      });
    } catch {
      return [];
    }
  }

  function getDomTestCaseSnapshot() {
    const domValue = extractTestCaseFromDom();
    const candidates = document.querySelectorAll(
      '[data-e2e-locator="console-testcase-tab"], [data-e2e-locator="console-testcase-tag"], button, [role="tab"], div.cursor-pointer'
    );
    const tabs = [];
    const seen = new Set();
    for (const el of candidates) {
      if (el.closest("#lc-debug-native-btn, #lc-debug-case-popover, #lc-debug-panel-host")) continue;
      const text = (el.textContent || "").trim();
      const match = CASE_TAB_RE.exec(text);
      if (!match) continue;
      // Avoid matching outer container wrappers that contain a single Case button.
      if (el.querySelector("button")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const num = parseInt(match[1], 10);
      if (seen.has(num)) continue;
      seen.add(num);
      tabs.push({
        num,
        label: `Case ${num}`,
        el,
        active: isActiveCaseTabEl(el) || isActiveCaseTabEl(el.parentElement),
      });
    }
    let activeIndex = tabs.findIndex((t) => t.active);
    if (activeIndex < 0 && tabs.length > 0) activeIndex = 0;
    return { tabs, activeIndex, domValue, savedCases: readSavedTestCases() };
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

    const normalized = normalizeQuestion(q, titleSlug);
    questionCache.set(titleSlug, normalized);
    return normalized;
  }

  function readExampleCases(question) {
    const direct = question.exampleTestcaseList;
    if (Array.isArray(direct) && direct.length) return direct;

    let cases = question.jsonExampleTestcases;
    if (typeof cases === "string") {
      try {
        cases = JSON.parse(cases);
      } catch {
        cases = null;
      }
    }
    if (Array.isArray(cases) && cases.length && cases.every(value => typeof value === "string")) {
      return cases;
    }

    if (!question.sampleTestCase || typeof question.exampleTestcases !== "string") return [];
    const sample = question.sampleTestCase.trim().split(/\r?\n/);
    const lines = question.exampleTestcases.trim().split(/\r?\n/);
    if (lines.length % sample.length || !sample.every((line, index) => line === lines[index])) return [];
    const examples = [];
    for (let index = 0; index < lines.length; index += sample.length) {
      examples.push(lines.slice(index, index + sample.length).join("\n"));
    }
    return examples;
  }

  function normalizeQuestion(q, titleSlug) {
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
      exampleTestcaseList: readExampleCases(q),
      codeSnippets: Array.isArray(q.codeSnippets) ? q.codeSnippets : [],
    };
  }

  function readPageQuestion(slug) {
    const data = document.getElementById("__NEXT_DATA__")?.textContent;
    if (!data) return null;
    try {
      const queries = JSON.parse(data).props.pageProps.dehydratedState.queries;
      let metadata;
      let examples = [];
      for (const query of queries) {
        const question = query.state?.data?.question;
        if (question?.titleSlug !== slug) continue;
        const normalized = normalizeQuestion(question, slug);
        if (normalized.metaData && !metadata) metadata = normalized;
        if (normalized.exampleTestcaseList.length > examples.length) examples = normalized.exampleTestcaseList;
      }
      if (metadata) return { ...metadata, exampleTestcaseList: examples };
    } catch {
      return null;
    }
    return null;
  }

  function getCachedOrPageQuestion(slug) {
    if (!slug) return null;
    if (questionCache.has(slug)) return questionCache.get(slug);
    const pageQ = readPageQuestion(slug);
    if (pageQ) questionCache.set(slug, pageQ);
    return pageQ;
  }

  async function fetchProblemCases(slug) {
    const targetSlug = slug || getProblemSlug();
    if (!targetSlug) return null;
    let q = getCachedOrPageQuestion(targetSlug);
    if (!q?.exampleTestcaseList?.length) {
      try {
        q = await fetchProblemGraphQL(targetSlug);
      } catch {
        if (!q) return null;
      }
    }
    const examples =
      q.exampleTestcaseList && q.exampleTestcaseList.length > 0
        ? q.exampleTestcaseList
        : q.sampleTestCase
          ? [q.sampleTestCase]
          : [];
    return {
      slug: targetSlug,
      metaData: q.metaData || null,
      examples,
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
    let gqlData = questionCache.get(slug) || null;
    if (!gqlData) {
      try {
        gqlData = await fetchProblemGraphQL(slug);
      } catch (err) {
        warnings.push(`GraphQL fetch failed: ${err.message}`);
      }
    }

    if (!gqlData?.metaData) gqlData = getCachedOrPageQuestion(slug);
    if (!gqlData) {
      const reason = warnings[0] || "GraphQL returned no metadata";
      const message = location.hostname.endsWith(".cn")
        ? "无法读取题目信息，请刷新题目后重试。"
        : "Cannot read problem metadata. Reload the problem and retry.";
      return { ok: false, error: `${message} (${reason})` };
    }
    const monaco = await requestMonacoFromBridge();
    if (slug !== getProblemSlug()) return { ok: false, error: "Problem changed. Start Debug again." };
    if (!monaco.found || !monaco.code?.trim()) {
      return { ok: false, error: "Cannot read the current Monaco buffer. Focus the code editor and retry." };
    }
    const code = monaco.code;
    const language = monaco.languageId ? normalizeLanguage(monaco.languageId) : extractLanguageFromDom();
    if (!language) return { ok: false, error: `Language unavailable in this build: ${monaco.languageId || "unknown"}` };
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
      language,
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
    getCachedOrPageQuestion,
    fetchProblemCases,
    getDomTestCaseSnapshot,
    normalizeLanguage,
    extractTestCaseFromDom,
  };
})();
