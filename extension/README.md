# LeetCode Local Debugger — Chrome Extension (MV3 Side Panel)

A zero-build Chrome Extension (Manifest V3, Side Panel) for local, step-by-step LeetCode debugging with visual `TreeNode` (SVG) and `ListNode` (box-and-arrow) inspection.

## Features

- **LeetCode Page Sync (`content.js` + `page_bridge.js`)**:
  - Works on `https://leetcode.com/problems/*` and `https://leetcode.cn/problems/*`.
  - Fetches problem `metaData`, `exampleTestcaseList`, and starter snippets via same-origin `/graphql`.
  - Reads the live Monaco editor buffer via `window.monaco.editor.getModels()` (injected main-world bridge) with DOM scraping and manual paste fallbacks.
- **Unified JSON Debug Protocol (`adapters.js`)**:
  - Commands: `start` (`metaData`, `code`, `testCase`, `breakpoints`), `continue`, `stepOver`, `stepInto`, `stepOut`, `eval`, `quit`.
  - Events: `ready`, `stopped` (`line`, `function`, `locals`, `stdout`), `evalResult`, `exited` (`returnValue`, `stdout`, `error`), `error`.
  - **`BrowserJsAdapter` (`js_stepper.js`)**: Works immediately out-of-the-box with zero downloads and **zero `eval()` / `new Function()`** (100% MV3 CSP compliant).
  - **`UnkernelAdapter`**: Ready-to-wire browser `unkernel` adapter (`createKernel` + `vm.spawn("python3", ["-u", daemonPath], { pty: false })`) speaking the exact same line-delimited JSON protocol to `dbg_daemon.py` (Python) or `gdb_daemon.py` (C++).
- **Developer-Tool Side Panel UI (`sidepanel.html`, `sidepanel.css`, `sidepanel.js`)**:
  - Clickable line-number gutter for breakpoints and active-line highlight.
  - Keyboard shortcuts: `F8` (Continue), `F10` (Step Over), `F11` (Step Into), `Shift+F11` (Step Out).
  - **Variables**: Renders primitives, arrays, objects, inline **SVG binary tree diagrams** for `{"$type": "TreeNode", ...}`, and **linked-list box-and-arrow diagrams** for `{"$type": "ListNode", ...}`.
  - **Watch / Eval**: Evaluate expressions in the currently paused lexical frame.
  - **Test Case & Console**: Editable testcase input, live `stdout`, and structured return value / error display.

## Quick Test (Standalone Preview)

ES modules require HTTP rather than `file://`:

```sh
cd /data/lc-debug/extension
python3 -m http.server 8765
```

Open `http://localhost:8765/test_standalone.html` in Chrome (or any modern browser):
1. Switch between **1. Two Sum**, **226. Invert Binary Tree (SVG)**, and **206. Reverse Linked List**.
2. Click **▶ Debug** — execution pauses on the pre-set breakpoint (yellow highlight).
3. Inspect the **Variables** tab (including the live SVG binary tree for `root` / `left` / `right`), step with `F10`/`F11`/`Shift+F11`, or evaluate expressions in **Watch / Eval**.

## Load Unpacked in Chrome (MV3)

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select `/data/lc-debug/extension`.
4. Navigate to any problem on `https://leetcode.com/problems/...` (or `leetcode.cn`), click the extension icon to open the Side Panel, and click **↻ Sync LeetCode**.

## Wiring `unkernel` for Python & C++

1. Host the browser `unkernel` SDK (`web.js` + `unkernel.wasm`) and `alpine.erofs` (with `Cross-Origin-Resource-Policy: cross-origin` and CORS headers, plus HTTP Range support).
2. Click **⚙** in the Side Panel and configure:
   - **unkernel Browser SDK URL**: e.g. `http://localhost:8080/js/web.js`
   - **Alpine Distro URL**: e.g. `http://localhost:8080/distros/alpine.erofs`
   - **Python / C++ Daemon Path**: `/mnt/lc/dbg_daemon.py` or `/mnt/lc/gdb_daemon.py`
3. Switch Language to **Python (unkernel)** or **C++ (unkernel GDB)** and press **▶ Debug**.

## Chrome MV3 Caveats

- **COOP / COEP & `wasm-unsafe-eval`**: `manifest.json` sets `cross_origin_opener_policy: same-origin`, `cross_origin_embedder_policy: require-corp`, and `script-src 'self' 'wasm-unsafe-eval'` so `unkernel.wasm` (and SharedArrayBuffer / JSPI) can run in extension pages. Because of COEP `require-corp`, any cross-origin `alpine.erofs` or `web.js` server must send `Cross-Origin-Resource-Policy: cross-origin` + `Access-Control-Allow-Origin`.
- **No `eval` / `new Function` in MV3**: Extension pages forbid `'unsafe-eval'`. `BrowserJsAdapter` uses a pure-JS AST parser and async stepping interpreter (`js_stepper.js`) so JavaScript debugging works natively inside the Side Panel without CSP violations.
- **Monaco DOM virtualization**: `page_bridge.js` reads `window.monaco.editor.getModels()` in the page's main world. If LeetCode changes how Monaco is exposed, `content.js` falls back to visible `.view-line` DOM scraping and the user can always paste/edit directly via **Edit Code**.
