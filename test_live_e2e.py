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
        model_id = {"C++": "cpp", "C#": "csharp", "Go": "golang"}.get(language, language.lower())
        page.wait_for_function(
            f"""async lang => {{
                const model = {MODEL};
                if (model?.getLanguageId() !== lang || !/two[_-]?sum/i.test(model.getValue())) return false;
                const version = model.getVersionId();
                await new Promise(resolve => setTimeout(resolve, 1000));
                return model === {MODEL} && model.getVersionId() === version;
            }}""", arg=model_id,
        )
    page.wait_for_function(
        f"""async code => {{
            const model = {MODEL};
            if (!model) return false;
            if (model.getValue() !== code) {{
                model.pushEditOperations([], [{{range: model.getFullModelRange(), text: code}}], () => null);
            }}
            await new Promise(resolve => setTimeout(resolve, 1800));
            return model === {MODEL} && model.getValue() === code;
        }}""", arg=code,
    )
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


def check_snapshot(page, line):
    expect(page.locator("#p-status")).to_have_text(re.compile(
        rf"^(Crashed at line {line} \(snapshot preserved\)|第 {line} 行崩溃（已冻结变量快照）)$"
    ))
    banner = page.locator(".crash-snapshot-banner")
    expect(banner).to_be_visible()
    expect(banner).to_contain_text(re.compile(rf"(line {line}|第 {line} 行) · .*two[_-]?sum", re.I))
    expect(page.locator("#p-vars .kv-row").filter(has_text=re.compile(r"^\$?marker\s*=\s*37$", re.I))).to_be_visible()
    expect(page.locator(".lc-dbg-crash-line")).to_be_visible()
    expect(page.locator(".lc-dbg-crash-glyph")).to_be_visible()
    highlighted = page.evaluate(f"""() => {MODEL}.getAllDecorations()
        .filter(item => item.options.className === 'lc-dbg-crash-line')
        .map(item => item.range.startLineNumber)""")
    assert highlighted == [line], f"Expected crash on line {line}, got {highlighted}"


def expect_return(page, value, timeout=15000):
    label = "返回值" if page.url.startswith("https://leetcode.cn/") else "Return"
    expect(page.locator("#p-status")).to_have_text(f"{label} = {value}", timeout=timeout)


def check_recovery(page, timeout=15000):
    expect(page.locator("#p-result")).to_be_visible(timeout=timeout)
    expect_return(page, "[1,2]")
    expect(page.locator(".crash-snapshot-banner, .lc-dbg-crash-line, .lc-dbg-crash-glyph")).to_have_count(0)
    expect(page.locator("#p-vars .kv-row")).to_have_count(0)


def run_site(page, site, shots):
    response = page.goto(f"https://{site}/problems/two-sum/description/", wait_until="domcontentloaded")
    assert response and response.ok, f"{site}: HTTP {response and response.status}"
    print(site, response.status, page.title())
    page.wait_for_function(f"() => !!{MODEL}", timeout=30000)
    debug = page.locator("#lc-debug-native-btn")
    expect(debug).to_be_visible()
    expect(debug.locator("svg.lc-dbg-btn-icon")).to_have_count(1)
    expect(debug.locator(".lc-dbg-btn-label")).to_have_text("调试" if site.endswith(".cn") else "Debug")
    select_second_case(page)
    set_solution(page, "JavaScript", SOLUTION)
    line = page.locator(".monaco-editor:visible .line-numbers").filter(has_text=re.compile("^4$"))
    line.click()
    expect(page.locator(".lc-dbg-bp-glyph")).to_be_visible()
    assert page.evaluate(f"() => {MODEL}.getValue()") == SOLUTION, "Site replaced editor contents"
    debug.click()
    status = page.locator("#p-status")
    chinese = site.endswith(".cn")
    expect(status).to_have_text("twoSum · 第 4 行" if chinese else "Paused at twoSum : line 4", timeout=20000)
    print(site, "Case 2", page.locator(INPUTS).all_text_contents(), "locals", page.locator("#p-vars").inner_text())
    page.locator("#p-watch-add-btn").click()
    watch = page.locator("#p-watch-input")
    watch.fill("target")
    watch.press("Enter")
    expect(page.locator("#p-watches")).to_contain_text("target=6")
    page.locator("#f-over").click()
    expect(status).to_have_text("twoSum · 第 5 行" if chinese else "Paused at twoSum : line 5")
    page.screenshot(path=shots / f"{site}-paused.png")
    line.click()
    expect(page.locator(".lc-dbg-bp-glyph")).to_have_count(0)
    page.locator("#f-continue").click()
    expect_return(page, "[1,2]")
    print(site, "PASS: JavaScript breakpoint, watch, step over, continue, Case 2 -> [1,2]")
    set_solution(page, "JavaScript", """function twoSum(nums, target) {
    const marker = target + 31;
    throw Error("live error " + marker);
}""")
    debug.click()
    expect(page.locator("#p-result")).to_contain_text("live error 37", timeout=15000)
    check_snapshot(page, 3)
    page.screenshot(path=shots / f"{site}-crash.png")
    set_solution(page, "JavaScript", SOLUTION)
    debug.click()
    check_recovery(page)
    print(site, "PASS: JavaScript crash snapshot, line highlight and warm restart")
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
    expect_return(page, "[0,1]")
    page.screenshot(path=shots / f"{site}-typescript.png")
    print(site, "PASS: TypeScript MinPriorityQueue, duplicate values, Case 3 -> [0,1]")


def main():
    shots = Path(os.getenv("LC_NATIVE_E2E_SHOT_DIR") or tempfile.mkdtemp(prefix="lc-live-"))
    shots.mkdir(parents=True, exist_ok=True)
    print("Screenshots:", shots)
    failures = []
    with sync_playwright() as playwright:
        context = playwright.chromium.launch_persistent_context(
            "", headless=False, executable_path=os.getenv("LC_CHROMIUM"), viewport={"width": 1540, "height": 990},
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
