#!/usr/bin/env python3
"""End-to-end test of the Chrome Extension (MV3 Side Panel)
running Native CDP and real unkernel/Go runtimes in Chromium.
"""
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT_DIR = Path(__file__).resolve().parent
EXT_DIR = ROOT_DIR / "extension"
SERVE_JS = ROOT_DIR / "assets/serve.mjs"
SHOT_DIR = Path(os.environ.get("LC_E2E_SHOT_DIR") or tempfile.mkdtemp(prefix="lc-e2e-shots-"))
SHOT_DIR.mkdir(parents=True, exist_ok=True)

PY_INVERT_TREE = """class Solution:
    def invertTree(self, root):
        if not root:
            return None
        left = self.invertTree(root.left)
        right = self.invertTree(root.right)
        root.left, root.right = right, left
        return root
"""

GO_INVERT_TREE = """func invertTree(root *TreeNode) *TreeNode {
    if root == nil {
        return nil
    }
    root.Left, root.Right = invertTree(root.Right), invertTree(root.Left)
    return root
}
"""

JAVA_INVERT_TREE = """class Solution {
    public TreeNode invertTree(TreeNode root) {
        if (root == null) return null;
        TreeNode left = invertTree(root.left);
        TreeNode right = invertTree(root.right);
        root.left = right;
        root.right = left;
        return root;
    }
}
"""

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

JS_INFINITE = """var topKFrequent = function(nums, k) {
    let n = 0;
    while (true) {
        n++;
    }
};
"""

CPP_INVERT_TREE = """class Solution {
public:
    TreeNode* invertTree(TreeNode* root) {
        if (!root) return nullptr;
        TreeNode* left = invertTree(root->left);
        TreeNode* right = invertTree(root->right);
        root->left = right;
        root->right = left;
        return root;
    }
};
"""

C_TWO_SUM = """int* twoSum(int* nums, int numsSize, int target, int* returnSize) {
    int* result = malloc(2 * sizeof(int));
    for (int i = 0; i < numsSize; i++) {
        for (int j = i + 1; j < numsSize; j++) {
            int sum = nums[i] + nums[j];
            if (sum == target) {
                result[0] = i;
                result[1] = j;
                *returnSize = 2;
                return result;
            }
        }
    }
    *returnSize = 0;
    return result;
}
"""

RUST_INVERT_TREE = """use std::rc::Rc;
use std::cell::RefCell;
impl Solution {
    pub fn invert_tree(root: Option<Rc<RefCell<TreeNode>>>) -> Option<Rc<RefCell<TreeNode>>> {
        if let Some(node) = root.clone() {
            let left = Self::invert_tree(node.borrow_mut().left.take());
            let right = Self::invert_tree(node.borrow_mut().right.take());
            let mut n = node.borrow_mut();
            n.left = right;
            n.right = left;
        }
        root
    }
}
"""

INVERT_TREE_META = '{"name":"invertTree","params":[{"name":"root","type":"TreeNode"}],"return":{"type":"TreeNode"}}'
TWO_SUM_META = '{"name":"twoSum","params":[{"name":"nums","type":"integer[]"},{"name":"target","type":"integer"}],"return":{"type":"integer[]"}}'

def wait_for_server(url, timeout=10.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            req = urllib.request.Request(url, method="HEAD")
            with urllib.request.urlopen(req, timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.2)
    raise RuntimeError(f"Asset server did not start at {url}")

def main():
    srv = subprocess.Popen(
        ["node", str(SERVE_JS)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    user_data_dir = tempfile.mkdtemp(prefix="lc-dbg-chrome-")
    try:
        wait_for_server("http://127.0.0.1:8765/base-thin.erofs")
        print("[server] http://127.0.0.1:8765 ready (unkernel.wasm + base-thin.erofs)")

        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                user_data_dir,
                executable_path="/usr/bin/chromium",
                headless=False,
                viewport={"width": 480, "height": 860},
                args=[
                    f"--disable-extensions-except={EXT_DIR}",
                    f"--load-extension={EXT_DIR}",
                    "--no-sandbox",
                    "--disable-gpu-sandbox",
                ],
            )
            # Get extension ID from service worker
            sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=15000)
            ext_id = sw.url.split("/")[2]
            print(f"[chrome] Loaded extension ID: {ext_id}")

            page = ctx.new_page()
            console_errors = []
            page.on("console", lambda m: console_errors.append(f"[{m.type}] {m.text}") if m.type == "error" else None)
            page.on("pageerror", lambda e: console_errors.append(f"[pageerror] {e}"))

            # Open the real chrome-extension:// sidepanel.html with ?standalone=1&preset=invertTree
            page.goto(f"chrome-extension://{ext_id}/sidepanel.html?standalone=1&preset=invertTree", wait_until="domcontentloaded")
            page.wait_for_selector("#code-view .code-line")
            coi = page.evaluate("window.crossOriginIsolated")
            jspi = page.evaluate("typeof WebAssembly.Suspending")
            print(f"[chrome] crossOriginIsolated={coi}, WebAssembly.Suspending={jspi}")
            assert coi is True, "Expected crossOriginIsolated=true in MV3 extension page!"
            assert jspi == "function", "Expected JSPI support in Chromium!"

            # =========================================================
            # TEST 1: Native CDP JavaScript twoSum (default preloaded)
            # =========================================================
            print("\n=== TEST 1: Native CDP JavaScript twoSum ===")
            page.locator("#btn-debug").click()
            page.wait_for_selector('#code-view .code-line.active-line[data-line="5"]', timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "01_js_twosum.png"))
            js_vars = page.locator("#var-list").inner_text()
            print(f"[js] Stopped at line 5, locals={js_vars.replace(chr(10), ' ')}")
            assert "nums" in js_vars and "target" in js_vars
            # Step Over
            page.locator("#btn-step-over").click()
            page.wait_for_selector('#code-view .code-line.active-line[data-line="6"]', timeout=5000)
            # Live-remove breakpoint on line 5 while paused -> single Continue must finish!
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[0,1]", timeout=5000)
            res_text = page.locator("#result-banner").inner_text()
            print(f"[js] Result: {res_text}")
            assert "[0,1]" in res_text

            # =========================================================
            # TEST 2: REAL unkernel.wasm + base-thin.erofs Python invertTree!
            # =========================================================
            print("\n=== TEST 2: REAL unkernel WASM Linux + Python invertTree ===")
            # Set testcase input to invertTree's tree
            page.locator("#testcase-input").fill("[4,2,7,1,3,6,9]")
            page.locator('.tab-btn[data-tab="variables"]').click()
            # Switch language to Python
            page.locator("#lang-select").select_option("python")
            # Edit code to Python invertTree
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(PY_INVERT_TREE)
            page.locator("#btn-toggle-edit").click()
            # Ensure metaData is set for invertTree
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(INVERT_TREE_META)
            page.locator("#btn-save-settings").click()
            # Set breakpoint on line 7 (line 5 was already cleared in Test 1!)
            page.locator('#code-view .code-line[data-line="7"] .gutter').click()

            t0 = time.time()
            page.locator("#btn-debug").click()
            try:
                page.wait_for_selector('#code-view .code-line.active-line[data-line="7"]', timeout=45000)
            except Exception:
                print("[debug] status-msg:", page.locator("#status-msg").inner_text())
                print("[debug] console_errors:", console_errors)
                page.screenshot(path=str(SHOT_DIR / "02_python_error.png"))
                raise
            t_cold = (time.time() - t0) * 1000
            py_svg_count = page.locator("#var-list svg").count()
            var_text = page.locator("#var-list").inner_text()
            print(f"[python/unkernel] Cold boot + hit BP line 7 in {t_cold:.0f} ms! SVG count={py_svg_count}")
            assert py_svg_count >= 1, f"Expected TreeNode SVG in Python unkernel Variables! Got: {var_text}"
            page.screenshot(path=str(SHOT_DIR / "02_python_unkernel_stopped.png"))

            # Test Step Over inside real unkernel Python!
            t_step0 = time.time()
            page.locator("#btn-step-over").click()
            page.wait_for_selector('#code-view .code-line.active-line[data-line="8"]', timeout=10000)
            t_step = (time.time() - t_step0) * 1000
            print(f"[python/unkernel] stepOver line 7 -> 8 in {t_step:.1f} ms")

            # Test Eval 'root.val' in Watch/Eval tab!
            page.locator('.tab-btn[data-tab="eval"]').click()
            page.locator("#eval-input").fill("root.val")
            page.locator('#eval-form button[type="submit"]').click()
            expect(page.locator("#eval-history")).to_contain_text("root.val", timeout=5000)
            eval_text = page.locator("#eval-history").inner_text()
            print(f"[python/unkernel] Eval history: {eval_text.strip()}")

            # Live-remove breakpoint on line 7 while paused -> single Continue must finish all remaining 6 nodes!
            page.locator('#code-view .code-line[data-line="7"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[4,7,2,9,6,3,1]", timeout=10000)
            py_res = page.locator("#result-banner").inner_text()
            print(f"[python/unkernel] Result: {py_res}")
            assert "[4,7,2,9,6,3,1]" in py_res

            # Warm Run #2 in real Chromium unkernel!
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            t_warm0 = time.time()
            page.locator("#btn-debug").click()
            try:
                page.wait_for_selector('#code-view .code-line.active-line[data-line="5"]', timeout=10000)
            except Exception:
                print("[debug/warm] status-msg:", page.locator("#status-msg").inner_text())
                print("[debug/warm] bp-count:", page.locator("#bp-count").inner_text() if page.locator("#bp-count").count() else "?")
                print("[debug/warm] console:", page.locator("#console-output").inner_text()[-500:])
                print("[debug/warm] result:", page.locator("#result-banner").inner_text())
                print("[debug/warm] console_errors:", console_errors)
                page.screenshot(path=str(SHOT_DIR / "03_python_warm_error.png"))
                raise
            t_warm = (time.time() - t_warm0) * 1000
            print(f"[python/unkernel] WARM Run #2 hit BP line 5 in {t_warm:.1f} ms!")
            page.screenshot(path=str(SHOT_DIR / "03_python_unkernel_warm_tree.png"))
            page.locator("#btn-stop").click()

            # =========================================================
            # TEST 3: BrowserGo (Yaegi WASM) invertTree + SVG TreeNode
            # =========================================================
            print("\n=== TEST 3: BrowserGo (WASM) invertTree ===")
            page.locator("#lang-select").select_option("go")
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(GO_INVERT_TREE)
            page.locator("#btn-toggle-edit").click()
            # Clear leftover line 5 BP, set BP on line 6 (return root, after the canonical tuple assignment)
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            page.locator('#code-view .code-line[data-line="6"] .gutter').click()

            t_go0 = time.time()
            page.locator("#btn-debug").click()
            page.wait_for_selector('#code-view .code-line.active-line[data-line="6"]', timeout=15000)
            t_go = (time.time() - t_go0) * 1000
            go_svg = page.locator("#var-list svg").count()
            print(f"[go/wasm] Cold load + hit BP line 6 in {t_go:.0f} ms! SVG count={go_svg}")
            assert go_svg >= 1, "Expected TreeNode SVG in Go Variables!"
            # Live-remove BP line 6 -> single Continue finishes!
            page.locator('#code-view .code-line[data-line="6"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[4,7,2,9,6,3,1]", timeout=10000)
            print(f"[go/wasm] Result: {page.locator('#result-banner').inner_text().splitlines()[0]}")

            # =========================================================
            # TEST 4: REAL unkernel + lang-java.erofs Resident JVM!
            # =========================================================
            print("\n=== TEST 4: REAL unkernel + Java Resident JVM invertTree ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#lang-select").select_option("java")
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JAVA_INVERT_TREE)
            page.locator("#btn-toggle-edit").click()
            # Set BP on line 6 (root.left = right;)
            page.locator('#code-view .code-line[data-line="6"] .gutter').click()

            t_j0 = time.time()
            page.locator("#btn-debug").click()
            page.wait_for_selector('#code-view .code-line.active-line[data-line="6"]', timeout=90000)
            t_j = (time.time() - t_j0) * 1000
            java_svg = page.locator("#var-list svg").count()
            print(f"[java/unkernel] Cold boot JVM + compile + hit BP line 6 in {t_j:.0f} ms! SVG count={java_svg}")
            assert java_svg >= 1, "Expected TreeNode SVG in Java Variables!"
            # Live-remove BP line 6 -> single Continue finishes!
            page.locator('#code-view .code-line[data-line="6"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[4,7,2,9,6,3,1]", timeout=15000)
            print(f"[java/unkernel] Result: {page.locator('#result-banner').inner_text().splitlines()[0]}")

            # =========================================================
            # TEST 5: Native CDP TypeScript invertTree + SVG TreeNode
            # =========================================================
            print("\n=== TEST 5: Native CDP TypeScript invertTree ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#lang-select").select_option("typescript")
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(TS_INVERT_TREE)
            page.locator("#btn-toggle-edit").click()
            page.locator('#code-view .code-line[data-line="4"] .gutter').click()

            t_ts0 = time.time()
            page.locator("#btn-debug").click()
            page.wait_for_selector('#code-view .code-line.active-line[data-line="4"]', timeout=5000)
            t_ts = (time.time() - t_ts0) * 1000
            ts_svg = page.locator("#var-list svg").count()
            print(f"[ts/cdp] Hit BP line 4 (class method) in {t_ts:.1f} ms! SVG count={ts_svg}")
            assert ts_svg >= 1, "Expected TreeNode SVG in TypeScript Variables!"
            page.locator('#code-view .code-line[data-line="4"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[4,7,2,9,6,3,1]", timeout=5000)
            print(f"[ts/cdp] Result: {page.locator('#result-banner').inner_text().splitlines()[0]}")

            # =========================================================
            # TEST 6: REAL unkernel --wasi + llvm.wasm + GDB C++!
            # =========================================================
            print("\n=== TEST 6: REAL unkernel --wasi llvm.wasm + GDB C++ invertTree ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#lang-select").select_option("cpp")
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(CPP_INVERT_TREE)
            page.locator("#btn-toggle-edit").click()
            # Set BP on line 7 (root->left = right;)
            page.locator('#code-view .code-line[data-line="7"] .gutter').click()

            t_cpp0 = time.time()
            page.locator("#btn-debug").click()
            try:
                page.wait_for_selector('#code-view .code-line.active-line[data-line="7"]', timeout=90000)
            except Exception:
                print("[debug/cpp] status-msg:", page.locator("#status-msg").inner_text())
                print("[debug/cpp] console_errors:", console_errors)
                page.screenshot(path=str(SHOT_DIR / "06_cpp_error.png"))
                raise
            t_cpp = (time.time() - t_cpp0) * 1000
            cpp_svg = page.locator("#var-list svg").count()
            print(f"[cpp/unkernel+wasi] Cold boot + llvm.wasm compile + GDB hit BP line 7 in {t_cpp:.0f} ms! SVG count={cpp_svg}")
            assert cpp_svg >= 1, "Expected TreeNode SVG in C++ Variables!"
            page.screenshot(path=str(SHOT_DIR / "06_cpp_unkernel_stopped.png"))
            # Live-remove BP line 7 -> single Continue finishes!
            page.locator('#code-view .code-line[data-line="7"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[4,7,2,9,6,3,1]", timeout=15000)
            print(f"[cpp/unkernel+wasi] Result: {page.locator('#result-banner').inner_text().splitlines()[0]}")

            # =========================================================
            # TEST 6a: REAL C ABI + Clang + GDB Two Sum
            # =========================================================
            print("\n=== TEST 6a: REAL C11 ABI + unkernel Clang + GDB Two Sum ===")
            page.locator("#lang-select").select_option("c")
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[2,7,11,15]\n9")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(C_TWO_SUM)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(TWO_SUM_META)
            page.locator("#btn-save-settings").click()
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()

            t_c0 = time.time()
            page.locator("#btn-debug").click()
            try:
                page.wait_for_selector('#code-view .code-line.active-line[data-line="5"]', timeout=90000)
            except Exception:
                print("[debug/c] status-msg:", page.locator("#status-msg").inner_text())
                print("[debug/c] result:", page.locator("#result-banner").inner_text())
                print("[debug/c] console_errors:", console_errors)
                page.screenshot(path=str(SHOT_DIR / "06a_c_error.png"))
                raise
            t_c = (time.time() - t_c0) * 1000
            c_vars = page.locator("#var-list").inner_text()
            print(f"[c/unkernel+wasi] C11 compile + GDB hit BP line 5 in {t_c:.0f} ms; locals={c_vars.replace(chr(10), ' ')}")
            assert "numsSize" in c_vars and "target" in c_vars and "i" in c_vars and "j" in c_vars
            assert "4" in c_vars and "9" in c_vars
            page.screenshot(path=str(SHOT_DIR / "06a_c_unkernel_stopped.png"))

            page.locator("#btn-step-over").click()
            page.wait_for_selector('#code-view .code-line.active-line[data-line="6"]', timeout=15000)
            c_vars_after_step = page.locator("#var-list").inner_text()
            assert "sum" in c_vars_after_step and "9" in c_vars_after_step
            page.locator('#code-view .code-line[data-line="5"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[0,1]", timeout=15000)
            print(f"[c/unkernel+wasi] Result: {page.locator('#result-banner').inner_text().splitlines()[0]}")

            # =========================================================
            # TEST 6b: REAL unkernel + rustc.wasm (WASI) + GDB Rust invertTree
            # =========================================================
            print("\n=== TEST 6b: REAL unkernel rustc.wasm + GDB Rust invertTree ===")
            page.locator("#lang-select").select_option("rust")
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[4,2,7,1,3,6,9]")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(RUST_INVERT_TREE)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(INVERT_TREE_META)
            page.locator("#btn-save-settings").click()
            # Set BP on line 9 (n.left = right;); C++ BP on line 7 was already cleared in TEST 6
            page.locator('#code-view .code-line[data-line="9"] .gutter').click()
            t_rs0 = time.time()
            page.locator("#btn-debug").click()
            try:
                page.wait_for_selector('#code-view .code-line.active-line[data-line="9"]', timeout=120000)
            except Exception:
                print("[debug/rust] status-msg:", page.locator("#status-msg").inner_text())
                print("[debug/rust] result:", page.locator("#result-banner").inner_text())
                print("[debug/rust] console_errors:", console_errors)
                page.screenshot(path=str(SHOT_DIR / "06b_rust_error.png"))
                raise
            t_rs = (time.time() - t_rs0) * 1000
            rs_vars = page.locator("#var-list").inner_text()
            rs_svg = page.locator("#var-list svg").count()
            print(f"[rust/unkernel+wasi] Cold boot + rustc.wasm compile + GDB hit BP line 9 in {t_rs:.0f} ms! SVG count={rs_svg}")
            assert "left" in rs_vars and "right" in rs_vars, f"Expected Rust locals, got: {rs_vars}"
            page.screenshot(path=str(SHOT_DIR / "06b_rust_unkernel_stopped.png"))
            page.locator('#code-view .code-line[data-line="9"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[4,7,2,9,6,3,1]", timeout=30000)
            print(f"[rust/unkernel+wasi] Result: {page.locator('#result-banner').inner_text().splitlines()[0]}")
            page.locator('.tab-btn[data-tab="variables"]').click()

            # =========================================================
            # TEST 7: BrowserJS class + Array callbacks (forEach / sort comparator)
            # =========================================================
            print("\n=== TEST 7: BrowserJS class + callbacks topKFrequent ===")
            page.locator("#lang-select").select_option("javascript")
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JS_TOPK)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-settings").click()
            page.locator("#cfg-metadata").fill(TOPK_META)
            page.locator("#btn-save-settings").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            page.locator("#testcase-input").fill("[1,1,1,2,2,3]\n2")
            page.locator('.tab-btn[data-tab="variables"]').click()
            # BP on line 3 = class method body reached through the forEach callback
            page.locator('#code-view .code-line[data-line="3"] .gutter').click()
            page.locator("#btn-debug").click()
            page.wait_for_selector('#code-view .code-line.active-line[data-line="3"]', timeout=5000)
            assert "x" in page.locator("#var-list").inner_text()
            page.locator('#code-view .code-line[data-line="3"] .gutter').click()
            page.locator("#btn-continue").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[1,2]", timeout=5000)
            print(f"[js/class+callbacks] Result: {page.locator('#result-banner').inner_text().splitlines()[0]}")

            # =========================================================
            # TEST 8: Stop interrupts an infinite loop, next run still works
            # =========================================================
            print("\n=== TEST 8: BrowserJS infinite loop + Stop ===")
            page.locator('.tab-btn[data-tab="variables"]').click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JS_INFINITE)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-debug").click()
            time.sleep(1.5)
            page.locator("#btn-stop").click()
            page.locator("#btn-toggle-edit").click()
            page.locator("#code-editor").fill(JS_TOPK)
            page.locator("#btn-toggle-edit").click()
            page.locator("#btn-debug").click()
            page.locator('.tab-btn[data-tab="console"]').click()
            expect(page.locator("#result-banner")).to_contain_text("[1,2]", timeout=5000)
            print("[js/stop] Infinite loop stopped; next run returned [1,2]")

            print(f"[shots] {SHOT_DIR}")
            if console_errors:
                print("[warn] Console errors:", console_errors)
                raise AssertionError(f"Console errors during E2E: {console_errors}")
            print("\nALL CHROMIUM E2E TESTS PASSED (JS CDP, TS CDP, Python, Go, Java, C, C++, Rust, JS class/callbacks, Stop)")
            ctx.close()
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=3)
        except Exception:
            srv.kill()

if __name__ == "__main__":
    main()
