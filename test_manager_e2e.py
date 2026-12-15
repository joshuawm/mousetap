"""Run after building Full. Set LC_LIVE_GO=1 to exercise the public Go release."""
import os
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright

from test_native_e2e import MOCK_GRAPHQL_RESPONSE, MOCK_LEETCODE_HTML, ROOT_DIR, SHOT_DIR


def check_manager(context, manager):
    manager.goto(context.service_workers[0].url.rsplit("/", 1)[0] + "/manager.html")
    expect(manager.locator("h1")).to_have_text("语言管理")
    expect(manager.locator("#edition")).to_contain_text("完整版 v")
    expect(manager.locator("[data-filter=allLanguages] span")).to_have_text("18")
    expect(manager.locator("[data-filter=installed] span")).to_have_text("3")
    expect(manager.locator("#backend")).to_have_value("qjs")
    expect(manager.locator("#backend option:checked")).to_have_text("QuickJS（默认）")
    expect(manager.locator("#hint")).to_contain_text("独立")
    manager.wait_for_function("() => Array.from(document.images).every(image => image.naturalWidth > 0)")
    manager.screenshot(path=SHOT_DIR / "language-manager.png", full_page=True)
    manager.locator("#backend").select_option("cdp")
    manager.wait_for_function("async () => (await chrome.storage.local.get('jsBackend')).jsBackend === 'cdp'")
    manager.reload()
    expect(manager.locator("#backend")).to_have_value("cdp")
    expect(manager.locator("#hint")).to_contain_text("原生引擎")
    manager.locator("#backend").select_option("qjs")
    manager.wait_for_function("async () => (await chrome.storage.local.get('jsBackend')).jsBackend === 'qjs'")
    manager.reload()
    expect(manager.locator("#hint")).to_contain_text("独立")
    manager.locator("[data-filter=available]").click()
    manager.locator("#search").fill("golang")
    expect(manager.locator("article")).to_have_count(1)
    go = manager.locator("[data-language=go]")
    url = "https://github.com/**/go_dbg.wasm"
    manager.route(url, lambda route: route.fulfill(body="corrupt"), times=1)
    go.locator(".install").click()
    expect(go.locator(".failure")).to_contain_text("校验失败")
    expect(go.locator(".install")).to_have_text("重试")
    manager.route(url, lambda route: route.fulfill(path=ROOT_DIR / "go/go_dbg.wasm"), times=1)
    go.locator(".install").click()
    expect(manager.locator("[data-filter=installed] span")).to_have_text("1")
    manager.locator("[data-filter=installed]").click()
    expect(go.locator(".remove")).to_be_visible()
    expect(manager.locator("#total")).to_have_text("11.4 MB")
    manager.evaluate("""async () => {
      const root = await navigator.storage.getDirectory();
      const store = await root.getDirectoryHandle("mousetap-store");
      const orphan = await store.getFileHandle("0".repeat(64), { create: true });
      const writer = await orphan.createWritable();
      await writer.write(new Uint8Array(1024));
      await writer.close();
    }""")
    manager.reload()
    manager.locator("#storage summary").click()
    expect(manager.locator("#clean")).to_contain_text("1 KB")
    manager.locator("#clean").click()
    expect(manager.locator("#clean")).to_be_hidden()
    expect(go.locator(".remove")).to_be_visible()
    manager.once("dialog", lambda dialog: dialog.accept())
    go.locator(".remove").click()
    expect(manager.locator("#total")).to_have_text("0 MB")
    expect(go.locator(".install")).to_be_visible()


def check_prompt(context, manager):
    page = context.new_page()
    page.route("https://leetcode.cn/problems/**",
               lambda route: route.fulfill(content_type="text/html", body=MOCK_LEETCODE_HTML))
    page.route("https://leetcode.cn/graphql",
               lambda route: route.fulfill(content_type="application/json", body=MOCK_GRAPHQL_RESPONSE))
    page.goto("https://leetcode.cn/problems/invert-binary-tree/")
    page.wait_for_function("() => window.__mockEditorState.glyphMarginEnabled")
    page.evaluate("""code => { window.debugLanguage = "go"; window.debugCode = code; }""",
                  "func invertTree(root *TreeNode) *TreeNode {\n    return root\n}")
    debug = page.locator("#lc-debug-native-btn")
    prompt = page.locator("#lc-language-prompt dialog")
    debug.click()
    expect(prompt).to_contain_text("安装 Go 调试环境")
    page.screenshot(path=SHOT_DIR / "install-prompt.png")
    page.keyboard.press("Escape")
    expect(prompt).to_have_count(0)
    debug.click()
    expect(prompt).to_be_visible()
    if os.environ.get("LC_LIVE_GO") == "1":
        prompt.locator("#install").click()
        expect(prompt).to_have_count(0, timeout=120000)
        expect(page.locator("#p-result")).to_contain_text("[4,2,7,1,3,6,9]", timeout=30000)
        expect(manager.locator("[data-language=go] .remove")).to_be_visible()
    else:
        prompt.locator("#manage").click()
        expect(prompt).to_have_count(0)
        expect(manager.locator("[data-language=go] .install")).to_be_visible()


def check_extension_refresh(context):
    extension_id = context.service_workers[0].evaluate("chrome.runtime.id")
    page = context.new_page()
    page.route("https://leetcode.cn/problems/**",
               lambda route: route.fulfill(content_type="text/html", body=MOCK_LEETCODE_HTML))
    page.route("https://leetcode.cn/graphql",
               lambda route: route.fulfill(content_type="application/json", body=MOCK_GRAPHQL_RESPONSE))
    page.goto("https://leetcode.cn/problems/invert-binary-tree/")
    tab = page.locator("#lc-debug-tab-btn")
    expect(tab).to_be_visible()
    page.evaluate("window.debugCode = 'unsaved draft'")
    settings = context.new_page()
    settings.goto("chrome://extensions/")
    toggle = settings.locator(f'extensions-item[id="{extension_id}"] #enableToggle')
    toggle.click()
    expect(toggle).to_have_attribute("aria-pressed", "false")
    toggle.click()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    settings.close()
    page.bring_to_front()
    page.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(tab.locator(".lc-refresh-icon")).to_be_visible()
    expect(page.locator("#lc-debug-panel-host")).to_be_hidden()
    page.screenshot(path=SHOT_DIR / "refresh-tab.png")
    page.locator("#lc-debug-native-btn .lc-dbg-split-main").click()
    expect(page.locator("#p-status")).to_contain_text("下次调试前请刷新本页")
    expect(page.locator("#p-status .lc-refresh-icon")).to_be_visible()
    expect(page.locator("dialog[open]")).to_have_count(0)
    assert page.evaluate("window.debugCode") == "unsaved draft"
    page.screenshot(path=SHOT_DIR / "refresh-panel.png")
    page.reload()
    expect(tab).to_be_visible()
    expect(tab.locator(".lc-refresh-icon")).to_be_hidden()
    page.close()


def run_test():
    extension = ROOT_DIR / "dist/full"
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as profile:
        context = playwright.chromium.launch_persistent_context(
            profile, executable_path=shutil.which("chromium") or playwright.chromium.executable_path,
            headless=True, locale="zh-CN", env=dict(os.environ, LANG="zh_CN.UTF-8", LANGUAGE="zh_CN"),
            args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}", "--lang=zh-CN"],
        )
        try:
            if not context.service_workers:
                context.wait_for_event("serviceworker")
            manager = context.new_page()
            check_manager(context, manager)
            print("PASS: language manager and storage", flush=True)
            check_prompt(context, manager)
            print(f"PASS: in-page install prompt. Screenshots: {SHOT_DIR}")
            check_extension_refresh(context)
            print("PASS: stale debug tab and refresh notice")
        finally:
            context.close()


if __name__ == "__main__":
    run_test()
