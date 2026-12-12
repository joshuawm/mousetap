"""Exercise the packaged extension against a local Monaco fixture."""
import argparse
import json
import re
import tempfile
from functools import partial
from time import monotonic

from playwright.sync_api import TimeoutError as PlaywrightTimeout, sync_playwright
from test_native_e2e import MOCK_GRAPHQL_RESPONSE, MOCK_LEETCODE_HTML, ROOT_DIR


CASES = {
    "javascript": "function answer(x) {\n  let y = x + 1;\n  return y;\n}",
    "typescript": "function answer(x: number): number {\n  let y = x + 1;\n  return y;\n}",
    "python": "class Solution:\n    def answer(self, x):\n        y = x + 1\n        return y",
    "java": "class Solution {\n public int answer(int x) {\n  int y = x + 1;\n  return y;\n }\n}",
    "go": "func answer(x int) int {\n y := x + 1\n return y\n}",
    "c": "int answer(int x) {\n int y = x + 1;\n return y;\n}",
    "cpp": "class Solution {\npublic:\n int answer(int x) {\n  int y = x + 1;\n  return y;\n }\n};",
    "rust": "impl Solution {\n pub fn answer(x: i32) -> i32 {\n  let y = x + 1;\n  let z = y * 2;\n  return z / 2;\n }\n}",
    "swift": "class Solution {\n func answer(_ x: Int) -> Int {\n  let y = x + 1\n  return y\n }\n}",
    "php": "class Solution {\n function answer($x) {\n  $y = $x + 1;\n  return $y;\n }\n}",
    "ruby": "def answer(x)\n  y = x + 1\n  return y\nend",
    "csharp": "public class Solution {\n public int Answer(int x) {\n  int y = x + 1;\n  return y;\n }\n}",
    "kotlin": "class Solution {\n fun answer(x: Int): Int {\n  val y = x + 1\n  return y\n }\n}",
    "scala": "object Solution {\n def answer(x: Int): Int = {\n  val y = x + 1\n  y\n }\n}",
    "dart": "class Solution {\n int answer(int x) {\n  int y = x + 1;\n  return y;\n }\n}",
    "elixir": "defmodule Solution do\n def answer(x) do\n  y = x + 1\n  y\n end\nend",
    "erlang": "answer(X) ->\n  Y = X + 1,\n  Y.",
    "racket": "(define (answer x)\n  (define y (+ x 1))\n  y)",
}


def respond(route, *, kind="integer", sample="41"):
    if route.request.url.endswith("/graphql"):
        response = json.loads(MOCK_GRAPHQL_RESPONSE)
        question = response["data"]["question"]
        question.update(metaData=json.dumps({
            "name": "answer", "params": [{"name": "x", "type": kind}],
            "return": {"type": kind},
        }), sampleTestCase=sample, exampleTestcaseList=[sample])
        route.fulfill(json=response)
    else:
        route.fulfill(content_type="text/html", body=MOCK_LEETCODE_HTML.replace("[4,2,7,1,3,6,9]", sample))


def start_case(page, language, code, line, **fixture):
    page.route("https://leetcode.com/**", partial(respond, **fixture))
    page.goto("https://leetcode.com/problems/answer/")
    page.wait_for_function("() => window.__mockEditorState?.glyphMarginEnabled", timeout=10000)
    page.evaluate("([lang, code]) => {window.debugLanguage = lang; window.debugCode = code}", [language, code])
    page.locator(f'.mock-line[data-line="{line}"] .mock-glyph').click()
    page.wait_for_function("line => window.__mockEditorState.decorations.some(d => d.range.startLineNumber === line)", arg=line)
    panel = page.locator("#lc-debug-panel-host")
    toolbar = page.locator("#lc-debug-floating-bar")
    start = monotonic()
    page.locator("#lc-debug-native-btn").click()
    return panel, toolbar, start


def probe_watch(panel, expression):
    panel.evaluate("""(host, expression) => {
        const root = host.shadowRoot;
        root.querySelector('#p-watch-add-btn').click();
        root.querySelector('#p-watch-input').value = expression;
        root.querySelector('#p-watch-form').requestSubmit();
    }""", expression)
    row = panel.locator("#p-watches .watch-row")
    try:
        row.locator(".var-sep + :not(.val-null)").wait_for(state="attached", timeout=5000)
    except PlaywrightTimeout:
        return False
    value = row.locator(".var-sep + *")
    return value.text_content().strip() == "41" and not row.locator(".val-err").count()


def audit(page, language, report, deep=False):
    code = CASES[language]
    line = next(index for index, text in enumerate(code.splitlines(), 1) if "+" in text)
    panel, toolbar, start = start_case(page, language, code, line)
    for attempt in range(4 if language == "dart" else 2):
        page.wait_for_function("""() => {
          const root = document.querySelector('#lc-debug-panel-host').shadowRoot;
          const status = root.querySelector('#p-status').textContent;
          return (status.includes('Paused') && !window.__awaitingStep)
            || root.querySelector('#p-result').getClientRects().length > 0;
        }""", timeout=90000)
        if panel.locator("#p-result").is_visible():
            break
        status = panel.locator("#p-status").text_content()
        if attempt == 0:
            report["paused"] = status
            if not status.endswith(f"line {line}"):
                raise AssertionError(status)
            report["breakpoint"] = True
            report["first_pause_ms"] = round((monotonic() - start) * 1000)
            report["locals"] = panel.locator("#p-vars").inner_text()[:120]
            if deep:
                name = {"php": "$x", "erlang": "X"}.get(language, "x")
                report["local"] = bool(re.search(rf"(?m)^{re.escape(name)}\s*=\s*41$", report["locals"]))
                report["watch"] = probe_watch(panel, name)
                report["watch_text"] = panel.locator("#p-watches").inner_text()[:120]
        else:
            report.setdefault("step_stops", []).append(status)
            report["after_step"] = status
            report["step"] = status.endswith(f"line {line + 1}")
            if language != "dart" or status != report["paused"] or attempt == 3:
                toolbar.locator("#f-continue").click()
                break
        panel.locator("#p-status").evaluate("""element => {
          window.__awaitingStep = true;
          const observer = new MutationObserver(() => {
            window.__awaitingStep = false;
            observer.disconnect();
          });
          observer.observe(element, {childList: true, characterData: true, subtree: true});
        }""")
        toolbar.locator("#f-over").click(timeout=3000)
    result = panel.locator("#p-result")
    result.wait_for(state="visible", timeout=30000)
    report["output"] = result.inner_text().strip()[:300]
    report["correct"] = report["output"].split()[-1:] == ["42"]


def structure_case(page, language, kind):
    sample, expected, js, py = {
        "integer[]": ("[5,2,7]", "[6,2,7]", "x[0] += 1", "x[0] += 1"),
        "ListNode": ("[5,2,7]", "[5,3,7]", "x.next.val += 1", "x.next.val += 1"),
        "TreeNode": ("[5,2,7]", "[5,2,8]", "x.right.val += 1", "x.right.val += 1"),
    }[kind]
    if language == "javascript":
        code = f"function answer(x) {{\n  {js};\n  return x;\n}}"
        line = 2
    else:
        code = f"class Solution:\n    def answer(self, x):\n        {py}\n        return x"
        line = 3
    panel, toolbar, _ = start_case(page, language, code, line, kind=kind, sample=sample)
    wait_line(panel, line)
    toolbar.locator("#f-continue").click()
    return check_result(panel, expected)


def wait_line(panel, line):
    status = panel.locator("#p-status").filter(has_text=re.compile(rf"Paused .*line {line}$"))
    status.or_(panel.locator("#p-result")).filter(visible=True).first.wait_for(timeout=15000)
    if not status.count():
        raise AssertionError(panel.locator("#p-result").inner_text()[:200])


def check_result(panel, expected):
    result = panel.locator("#p-result")
    result.wait_for(state="visible", timeout=15000)
    text = result.inner_text().replace(" ", "")
    if expected not in text.splitlines():
        raise AssertionError(text[:200])
    return True


def recursion_case(page, language):
    if language == "javascript":
        code = "function answer(x) {\n  if (x === 0) return 0;\n  let y = answer(x - 1);\n  return y + 1;\n}"
        line = 3
    else:
        code = "class Solution:\n    def answer(self, x):\n        if x == 0: return 0\n        y = self.answer(x - 1)\n        return y + 1"
        line = 4
    panel, toolbar, _ = start_case(page, language, code, line, sample="1")
    wait_line(panel, line)
    toolbar.locator("#f-into").click()
    wait_line(panel, line - 1)
    if not re.search(r"(?m)^x\s*=\s*0$", panel.locator("#p-vars").inner_text()):
        raise AssertionError("Missing child frame x=0")
    toolbar.locator("#f-out").click()
    wait_line(panel, line + 1)
    toolbar.locator("#f-continue").click()
    return check_result(panel, "1")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--profile", choices=["store", "full"], default="full")
    parser.add_argument("--deep", action="store_true", help="Check locals and Watch; also structures and recursion for JS and Python")
    args = parser.parse_args()
    build = ROOT_DIR / "dist" / args.profile
    registry = (build / "registry.js").read_text().split("=", 1)[1].strip().removesuffix(";")
    available = json.loads(registry)
    selected = args.languages or list(available)
    if set(selected) - (available.keys() & CASES.keys()):
        parser.error("Missing fixture or language not in build")
    failed = []
    with sync_playwright() as playwright:
        for language in selected:
            report = {"language": language, "breakpoint": False, "step": False, "correct": False}
            with tempfile.TemporaryDirectory() as profile:
                context = playwright.chromium.launch_persistent_context(profile, headless=False, args=[
                    f"--disable-extensions-except={build}", f"--load-extension={build}",
                ])
                try:
                    page = context.new_page()
                    audit(page, language, report, args.deep)
                    if args.deep and language in ("javascript", "python"):
                        for kind in ("integer[]", "ListNode", "TreeNode", "recursion"):
                            page.close()
                            page = context.new_page()
                            try:
                                report[kind] = (recursion_case(page, language) if kind == "recursion"
                                                else structure_case(page, language, kind))
                            except Exception as error:
                                report[kind] = False
                                report[kind + "_error"] = str(error)[:200]
                except Exception as error:
                    report["error"] = str(error)[:300]
                finally:
                    context.close()
            print(json.dumps(report, ensure_ascii=False), flush=True)
            required = ["breakpoint", "step", "correct"]
            if args.deep:
                required.extend(["local", "watch"])
                if language in ("javascript", "python"):
                    required.extend(["integer[]", "ListNode", "TreeNode", "recursion"])
            if "error" in report or not all(report.get(key) for key in required):
                failed.append(language)
    if failed:
        raise SystemExit("Needs investigation: " + ", ".join(failed))


if __name__ == "__main__":
    main()
