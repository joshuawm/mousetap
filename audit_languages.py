"""Exercise the packaged extension against a local Monaco fixture."""
import argparse
import json
import tempfile
from time import monotonic

from playwright.sync_api import sync_playwright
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


def respond(route):
    if route.request.url.endswith("/graphql"):
        response = json.loads(MOCK_GRAPHQL_RESPONSE)
        question = response["data"]["question"]
        question.update(metaData=json.dumps({
            "name": "answer", "params": [{"name": "x", "type": "integer"}],
            "return": {"type": "integer"},
        }), sampleTestCase="41", exampleTestcaseList=["41"])
        route.fulfill(json=response)
    else:
        route.fulfill(content_type="text/html", body=MOCK_LEETCODE_HTML.replace("[4,2,7,1,3,6,9]", "41"))


def audit(page, language, report):
    code = CASES[language]
    line = next(index for index, text in enumerate(code.splitlines(), 1) if "+" in text)
    page.route("https://leetcode.com/**", respond)
    page.goto("https://leetcode.com/problems/answer/")
    page.wait_for_function("() => window.__mockEditorState?.glyphMarginEnabled", timeout=10000)
    page.evaluate("([lang, code]) => {window.debugLanguage = lang; window.debugCode = code}", [language, code])
    page.locator(f'.mock-line[data-line="{line}"] .mock-glyph').click()
    page.wait_for_function("line => window.__mockEditorState.decorations.some(d => d.range.startLineNumber === line)", arg=line)
    panel = page.locator("#lc-debug-panel-host")
    toolbar = page.locator("#lc-debug-floating-bar")
    start = monotonic()
    page.locator("#lc-debug-native-btn").click()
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--profile", choices=["store", "full"], default="full")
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
                    audit(context.new_page(), language, report)
                except Exception as error:
                    report["error"] = str(error)[:300]
                finally:
                    context.close()
            print(json.dumps(report, ensure_ascii=False), flush=True)
            if not all(report[key] for key in ("breakpoint", "step", "correct")):
                failed.append(language)
    if failed:
        raise SystemExit("Needs investigation: " + ", ".join(failed))


if __name__ == "__main__":
    main()
