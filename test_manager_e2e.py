"""Run after building Full. Test downloads against a controlled loopback server."""
import json
import os
import shutil
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from test_native_e2e import MOCK_GRAPHQL_RESPONSE, MOCK_LEETCODE_HTML, ROOT_DIR, SHOT_DIR


class RuntimeServer(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/go_dbg.wasm":
            self.send_error(404)
            return
        self.server.requests += 1
        data = (ROOT_DIR / "go/go_dbg.wasm").read_bytes()
        if self.server.requests == 1:
            data = b"corrupt"
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data[:1048576])
        if len(data) > 1048576 and self.server.resume.wait(20):
            try:
                self.wfile.write(data[1048576:])
            except (BrokenPipeError, ConnectionResetError):
                pass


def prepare_extension(directory, server):
    extension = Path(directory) / "full"
    shutil.copytree(ROOT_DIR / "dist/full", extension)
    manifest = extension / "runtime-manifest.json"
    runtime = json.loads(manifest.read_text())
    runtime["defaultBaseUrl"] = f"http://127.0.0.1:{server.server_port}"
    manifest.write_text(json.dumps(runtime))
    manifest = extension / "manifest.json"
    permissions = json.loads(manifest.read_text())
    permissions["host_permissions"].append("http://127.0.0.1/*")
    manifest.write_text(json.dumps(permissions))
    return extension


def check_manager(context, manager, server):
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
    go.locator(".install").click()
    expect(go.locator(".failure")).to_contain_text("校验失败")
    expect(go.locator(".install")).to_have_text("重试")
    go.locator(".install").click()
    expect(go.locator("progress")).to_have_attribute("value", "9")
    url = manager.url
    manager.close()
    manager = context.new_page()
    manager.goto(url)
    go = manager.locator("[data-language=go]")
    expect(go.locator("progress")).to_have_attribute("value", "9")
    manager.screenshot(path=SHOT_DIR / "download-reconnected.png")
    server.resume.set()
    expect(manager.locator("[data-filter=installed] span")).to_have_text("4")
    assert server.requests == 2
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
    return manager


def go_problem(context):
    page = context.new_page()
    page.route("https://leetcode.cn/problems/**",
               lambda route: route.fulfill(content_type="text/html", body=MOCK_LEETCODE_HTML))
    page.route("https://leetcode.cn/graphql",
               lambda route: route.fulfill(content_type="application/json", body=MOCK_GRAPHQL_RESPONSE))
    page.goto("https://leetcode.cn/problems/invert-binary-tree/")
    page.wait_for_function("() => window.__mockEditorState.glyphMarginEnabled")
    page.evaluate("""code => { window.debugLanguage = "go"; window.debugCode = code; }""",
                  "func invertTree(root *TreeNode) *TreeNode {\n    return root\n}")
    return page


def check_prompt(context, manager, server):
    page = go_problem(context)
    debug = page.locator("#lc-debug-native-btn")
    prompt = page.locator("#lc-language-prompt dialog")
    debug.click()
    expect(prompt).to_contain_text("安装 Go 调试环境")
    page.screenshot(path=SHOT_DIR / "install-prompt.png")
    page.keyboard.press("Escape")
    expect(prompt).to_have_count(0)
    debug.click()
    expect(prompt).to_be_visible()
    prompt.locator("#manage").click()
    expect(prompt).to_have_count(0)
    go = manager.locator("[data-language=go]")
    expect(go.locator(".install")).to_be_visible()
    page.bring_to_front()
    server.resume.clear()
    debug.click()
    prompt.locator("#install").click()
    expect(go.locator("progress")).to_have_attribute("value", "9")
    page.close()
    expect(go.locator("progress")).to_have_attribute("value", "9")
    go.locator("[data-action=cancel]").click()
    expect(go.locator(".install")).to_be_visible()
    assert server.requests == 3
    server.resume.set()
    page = go_problem(context)
    page.locator("#lc-debug-native-btn").click()
    page.locator("#lc-language-prompt #install").click()
    expect(page.locator("#p-result")).to_contain_text("[4,2,7,1,3,6,9]", timeout=30000)
    expect(go.locator(".remove")).to_be_visible()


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
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as profile, \
            ThreadingHTTPServer(("127.0.0.1", 0), RuntimeServer) as server:
        server.requests = 0
        server.resume = threading.Event()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        extension = prepare_extension(profile, server)
        context = playwright.chromium.launch_persistent_context(
            profile, executable_path=shutil.which("chromium") or playwright.chromium.executable_path,
            headless=True, locale="zh-CN", env=dict(os.environ, LANG="zh_CN.UTF-8", LANGUAGE="zh_CN"),
            args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}", "--lang=zh-CN"],
        )
        try:
            if not context.service_workers:
                context.wait_for_event("serviceworker")
            manager = context.new_page()
            manager = check_manager(context, manager, server)
            print("PASS: language manager and storage", flush=True)
            check_prompt(context, manager, server)
            print(f"PASS: in-page install prompt. Screenshots: {SHOT_DIR}")
            check_extension_refresh(context)
            print("PASS: stale debug tab and refresh notice")
        finally:
            server.resume.set()
            server.shutdown()
            context.close()


if __name__ == "__main__":
    run_test()
