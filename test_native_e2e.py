#!/usr/bin/env python3
"""End-to-end Chromium test of the Native In-Page LeetCode Debugger architecture:
  - Top toolbar native Debug button (#lc-debug-native-btn)
  - Bottom flexlayout native "调试" tab (#lc-debug-tab-btn) & Shadow DOM panel (#lc-debug-panel-host)
  - Native Monaco gutter breakpoints & active-line highlight via page_bridge.js
  - Background router:
      1) Store QuickJS worker for JavaScript and TypeScript (with TreeNode SVG!)
      2) Offscreen Document with packaged Python and C++ guests
  - Zero manual "Sync LeetCode" required
"""
import json
import os
import sys
import tempfile
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

ROOT_DIR = Path(__file__).resolve().parent
EXT_DIR = ROOT_DIR / "dist" / "store"
SHOT_DIR = Path(os.environ.get("LC_NATIVE_E2E_SHOT_DIR") or tempfile.mkdtemp(prefix="lc-native-e2e-"))
SHOT_DIR.mkdir(parents=True, exist_ok=True)

INVERT_TREE_JS = """function invertTree(root) {
    if (!root) return null;
    const left = invertTree(root.left);
    const right = invertTree(root.right);
    root.left = right;
    root.right = left;
    console.log("swapped", root.val);
    return root;
}"""

MOCK_LEETCODE_HTML = f"""<!DOCTYPE html>
<html class="dark">
<head>
  <meta charset="UTF-8" />
  <title>226. 翻转二叉树 - 力扣（LeetCode）</title>
  <style>
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      background: #0f0f0f;
      color: #eff1f6;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      display: flex;
      flex-direction: column;
      height: 100vh;
    }}
    header {{
      height: 48px;
      background: #1a1a1a;
      border-bottom: 1px solid #2e2e2e;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 0 16px;
    }}
    #ide-top-btns {{
      display: flex;
      align-items: center;
      gap: 6px;
    }}
    .lc-btn {{
      height: 32px;
      padding: 0 12px;
      border-radius: 6px;
      border: 1px solid #333;
      background: #262626;
      color: #eff1f6;
      font-size: 13px;
      cursor: pointer;
    }}
    .lc-btn.submit {{ color: #22c55e; }}
    .main {{
      display: grid;
      grid-template-columns: 1fr 1.25fr;
      gap: 8px;
      padding: 8px;
      flex: 1;
      min-height: 0;
    }}
    .left-pane {{
      background: #1a1a1a;
      border-radius: 8px;
      padding: 16px;
      border: 1px solid #2e2e2e;
    }}
    .right-col {{
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-height: 0;
    }}
    .editor-card {{
      flex: 1.1;
      background: #1a1a1a;
      border-radius: 8px;
      border: 1px solid #2e2e2e;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }}
    .editor-head {{
      padding: 8px 12px;
      background: #222;
      border-bottom: 1px solid #2e2e2e;
      font-size: 12px;
    }}
    .monaco-editor {{
      flex: 1;
      padding: 8px 0;
      font-family: ui-monospace, Menlo, Consolas, monospace;
      font-size: 13px;
      line-height: 22px;
      overflow: auto;
    }}
    .mock-line {{
      display: flex;
      align-items: center;
      height: 22px;
    }}
    .mock-glyph {{
      width: 22px;
      height: 22px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }}
    .mock-num {{
      width: 28px;
      text-align: right;
      padding-right: 8px;
      color: #6b7280;
      cursor: pointer;
      user-select: none;
    }}
    .mock-text {{
      white-space: pre;
      padding-left: 6px;
    }}
    .flexlayout__tabset {{
      flex: 1;
      background: #1a1a1a;
      border-radius: 8px;
      border: 1px solid #2e2e2e;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      position: relative;
    }}
    .flexlayout__tabset_tabbar_inner_tab_container {{
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      background: #222;
      border-bottom: 1px solid #2e2e2e;
    }}
    .flexlayout__tab_button {{
      padding: 4px 10px;
      border-radius: 5px;
      font-size: 12px;
      color: #d1d5db;
      cursor: pointer;
    }}
    .flexlayout__tabset_content {{
      flex: 1;
      position: relative;
      padding: 12px;
    }}
  </style>
</head>
<body>
  <header>
    <div id="ide-top-btns">
      <button class="lc-btn" data-e2e-locator="console-run-button">▶ 运行</button>
      <button class="lc-btn submit" data-e2e-locator="console-submit-button">☁ 提交</button>
    </div>
  </header>
  <div class="main">
    <div class="left-pane">
      <h2>226. 翻转二叉树</h2>
      <p>给你一棵二叉树的根节点 <code>root</code>，翻转这棵二叉树，并返回其根节点。</p>
      <p>示例：输入 <code>[4,2,7,1,3,6,9]</code>，输出 <code>[4,7,2,9,6,3,1]</code></p>
    </div>
    <div class="right-col">
      <div class="editor-card">
        <div class="editor-head">&lt;/&gt; 代码 — JavaScript</div>
        <div class="monaco-editor" id="mock-monaco"></div>
      </div>
      <div class="flexlayout__tabset">
        <div class="flexlayout__tabset_tabbar_inner_tab_container">
          <div class="flexlayout__tab_button" id="tab-testcase">☑ 测试用例</div>
          <div class="flexlayout__tab_button" id="tab-result">&gt;_ 测试结果</div>
        </div>
        <div class="flexlayout__tabset_content">
          <div data-e2e-locator="console-testcase-input">
            <div class="cm-content">[4,2,7,1,3,6,9]</div>
          </div>
          <div id="native-result-placeholder" style="color:#6b7280;margin-top:20px;">请先执行代码</div>
        </div>
      </div>
    </div>
  </div>
  <script>
    const CODE = {json.dumps(INVERT_TREE_JS)};
    const lines = CODE.split("\\n");
    const editorRoot = document.getElementById("mock-monaco");
    const mouseListeners = new Set();
    let currentDecorations = [];
    window.__mockEditorState = {{
      glyphMarginEnabled: false,
      decorations: [],
      revealedLines: [],
    }};

    function renderMockEditor() {{
      editorRoot.innerHTML = "";
      lines.forEach((txt, idx) => {{
        const lineNo = idx + 1;
        const row = document.createElement("div");
        row.className = "mock-line";
        row.dataset.line = String(lineNo);
        const dec = currentDecorations.find((d) => d.range.startLineNumber === lineNo);
        if (dec?.options?.className) row.classList.add(dec.options.className);

        const glyph = document.createElement("div");
        glyph.className = "mock-glyph";
        if (dec?.options?.glyphMarginClassName) glyph.classList.add(dec.options.glyphMarginClassName);
        glyph.addEventListener("click", () => {{
          for (const fn of mouseListeners) {{
            fn({{ target: {{ type: 2, position: {{ lineNumber: lineNo }} }} }});
          }}
        }});

        const num = document.createElement("div");
        num.className = "mock-num line-numbers";
        num.textContent = String(lineNo);
        num.addEventListener("click", () => {{
          for (const fn of mouseListeners) {{
            fn({{ target: {{ type: 3, position: {{ lineNumber: lineNo }} }} }});
          }}
        }});

        const codeSpan = document.createElement("span");
        codeSpan.className = "mock-text";
        codeSpan.textContent = txt;

        row.appendChild(glyph);
        row.appendChild(num);
        row.appendChild(codeSpan);
        editorRoot.appendChild(row);
      }});
    }}

    const mockModel = {{
      getValue: () => window.debugCode ?? CODE,
      getLanguageId: () => window.debugLanguage ?? "javascript",
      getLineCount: () => lines.length,
      deltaDecorations: (_old, next) => {{
        currentDecorations = next || [];
        window.__mockEditorState.decorations = currentDecorations;
        renderMockEditor();
        return currentDecorations.map((_, i) => "m-" + i);
      }},
    }};

    const mockEditor = {{
      getModel: () => mockModel,
      updateOptions: (opts) => {{
        if (opts && opts.glyphMargin) window.__mockEditorState.glyphMarginEnabled = true;
      }},
      onMouseDown: (fn) => {{
        mouseListeners.add(fn);
        return {{ dispose: () => mouseListeners.delete(fn) }};
      }},
      deltaDecorations: (_old, next) => {{
        currentDecorations = next || [];
        window.__mockEditorState.decorations = currentDecorations;
        renderMockEditor();
        return currentDecorations.map((_, i) => "e-" + i);
      }},
      revealLineInCenterIfOutsideViewport: (line) => {{
        window.__mockEditorState.revealedLines.push(line);
      }},
    }};

    window.monaco = {{
      Range: class Range {{
        constructor(sL, sC, eL, eC) {{
          this.startLineNumber = sL;
          this.startColumn = sC;
          this.endLineNumber = eL;
          this.endColumn = eC;
        }}
      }},
      editor: {{
        MouseTargetType: {{ GUTTER_GLYPH_MARGIN: 2, GUTTER_LINE_NUMBERS: 3, GUTTER_LINE_DECORATIONS: 4 }},
        getModels: () => [mockModel],
        getEditors: () => [mockEditor],
      }},
    }};
    renderMockEditor();
  </script>
</body>
</html>
"""

MOCK_GRAPHQL_RESPONSE = json.dumps({
    "data": {
        "question": {
            "questionId": "226",
            "questionFrontendId": "226",
            "title": "翻转二叉树",
            "titleSlug": "invert-binary-tree",
            "metaData": json.dumps({
                "name": "invertTree",
                "params": [{"name": "root", "type": "TreeNode"}],
                "return": {"type": "TreeNode"},
            }),
            "sampleTestCase": "[4,2,7,1,3,6,9]",
            "exampleTestcaseList": ["[4,2,7,1,3,6,9]"],
            "codeSnippets": [],
        }
    }
})


def check_initial_cases(context):
    response = json.loads(MOCK_GRAPHQL_RESPONSE)
    question = response["data"]["question"]
    initial = {key: value for key, value in question.items() if key != "exampleTestcaseList"}
    question["exampleTestcaseList"] = [question["sampleTestCase"], "[2,1,3]", "[]"]
    for preload in ("sample", "separate", "json", "multiline", "restored"):
        questions = [initial.copy()]
        expected_preview = "[2,1,3]"
        if preload == "separate":
            questions.append({"titleSlug": question["titleSlug"], "exampleTestcaseList": question["exampleTestcaseList"]})
        elif preload in ("json", "restored"):
            questions[0]["jsonExampleTestcases"] = json.dumps(question["exampleTestcaseList"])
        elif preload == "multiline":
            questions[0].update({
                "metaData": json.dumps({"params": [{"name": "nums"}, {"name": "target"}]}),
                "sampleTestCase": "[2,7,11,15]\n9",
                "exampleTestcases": "[2,7,11,15]\n9\n[3,2,4]\n6\n[3,3]\n6",
            })
            expected_preview = "nums=[3,2,4], target=6"
        queries = [{"state": {"data": {"question": item}}} for item in questions]
        data = json.dumps({"props": {"pageProps": {"dehydratedState": {"queries": queries}}}})
        html = MOCK_LEETCODE_HTML.replace("</head>", f'<script id="__NEXT_DATA__" type="application/json">{data}</script></head>')
        if preload in ("json", "multiline"):
            html = html.replace('data-e2e-locator="console-testcase-input"', 'hidden')
        elif preload == "restored":
            tags = "".join(f'<button data-e2e-locator="console-testcase-tag">Case {number}</button>' for number in range(1, 5))
            html = html.replace('<div id="native-result-placeholder"', tags + '<div id="native-result-placeholder"')
        else:
            html = html.replace('<div id="native-result-placeholder"', '<button role="tab">Case 1</button><div id="native-result-placeholder"')
        pending = []
        page = context.new_page()
        try:
            page.route("https://leetcode.cn/graphql", lambda route: pending.append(route))
            page.route("https://leetcode.cn/problems/**", lambda route: route.fulfill(content_type="text/html", body=html))
            page.goto("https://leetcode.cn/problems/invert-binary-tree/", wait_until="domcontentloaded")
            if preload == "restored":
                page.evaluate("""() => sessionStorage.setItem('QD_TESTCASE_CACHE_invert-binary-tree',
                    JSON.stringify([['[0]'], ['[2,1,3]'], ['[]'], ['[9,5,12]']]))""")
                page.reload(wait_until="domcontentloaded")
            dropdown = page.locator("#lc-debug-native-btn .lc-dbg-split-drop")
            dropdown.click(timeout=5000)
            options = page.locator("#lc-debug-case-popover [role=option]")
            if preload == "restored":
                expect(options).to_have_count(4)
                expect(options.first).to_contain_text(question["sampleTestCase"])
                expect(options.last).to_contain_text("root=[9,5,12]")
                options.last.click()
                page.locator("#lc-debug-native-btn .lc-dbg-split-main").click()
                expect(page.locator("#p-result")).to_contain_text("[9,12,5]", timeout=15000)
                continue
            if preload == "sample":
                expect(options).to_have_count(1)
                assert len(pending) == 1
                pending.pop().fulfill(json=response)
            expect(options).to_have_count(3)
            expect(options.nth(1)).to_contain_text(expected_preview)
            expect(options.locator(".lc-dbg-case-opt-badge")).to_have_count(0)
            options.nth(1).click()
            expect(page.locator(".lc-dbg-case-tag")).to_have_text("Case 2")
            dropdown.click()
            expect(options).to_have_count(3)
            expect(options.nth(1)).to_have_attribute("aria-selected", "true")
            assert not pending
        finally:
            page.close()
    print("[PASS] Complete case picker before opening LeetCode's test case panel.")


def check_variable_pages(page, panel):
    code = """function invertTree(root) {
    const grid = Array.from({ length: 35 }, (_, r) => Array.from({ length: 65 }, (_, c) => 100 * r + c));
    const stable = grid[0];
    let marker = 0;
    marker++;
    stable[0] = marker;
    return root;
}"""
    page.evaluate("source => { window.debugCode = source; }", code)
    glyph = page.locator('.mock-line[data-line="5"] .mock-glyph')
    glyph.click()
    page.locator("#lc-debug-native-btn .lc-dbg-split-main").click()
    expect(panel.locator("#p-status")).to_have_text("invertTree · 第 5 行", timeout=15000)

    def variable(name):
        return panel.locator("#p-vars .var-row").filter(has=page.get_by_text(name, exact=True))

    grid = variable("grid")
    toggle = grid.locator(".dv-grid-btn").first
    toggle.evaluate("button => button.click()")
    rows = grid.locator("tbody tr")
    expect(rows).to_have_count(32)
    expect(rows.first.locator(".val-num")).to_have_count(32)
    # Change views while the first requests are still in flight.
    grid.evaluate("""row => {
        row.querySelector('.dv-more-btn').click();
        row.querySelector('.dv-grid-btn').click();
        row.querySelector('.dv-child-row .dv-expandable').click();
    }""")
    expect(grid.locator(".dv-child-row").first.locator(".val-num")).to_have_count(64)
    toggle.evaluate("button => button.click()")
    expect(rows.first.locator(".val-num")).to_have_count(64)
    more = grid.locator(".dv-more-btn")
    more.last.evaluate("button => button.click()")
    expect(rows).to_have_count(35)
    cells = grid.locator("tbody .val-num")
    for _ in range(10):
        count = cells.count()
        if count == 35 * 65:
            break
        more.first.evaluate("button => button.click()")
        expect(cells).not_to_have_count(count)
    expect(more).to_have_count(0)
    assert cells.all_text_contents() == [str(100 * r + c) for r in range(35) for c in range(65)]

    stable = variable("stable")
    stable.locator(".dv-expandable").evaluate("line => line.click()")
    stable.locator(".dv-more-btn").evaluate("button => button.click()")
    expect(stable.locator(".dv-idx")).to_have_count(64)
    stable.locator(".var-watch-btn").evaluate("button => button.click()")
    watch = panel.locator(".watch-row").filter(has=page.get_by_text("stable", exact=True))
    watch.locator(".dv-expandable").evaluate("line => line.click()")
    variable("marker").locator(".var-watch-btn").evaluate("button => button.click()")
    expect(panel.locator("#p-watches")).to_contain_text("marker=0")
    expect(watch.locator(".dv-children")).to_be_visible()

    prompt = panel.locator("#p-eval-input")
    prompt.fill("stable")
    prompt.press("Enter")
    previous = panel.locator("#p-eval-history .eval-item").last
    previous.locator(".dv-expandable").evaluate("line => line.click()")
    expect(previous.locator(".dv-more-btn")).to_be_enabled()
    page.locator("#lc-debug-floating-bar #f-over").evaluate("button => button.click()")
    expect(panel.locator("#p-status")).to_have_text("invertTree · 第 6 行")
    expect(panel.locator("#p-watches")).to_contain_text("marker=1")
    expect(watch.locator(".dv-children")).to_be_visible()
    expect(stable.locator(".dv-changed")).to_have_count(0)
    expect(previous.locator(".dv-more-btn")).to_be_disabled()
    expect(previous.locator(".dv-idx")).to_have_count(32)
    page.locator("#lc-debug-floating-bar #f-stop").evaluate("button => button.click()")
    glyph.click()
    print("[PASS] Grid and tree pages, Watch expansion, highlighting and expired console history.")


def run_test():
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            "",
            headless=False,
            args=[
                f"--disable-extensions-except={EXT_DIR}",
                f"--load-extension={EXT_DIR}",
                "--no-sandbox",
            ],
            viewport={"width": 1366, "height": 840},
        )
        try:
            check_initial_cases(ctx)
            page = ctx.new_page()
            panel = page.locator("#lc-debug-panel-host")
            result = panel.locator("#p-result")

            def run_solution(language, code, expected, timeout=15000):
                page.evaluate("([lang, code]) => { window.debugLanguage = lang; window.debugCode = code; }", [language, code])
                page.locator("#lc-debug-native-btn").click()
                expect(result).to_be_visible(timeout=timeout)
                expect(result).to_contain_text(expected)

            def handle_route(route):
                url = route.request.url
                if url.endswith("/graphql"):
                    route.fulfill(
                        status=200,
                        content_type="application/json",
                        body=MOCK_GRAPHQL_RESPONSE,
                    )
                else:
                    route.fulfill(
                        status=200,
                        content_type="text/html; charset=utf-8",
                        body=MOCK_LEETCODE_HTML,
                    )

            page.route("https://leetcode.cn/problems/invert-binary-tree/**", handle_route)
            page.route("https://leetcode.cn/graphql", handle_route)

            page.route("https://leetcode.cn/problemset/", handle_route)
            page.goto("https://leetcode.cn/problemset/", wait_until="load")
            assert not page.locator("#lc-debug-native-btn").count()
            page.evaluate("history.pushState({}, '', '/problems/invert-binary-tree/')")
            page.wait_for_selector("#lc-debug-native-btn", timeout=5000)
            page.wait_for_function("() => window.__mockEditorState.glyphMarginEnabled")
            page.locator('.mock-line[data-line="5"] .mock-glyph').click()
            page.wait_for_function("() => window.__mockEditorState.decorations.length > 0")
            page.go_back()
            page.wait_for_selector(
                "#lc-debug-native-btn, #lc-debug-tab-btn, #lc-debug-tab-divider, "
                "#lc-debug-panel-host, #lc-debug-floating-bar, #lc-debug-monaco-styles",
                state="detached", timeout=5000,
            )
            assert not page.evaluate("window.__mockEditorState.decorations.length")
            page.go_forward()
            page.wait_for_selector("#lc-debug-native-btn", timeout=5000)
            assert page.locator("#lc-debug-native-btn").count() == 1
            print("[PASS] SPA problem entry, back cleanup and forward remount.")

            # 1. Verify native top Debug button and bottom "调试" tab are injected automatically.
            page.wait_for_selector("#lc-debug-native-btn", timeout=10000)
            page.wait_for_selector("#lc-debug-tab-btn", timeout=10000)
            print("[PASS] Native top Debug button & bottom 调试 tab injected.")

            # Wait for page_bridge.js to attach to Monaco.
            page.wait_for_function("() => window.__mockEditorState.glyphMarginEnabled === true", timeout=8000)
            print("[PASS] page_bridge.js attached to Monaco and enabled glyphMargin.")

            # 2. Click line 5 in Monaco gutter to toggle a native breakpoint!
            page.locator('.mock-line[data-line="5"] .mock-glyph').click()
            page.wait_for_function(
                "() => window.__mockEditorState.decorations.some(d => d.range.startLineNumber === 5 && d.options.glyphMarginClassName === 'lc-dbg-bp-glyph')",
                timeout=5000,
            )
            print("[PASS] Native Monaco gutter click created red breakpoint decoration on line 5.")

            # 3. Click the top native Debug button (NO Sync button needed!)
            page.locator("#lc-debug-native-btn").click()

            # Wait for bottom Shadow DOM Debug Panel to open & pause at line 5!
            expect(panel).to_be_visible()
            expect(panel.locator("#p-status")).to_have_text("invertTree · 第 5 行", timeout=15000)
            print("[PASS] Native Debug started automatically (no Sync) and paused at line 5!")

            # Verify active-line highlight in Monaco
            has_active_dec = page.evaluate(
                "() => window.__mockEditorState.decorations.some(d => d.range.startLineNumber === 5 && d.options.className === 'lc-dbg-active-line')"
            )
            assert has_active_dec, "Expected lc-dbg-active-line decoration on line 5"
            print("[PASS] Monaco active-line highlight applied on line 5.")

            root_row = panel.locator("#p-vars .var-row").filter(has=page.get_by_text("root", exact=True))
            expect(root_row.locator(".dv-tree-field")).to_have_text(["val = 1", "left = null", "right = null"])
            expect(root_row.locator(".tree-svg")).to_be_hidden()
            root_row.locator("summary").click()
            expect(root_row.locator(".tree-svg")).to_be_visible()
            svg_nodes = page.evaluate(
                """() => {
                    const sr = document.getElementById('lc-debug-panel-host').shadowRoot;
                    return sr.querySelectorAll('.tree-svg .tree-node-circle').length;
                }"""
            )
            assert svg_nodes > 0, f"Expected TreeNode SVG circles, got {svg_nodes}"
            print(f"[PASS] TreeNode SVG visualizer rendered inside native Shadow DOM panel ({svg_nodes} circles).")

            # Verify floating VS Code toolbar is visible at top of editor
            float_visible = page.evaluate(
                "() => getComputedStyle(document.getElementById('lc-debug-floating-bar')).display === 'flex'"
            )
            assert float_visible, "Expected floating VS Code toolbar to be visible while paused"
            print("[PASS] Floating VS Code debug toolbar appeared at top of editor.")

            # 4. Add a Watch expression ("root.val") and verify it auto-evaluates!
            page.evaluate(
                """() => {
                    const sr = document.getElementById('lc-debug-panel-host').shadowRoot;
                    sr.getElementById('p-watch-add-btn').click();
                    const wi = sr.getElementById('p-watch-input');
                    wi.value = 'root.val';
                    sr.getElementById('p-watch-form').requestSubmit();
                }"""
            )
            expect(panel.locator("#p-watches")).to_contain_text("root.val=1")
            print("[PASS] Watch expression 'root.val' auto-evaluated to 1.")

            page.screenshot(path=str(SHOT_DIR / "native_paused.png"))

            # 5. Step Over via floating VS Code toolbar and verify line advances to 6
            page.evaluate(
                """() => {
                    const fsr = document.getElementById('lc-debug-floating-bar').shadowRoot;
                    fsr.getElementById('f-over').click();
                }"""
            )
            page.wait_for_function(
                """() => {
                    const sr = document.getElementById('lc-debug-panel-host').shadowRoot;
                    const status = sr.getElementById('p-status')?.textContent || '';
                    return status === 'invertTree · 第 6 行';
                }""",
                timeout=10000,
            )
            print("[PASS] Floating VS Code Step Over advanced to line 6.")

            # 6. Click Stop on floating VS Code toolbar -> verify VARIABLES cleared & toolbar hidden!
            page.evaluate(
                """() => {
                    const fsr = document.getElementById('lc-debug-floating-bar').shadowRoot;
                    fsr.getElementById('f-stop').click();
                }"""
            )
            page.wait_for_function(
                """() => {
                    const fb = document.getElementById('lc-debug-floating-bar');
                    const sr = document.getElementById('lc-debug-panel-host').shadowRoot;
                    const varsTxt = sr.getElementById('p-vars')?.textContent || '';
                    const watchTxt = sr.getElementById('p-watches')?.textContent || '';
                    return getComputedStyle(fb).display === 'none'
                        && !varsTxt.includes('TreeNode')
                        && watchTxt.includes('<not available>');
                }""",
                timeout=5000,
            )
            print("[PASS] Stop cleared VARIABLES, reset Watch to <not available>, and hid floating toolbar.")

            # 7. Clear breakpoint & run again to verify full completion return value
            page.locator('.mock-line[data-line="5"] .mock-glyph').click()
            page.locator("#lc-debug-native-btn").click()
            page.wait_for_function(
                """() => {
                    const sr = document.getElementById('lc-debug-panel-host').shadowRoot;
                    const res = sr.getElementById('p-result')?.textContent || '';
                    return res.includes('[4,7,2,9,6,3,1]');
                }""",
                timeout=15000,
            )
            print("[PASS] Finished with inverted TreeNode return [4,7,2,9,6,3,1]!")

            check_variable_pages(page, panel)
            run_solution("javascript", 'function invertTree() { throw Error("tree failure"); }', "tree failure")
            run_solution("javascript", "const invertTree = root => root.left;", "[2,1,3]")
            run_solution("typescript", """function invertTree(root: TreeNode): TreeNode {
    const queue = new MinPriorityQueue();
    queue.enqueue(root.right.val);
    queue.enqueue(root.left.val);
    return new TreeNode(queue.dequeue());
}""", "[2]")
            print("[PASS] QuickJS error recovery, warm arrow entry and TypeScript priority queue.")

            for language, code in {
                "go": "func invertTree(root *TreeNode) *TreeNode {\n    return root\n}",
                "python": "class Solution:\n    def invertTree(self, root):\n        return root",
                "cpp": "class Solution {\npublic:\n    TreeNode* invertTree(TreeNode* root) {\n        return root;\n    }\n};",
            }.items():
                run_solution(language, code, "[4,2,7,1,3,6,9]", timeout=60000)
                print(f"[PASS] {language} guest returned the original tree.")

            # 8. Clicking native "测试结果" tab hides Debug Panel cleanly
            page.locator("#tab-result").click()
            is_hidden = page.evaluate(
                "() => getComputedStyle(document.getElementById('lc-debug-panel-host')).display === 'none'"
            )
            assert is_hidden, "Expected Debug panel to hide when clicking native 测试结果 tab"
            print("[PASS] Clicking native 测试结果 tab cleanly hides Debug panel.")

            print(f"\nALL NATIVE IN-PAGE E2E CHECKS PASSED! Screenshot: {SHOT_DIR / 'native_paused.png'}")
        except Exception:
            print("Debug panel:", panel.locator("#p-status, #p-result, #p-watches").all_text_contents())
            raise
        finally:
            ctx.close()


if __name__ == "__main__":
    run_test()
