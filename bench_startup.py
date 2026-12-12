"""Compare packaged builds using fresh Chromium profiles and a local Monaco fixture."""
import argparse
import statistics
import tempfile
from pathlib import Path
from time import perf_counter
from playwright.sync_api import sync_playwright
from test_native_e2e import MOCK_GRAPHQL_RESPONSE, MOCK_LEETCODE_HTML


def sample(browser, build):
    with tempfile.TemporaryDirectory() as profile:
        context = browser.launch_persistent_context(profile, headless=False, args=[
            f"--disable-extensions-except={build}", f"--load-extension={build}",
        ])
        try:
            page = context.new_page()
            def respond(route):
                if route.request.url.endswith("/graphql"):
                    route.fulfill(content_type="application/json", body=MOCK_GRAPHQL_RESPONSE)
                else:
                    route.fulfill(content_type="text/html", body=MOCK_LEETCODE_HTML)
            page.route("https://leetcode.com/**", respond)
            page.goto("https://leetcode.com/problems/invert-binary-tree/")
            button = page.locator("#lc-debug-native-btn")
            button.wait_for()
            page.wait_for_function("() => window.__mockEditorState.glyphMarginEnabled === true", timeout=8000)
            page.evaluate("""() => {
              window.debugLanguage = "cpp";
              window.debugCode = "class Solution {\\npublic:\\n TreeNode* invertTree(TreeNode* root) {\\n if (!root) return nullptr;\\n return root;\\n }\\n};";
            }""")
            page.locator('.mock-line[data-line="5"] .mock-glyph').click()
            page.wait_for_function("window.__mockEditorState.decorations.some(item => item.range.startLineNumber === 5)")
            times = []
            for attempt in range(2):
                start = perf_counter()
                button.evaluate("button => button.click()")
                page.wait_for_function("""() => {
                  const status = document.querySelector('#lc-debug-panel-host').shadowRoot.querySelector('#p-status');
                  return status.textContent.includes('Paused') && status.textContent.includes('line 5');
                }""", timeout=60000)
                times.append(round((perf_counter() - start) * 1000))
                if not attempt:
                    page.locator("#lc-debug-floating-bar").locator("#f-continue").click()
                    page.locator("#lc-debug-panel-host").locator("#p-result").wait_for(state="visible")
            return times
        finally:
            context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("builds", nargs="+", type=Path)
    parser.add_argument("--runs", type=int, default=3)
    args = parser.parse_args()
    results = {build.resolve(): [] for build in args.builds}
    with sync_playwright() as playwright:
        for iteration in range(args.runs):
            for build in (results if iteration % 2 == 0 else reversed(results)):
                times = sample(playwright.chromium, build)
                results[build].append(times)
                print(build.name, "cold/warm ms", times, flush=True)
    for build, samples in results.items():
        print(build.name, "median ms", list(map(statistics.median, zip(*samples))))
