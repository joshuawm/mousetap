#!/usr/bin/env python3
"""E2E test of the CDP-backed native V8 JS/TS debug backend (CdpJsAdapter).

Loads a temp copy of the extension (/tmp/cdp-ext), verifies that its manifest
declares "debugger" in required "permissions", then drives the side panel UI at
chrome-extension://<id>/sidepanel.html?standalone=1.
"""
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright  # noqa: E402

ROOT = Path(__file__).resolve().parent
SHOT_DIR = Path(os.environ.get("LC_CDP_E2E_SHOTS") or ROOT / "test_cdp_shots")
SHOT_DIR.mkdir(parents=True, exist_ok=True)

TS_INVERT_TREE = """class Swapper {
    private count: number = 0;
    constructor(private readonly tag: string) {}
    swap(n: TreeNode): void { const t: TreeNode | null = n.left; n.left = n.right; n.right = t; this.count++; }
}
function invertTree(root: TreeNode | null): TreeNode | null {
    if (!root) return null;
    new Swapper("s").swap(root!);
    invertTree(root!.left);
    invertTree(root!.right);
    return root;
}
"""

JS_TOPK = """class Counter {
    constructor() { this.m = new Map(); }
    add(x) { this.m.set(x, (this.m.get(x) || 0) + 1); }
}
var topKFrequent = function(nums, k) {
    const c = new Counter();
    nums.forEach(x => c.add(x));
    const keys = [...c.m.keys()];
    keys.sort((a, b) => c.m.get(b) - c.m.get(a));
    return keys.slice(0, k);
};
"""
TOPK_META = '{"name":"topKFrequent","params":[{"name":"nums","type":"integer[]"},{"name":"k","type":"integer"}],"return":{"type":"integer[]"}}'

JS_ASYNC = """async function fetchX(x) { return x * 2; }
async function sumDoubled(nums) {
    let total = 0;
    for (let i = 0; i < nums.length; i++) {
        const d = await fetchX(nums[i]);
        total += d;
    }
    return total;
}
"""
ASYNC_META = '{"name":"sumDoubled","params":[{"name":"nums","type":"integer[]"}],"return":{"type":"integer"}}'

JS_INFINITE = """var topKFrequent = function(nums, k) {
    let n = 0;
    while (true) {
        n++;
    }
};
"""

JS_THROW = """function twoSum(nums, target) {
    const seen = {};
    for (let i = 0; i < nums.length; i++) {
        if (nums[i] < 0) { throw new Error("negative input"); }
        seen[nums[i]] = i;
    }
    return [];
}
"""

JS_LOOPER = """function sumLoop(n) {
    let s = 0;
    for (let i = 0; i < n; i++) {
        s += i;
    }
    return s;
}
"""
LOOPER_META = '{"name":"sumLoop","params":[{"name":"n","type":"integer"}],"return":{"type":"integer"}}'

EXT_SRC = Path(__file__).resolve().parent / "extension"
EXT_DST = Path("/tmp/cdp-ext")


def build_ext_copy() -> Path:
    """Copy extension/ to /tmp/cdp-ext and validate its CDP permission."""
    import json
    import shutil
    if EXT_DST.exists():
        shutil.rmtree(EXT_DST)
    shutil.copytree(EXT_SRC, EXT_DST, ignore=shutil.ignore_patterns("vendor", "tests", "__pycache__"))
    mpath = EXT_DST / "manifest.json"
    m = json.loads(mpath.read_text())
    if "debugger" not in m.get("permissions", []):
        raise AssertionError('manifest must declare "debugger" in required permissions')
    if "debugger" in m.get("optional_permissions", []):
        raise AssertionError('"debugger" must not be listed in optional_permissions')
    return EXT_DST


INVERT_TREE_META = '{"name":"invertTree","params":[{"name":"root","type":"TreeNode"}],"return":{"type":"TreeNode"}}'

TWOSUM_META = '{"name":"twoSum","params":[{"name":"nums","type":"integer[]"},{"name":"target","type":"integer"}],"return":{"type":"integer[]"}}'


def wait_paused_at(page, line, timeout=15000):
    try:
        page.wait_for_selector(f'#code-view .code-line.active-line[data-line="{line}"]', timeout=timeout)
    except Exception:
        status = page.locator("#status-msg").inner_text()
        raise AssertionError(f"never paused at line {line}; status={status!r}")


def main():
    ext_dir = build_ext_copy()
    print(f"[ext] temp extension with required debugger permission: {ext_dir}")

    console_errors = []
    with sync_playwright() as p:
        user_data_dir = tempfile.mkdtemp(prefix="lc-cdp-chrome-")
        ctx = p.chromium.launch_persistent_context(
            user_data_dir,
            executable_path="/usr/bin/chromium",
            headless=False,
            viewport={"width": 520, "height": 900},
            args=[
                f"--disable-extensions-except={ext_dir}",
                f"--load-extension={ext_dir}",
                "--no-sandbox",
                "--disable-gpu-sandbox",
            ],
        )
        try:
            sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=15000)
            ext_id = sw.url.split("/")[2]
            print(f"[chrome] extension ID: {ext_id}")

            page = ctx.new_page()
            page.on("console", lambda m: console_errors.append(f"[{m.type}] {m.text}") if m.type == "error" else None)
            page.on("pageerror", lambda e: console_errors.append(f"[pageerror] {e}"))
            page.goto(f"chrome-extension://{ext_id}/sidepanel.html?standalone=1&preset=twoSum", wait_until="domcontentloaded")
            page.wait_for_selector("#code-view .code-line")

            # Select Native (CDP) engine (test copy already has the permission,
            # so no dialog fires even though we are in a user-gesture handler).
            page.locator("#lang-select").select_option("javascript")
            page.locator("#js-engine-select").select_option("cdp")

            # ================= TEST 1: twoSum BP + stepOver + live BP removal + continue
            print("\n=== TEST 1: CDP twoSum ===")
            t0 = time.time()
            page.locator("#btn-debug").click()
            wait_paused_at(page, 5, timeout=20000)
            t_start = (time.time() - t0) * 1000
            print(f"[cdp] start->pause line 5 in {t_start:.0f} ms")
            badge = page.locator("#runtime-badge").inner_text()
            print(f"[cdp] runtime badge: {badge}")
            assert "Native CDP" in badge or "CDP" in badge, f"expected CDP badge, got: {badge}"
            vars_text = page.locator("#var-list").inner_text()
            print(f"[cdp] locals: {vars_text.replace(chr(10), ' ')}")
            assert "nums" in vars_text and "target" in vars_text
            page.screenshot(path=str(SHOT_DIR / "01_twoSum_paused.png"))

            # Regression: the runner's awaitPromise Runtime.evaluate remains
            # pending while paused. It must not inherit the normal 20s command
            # timeout, even when a user inspects variables before stepping.
            page.wait_for_timeout(21000)
            assert "Paused at" in page.locator("#status-msg").inner_text()

            # stepOver after >20s paused: line 5 -> line 6
            t0 = time.time()
            page.locator("#btn-step-over").click()
            wait_paused_at(page, 6, timeout=10000)
            t_step = (time.time() - t0) * 1000
            print(f"[cdp] stepOver 5->6 in {t_step:.1f} ms")

            # eval while paused
            page.locator('.tab-btn[data-tab="eval"]').click()
            page.locator("#eval-input").fill("target - x")
            page.locator('#eval-form button[type="submit"]').click()
            page.wait_for_selector("#eval-history .eval-item", timeout=5000)
            eval_text = page.locator("#eval-history").inner_text()
            print(f"[cdp] eval 'target - x': {eval_text.strip().splitlines()}")
            assert "7" in eval_text

            # live-remove BP on line 5 while paused, then continue -> finish
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.wait_for_selector("#result-banner", timeout=10000)
            res_text = page.locator("#result-banner").inner_text()
            print(f"[cdp] result: {res_text.splitlines()[0]}")
            assert "[0,1]" in res_text

            # ================= TEST 2: console.log captured
            print("\n=== TEST 2: console.log captured ===")
            console_out = page.locator("#console-output").inner_text()
            print(f"[cdp] console: {console_out.strip().splitlines()}")
            assert "checking 0: 2" in console_out, f"expected console.log output, got: {console_out!r}"

            # ================= TEST 3: invertTree TreeNode SVG in #var-list
            print("\n=== TEST 3: CDP invertTree (TreeNode SVG) ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(
                "function invertTree(root) {\n"
                "    if (!root) return null;\n"
                "    const left = invertTree(root.left);\n"
                "    const right = invertTree(root.right);\n"
                "    root.left = right;\n"
                "    root.right = left;\n"
                "    return root;\n"
                "}\n"
            )
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(INVERT_TREE_META)
            page.locator("#btn-save-settings").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[4,2,7,1,3,6,9]")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            page.locator("#btn-debug").click()
            wait_paused_at(page, 5, timeout=20000)
            svg_count = page.locator("#var-list svg").count()
            var_text = page.locator("#var-list").inner_text()
            print(f"[cdp] SVG count: {svg_count}, var text: {var_text.splitlines()[:2]}")
            assert svg_count >= 1, f"expected TreeNode SVG, got: {var_text}"
            page.screenshot(path=str(SHOT_DIR / "03_invertTree_svg.png"))
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()  # remove BP
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.wait_for_selector("#result-banner", timeout=10000)
            res_text = page.locator("#result-banner").inner_text()
            assert "[4,7,2,9,6,3,1]" in res_text, res_text
            print(f"[cdp] invertTree result: {res_text.splitlines()[0]}")

            # ================= TEST 4: class + forEach/sort callback BP inside callback
            print("\n=== TEST 4: CDP class + callbacks (topKFrequent) ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JS_TOPK)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(TOPK_META)
            page.locator("#btn-save-settings").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[1,1,1,2,2,3]\n2")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator('#code-view .code-line[data-line="3"] .gutter').click()  # BP inside add() callback path
            page.locator("#btn-debug").click()
            wait_paused_at(page, 3, timeout=20000)
            vars_text = page.locator("#var-list").inner_text()
            print(f"[cdp] paused in callback, locals: {vars_text.replace(chr(10), ' ')}")
            assert "x" in vars_text
            fn_name = page.locator("#status-msg").inner_text()
            print(f"[cdp] status: {fn_name}")
            page.locator('#code-view .code-line[data-line="3"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.wait_for_selector("#result-banner", timeout=10000)
            res_text = page.locator("#result-banner").inner_text()
            assert "[1,2]" in res_text, res_text
            print(f"[cdp] topKFrequent result: {res_text.splitlines()[0]}")

            # ================= TEST 5: async/await
            print("\n=== TEST 5: CDP async/await ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JS_ASYNC)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(ASYNC_META)
            page.locator("#btn-save-settings").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[1,2,3]")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            page.locator("#btn-debug").click()
            wait_paused_at(page, 5, timeout=20000)
            print("[cdp] paused inside async loop (line 5)")
            vars_text = page.locator("#var-list").inner_text()
            print(f"[cdp] async locals: {vars_text.replace(chr(10), ' ')}")
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.wait_for_selector("#result-banner", timeout=10000)
            res_text = page.locator("#result-banner").inner_text()
            assert "12" in res_text, res_text
            print(f"[cdp] async result: {res_text.splitlines()[0]}")

            # ================= TEST 6: TypeScript invertTree
            print("\n=== TEST 6: CDP TypeScript ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#lang-select").select_option("typescript")
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(TS_INVERT_TREE)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(INVERT_TREE_META)
            page.locator("#btn-save-settings").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[4,2,7,1,3,6,9]")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator('#code-view .code-line[data-line="4"] .gutter').click()
            page.locator("#btn-debug").click()
            wait_paused_at(page, 4, timeout=20000)
            svg_count = page.locator("#var-list svg").count()
            print(f"[cdp] TS paused line 4, SVG count: {svg_count}")
            assert svg_count >= 1
            page.screenshot(path=str(SHOT_DIR / "06_ts_paused.png"))
            page.locator('#code-view .code-line[data-line="4"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.wait_for_selector("#result-banner", timeout=10000)
            res_text = page.locator("#result-banner").inner_text()
            assert "[4,7,2,9,6,3,1]" in res_text, res_text
            print(f"[cdp] TS result: {res_text.splitlines()[0]}")

            # ================= TEST 7: runtime exception reports user line
            print("\n=== TEST 7: exception with user line number ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#lang-select").select_option("javascript")
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JS_THROW)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(TOPK_META)
            page.locator("#btn-save-settings").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[-1,2]\n0")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-debug").click()
            # Leftover BPs from earlier tests may pause first; clear line-5 BP
            # and continue until the run finishes with the exception.
            for _ in range(5):
                if page.locator('#code-view .code-line.active-line[data-line="5"]').count():
                    page.locator('#code-view .code-line[data-line="5"] .gutter').click()
                    page.locator("#btn-continue").click()
                    time.sleep(0.8)
                else:
                    break
            page.locator('.tab-btn[data-tab="console"]').click()
            deadline = time.time() + 15
            while time.time() < deadline:
                txt = page.locator("#result-banner").inner_text()
                if "line 4" in txt:
                    break
                time.sleep(0.3)
            res_text = page.locator("#result-banner").inner_text()
            print(f"[cdp] exception banner: {res_text.splitlines()[0]}")
            assert "line 4" in res_text, res_text

            # ================= TEST 8: infinite loop + Stop, then new run works
            print("\n=== TEST 8: infinite loop + Stop ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JS_INFINITE)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-debug").click()
            time.sleep(1.5)
            page.locator("#btn-stop").click()
            time.sleep(0.5)
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JS_TOPK)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(TOPK_META)
            page.locator("#btn-save-settings").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[1,1,1,2,2,3]\n2")
            page.locator("#btn-debug").click()
            deadline = time.time() + 15
            res_text = ""
            while time.time() < deadline:
                res_text = page.locator("#result-banner").inner_text()
                if "[1,2]" in res_text:
                    break
                time.sleep(0.3)
            assert "[1,2]" in res_text, res_text
            print(f"[cdp] after Stop: new run returned {res_text.splitlines()[0]}")

            # ================= TEST 9: 10^6 loop runtime (native V8)
            print("\n=== TEST 9: 10^6-iteration loop runtime ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JS_LOOPER)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(LOOPER_META)
            page.locator("#btn-save-settings").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("1000000")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-debug").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            t_loop0 = time.time()
            deadline = time.time() + 30
            res_text = ""
            while time.time() < deadline:
                res_text = page.locator("#result-banner").inner_text()
                if "499999500000" in res_text:
                    break
                time.sleep(0.2)
            t_loop = (time.time() - t_loop0) * 1000
            assert "499999500000" in res_text, res_text
            print(f"[cdp] 10^6 loop: {t_loop:.0f} ms, result {res_text.splitlines()[0]} (interpreter baseline ~2222 ms)")

            # ================= TEST 10: switch engine to Interpreter still works
            print("\n=== TEST 10: interpreter fallback ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#js-engine-select").select_option("interp")
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(TWOSUM_META)
            page.locator("#btn-save-settings").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[2,7,11,15]\n9")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(
                "function twoSum(nums, target) {\n"
                "    const seen = {};\n"
                "    for (let i = 0; i < nums.length; i++) {\n"
                "        const x = nums[i];\n"
                "        const need = target - x;\n"
                "        if (need in seen) {\n"
                "            return [seen[need], i];\n"
                "        }\n"
                "        seen[x] = i;\n"
                "    }\n"
                "    return [];\n"
                "}\n"
            )
            page.locator("#btn-toggle-edit").click()
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            page.locator("#btn-debug").click()
            wait_paused_at(page, 5, timeout=15000)
            print("[cdp->interp] interpreter paused at line 5")
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            deadline = time.time() + 15
            res_text = ""
            while time.time() < deadline:
                res_text = page.locator("#result-banner").inner_text()
                if "[0,1]" in res_text:
                    break
                time.sleep(0.3)
            assert "[0,1]" in res_text, res_text
            print(f"[cdp->interp] interpreter result: {res_text.splitlines()[0]}")

            # per-step latency summary (measured live): stepOver measured in TEST 1
            print(f"\n[summary] start->pause {t_start:.0f} ms; stepOver {t_step:.1f} ms")
            if console_errors:
                print("[warn] console errors:", console_errors)
                raise AssertionError(f"Console errors during E2E: {console_errors}")
            print(f"\n[shots] {SHOT_DIR}")
            print("ALL CDP E2E TESTS PASSED")
        finally:
            ctx.close()


if __name__ == "__main__":
    main()
