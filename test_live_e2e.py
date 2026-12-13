"""Opt-in store extension test on public LeetCode pages, with a temporary profile."""

import os
import re
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


EXTENSION = Path(__file__).resolve().parent / "dist" / "store"
LANGUAGE = '[data-e2e-locator="lang-selector-button"]'
INPUTS = '[data-e2e-locator="console-testcase-input"]'
CASES = '[data-e2e-locator="console-testcase-tag"]'
MODEL = "window.monaco?.editor.getEditors().find(editor => editor.getDomNode()?.offsetWidth > 0)?.getModel()"
SOLUTION = """function twoSum(nums, target) {
    const seen = new Map();
    for (let index = 0; index < nums.length; index++) {
        const need = target - nums[index];
        if (seen.has(need)) return [seen.get(need), index];
        seen.set(nums[index], index);
    }
    return [];
}"""


def set_solution(page, language, code):
    button = page.locator(LANGUAGE)
    if button.inner_text().strip() != language:
        button.click()
        page.get_by_text(language, exact=True).last.click()
        page.wait_for_function(
            f"""async lang => {{
                const model = {MODEL};
                if (model?.getLanguageId() !== lang || !model.getValue().includes('twoSum')) return false;
                const version = model.getVersionId();
                await new Promise(resolve => setTimeout(resolve, 1000));
                return model === {MODEL} && model.getVersionId() === version;
            }}""", arg=language.lower(),
        )
    page.evaluate(f"code => {MODEL}.setValue(code)", code)
    expect(page.locator(".monaco-editor:visible .view-lines")).to_contain_text(code.splitlines()[0])


def select_second_case(page):
    cases = page.locator(CASES)
    cases.nth(1).wait_for()
    pane = page.locator(".flexlayout__tabset").filter(has=page.locator("#lc-debug-tab-btn"))
    if pane.bounding_box()["height"] < 150:
        splitter = page.locator(".flexlayout__splitter_horz").bounding_box()
        assert splitter, "Testcase panel collapsed without a horizontal splitter"
        center = splitter["x"] + splitter["width"] / 2
        top = splitter["y"] + splitter["height"] / 2
        page.mouse.move(center, top)
        page.mouse.down()
        page.mouse.move(center, top - 340, steps=20)
        page.mouse.up()
    cases.nth(1).click()
    expect(page.locator(INPUTS)).to_have_text(["[3,2,4]", "6"])


def run_site(page, site, shots):
    response = page.goto(f"https://{site}/problems/two-sum/description/", wait_until="domcontentloaded")
    assert response and response.ok, f"{site}: HTTP {response and response.status}"
    print(site, response.status, page.title())
    page.wait_for_function(f"() => !!{MODEL}", timeout=30000)
    debug = page.locator("#lc-debug-native-btn")
    expect(debug).to_be_visible()
    select_second_case(page)
    set_solution(page, "JavaScript", SOLUTION)
    line = page.locator(".monaco-editor:visible .line-numbers").filter(has_text=re.compile("^4$"))
    line.click()
    expect(page.locator(".lc-dbg-bp-glyph")).to_be_visible()
    assert page.evaluate(f"() => {MODEL}.getValue()") == SOLUTION, "Site replaced editor contents"
    debug.click()
    status = page.locator("#p-status")
    expect(status).to_have_text("Paused at twoSum : line 4", timeout=20000)
    print(site, "Case 2", page.locator(INPUTS).all_text_contents(), "locals", page.locator("#p-vars").inner_text())
    page.locator("#p-watch-add-btn").click()
    watch = page.locator("#p-watch-input")
    watch.fill("target")
    watch.press("Enter")
    expect(page.locator("#p-watches")).to_contain_text("target=6")
    page.locator("#f-over").click()
    expect(status).to_have_text("Paused at twoSum : line 5")
    page.screenshot(path=shots / f"{site}-paused.png")
    line.click()
    expect(page.locator(".lc-dbg-bp-glyph")).to_have_count(0)
    page.locator("#f-continue").click()
    expect(status).to_have_text("Return = [1,2]")
    print(site, "PASS: JavaScript breakpoint, watch, step over, continue, Case 2 -> [1,2]")
    set_solution(page, "JavaScript", 'function twoSum() { throw Error("live error"); }')
    debug.click()
    expect(page.locator("#p-result")).to_contain_text("live error", timeout=15000)
    set_solution(page, "JavaScript", SOLUTION)
    debug.click()
    expect(status).to_have_text("Return = [1,2]", timeout=15000)
    print(site, "PASS: JavaScript error and warm restart")
    page.locator(".flexlayout__tab_button").filter(has_text=re.compile("Testcase|测试用例")).first.click()
    page.locator(CASES).nth(2).click()
    expect(page.locator(INPUTS)).to_have_text(["[3,3]", "6"])
    set_solution(page, "TypeScript", """function twoSum(nums: number[], target: number): number[] {
    const queue = new MinPriorityQueue();
    for (let index = 0; index < nums.length; index++) queue.enqueue(nums[index]);
    const smallest = queue.dequeue();
    return [nums.indexOf(smallest), nums.lastIndexOf(target - smallest)];
}""")
    expect(page.locator(LANGUAGE)).to_have_text("TypeScript")
    debug.click()
    expect(status).to_have_text("Return = [0,1]", timeout=15000)
    page.screenshot(path=shots / f"{site}-typescript.png")
    print(site, "PASS: TypeScript MinPriorityQueue, duplicate values, Case 3 -> [0,1]")


def main():
    shots = Path(os.getenv("LC_NATIVE_E2E_SHOT_DIR") or tempfile.mkdtemp(prefix="lc-live-"))
    shots.mkdir(parents=True, exist_ok=True)
    print("Screenshots:", shots)
    failures = []
    with sync_playwright() as playwright:
        context = playwright.chromium.launch_persistent_context(
            "", headless=False, viewport={"width": 1540, "height": 990},
            args=[f"--disable-extensions-except={EXTENSION}", f"--load-extension={EXTENSION}"],
        )
        try:
            for site in ("leetcode.cn", "leetcode.com"):
                page = context.new_page()
                page.set_default_timeout(12000)
                page.set_default_navigation_timeout(35000)
                try:
                    run_site(page, site, shots)
                except Exception as error:
                    failures.append(error)
                    print(site, "FAIL:", str(error)[:550])
                    if not page.is_closed():
                        print(page.locator("#p-status,#p-result,#p-watches").all_text_contents())
                        page.screenshot(path=shots / f"{site}-failed.png")
                finally:
                    page.close()
        finally:
            context.close()
    if failures:
        raise failures[0]


if __name__ == "__main__":
    main()
