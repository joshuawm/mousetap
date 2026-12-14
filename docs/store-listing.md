# Chrome Web Store & Microsoft Edge Add-ons Submission Kit

Ready-to-paste copy, permission justifications, privacy answers, and reviewer notes for submitting **Mousetap (Store profile, v0.2.2)**.

---

## 1. Store Listing Copy

### English (`en`)
- **Name**: `Mousetap - Local Debugger & Visualizer for LeetCode` (pulled from `manifest.json` / `_locales/en/messages.json`)
- **Short Summary (≤ 132 chars)**:
  `Local step-debugger for LeetCode: real breakpoints, variables & tree/list visualizer for Python, C++, Java, JS/TS, Go & C.`
- **Category**: `Developer Tools`
- **Detailed Description**:
  ```text
  Debug your LeetCode solutions directly inside the browser with real breakpoints, step controls, and live data structure diagrams — 100% locally, with zero remote servers.

  HOW IT WORKS
  1. Open any problem on leetcode.com or leetcode.cn.
  2. Click the editor gutter (left of the line numbers) to set red breakpoints.
  3. Click "Debug" in the top toolbar and step through your code with Continue (F8), Step Over (F10), Step Into (F11), and Step Out (Shift+F11).

  SUPPORTED LANGUAGES (7 BUILT-IN)
  Python, C++, Java, JavaScript, TypeScript, Go, and C — all running locally inside your browser.

  WHAT YOU CAN INSPECT
  - Live Data Structure Visualizer: Automatically renders TreeNode as interactive binary tree diagrams, ListNode as linked lists (with cycle detection), and 2D arrays as grids.
  - Real IDE Controls: Breakpoints, call stack frames, live local variables with changed-value highlights, watch expressions, stdout, and ad-hoc expression evaluation while paused.
  - Crash Snapshots: When your code throws or crashes, Mousetap highlights the exact failing line and freezes local variables so you can see why without print-debugging.
  - Native Experience: Matches LeetCode's light and dark themes and bottom tab layout.

  100% LOCAL & PRIVATE
  Mousetap bundles local WebAssembly runtimes and compilers (~133 MB) directly inside the extension so your code executes entirely in your browser and never leaves your machine. Zero telemetry, zero external servers, and no `debugger` permission required.

  FAQ
  Q: Why is the extension ~133 MB?
  A: Because it bundles complete WebAssembly runtimes and compilers for Python, C++, Java, Go, C, JavaScript, and TypeScript directly inside the extension. That is how your code runs 100% locally without sending anything to a remote server.

  Q: How is this different from LeetCode's built-in Run button?
  A: LeetCode's Run button only shows final output/stdout after execution finishes. Mousetap lets you pause on any line with real breakpoints, step line-by-line (F8/F10/F11), inspect every variable and call frame live, and visualize trees and linked lists as they change.

  Q: Which languages are supported?
  A: Python, C++, Java, JavaScript, TypeScript, Go, and C are built into the Chrome Web Store / Edge Add-ons package out of the box.

  OPEN SOURCE
  Source code (Apache-2.0): https://github.com/joshuawm/mousetap
  Bug reports & feature requests: https://github.com/joshuawm/mousetap/issues

  Note: Mousetap is an independent open-source project and is not affiliated with or endorsed by LeetCode.
  ```

### Simplified Chinese (`zh_CN`)
- **Name**: `猫步 Mousetap - 力扣/LeetCode 本地调试与可视化` (pulled from `manifest.json` / `_locales/zh_CN/messages.json`)
- **Short Summary**:
  `在力扣网页内直接打断点单步调试：查看变量、监视表达式与树/链表可视化，支持 Python/C++/Java/JS/TS/Go/C，100% 本地运行。`
- **Detailed Description**:
  ```text
  猫步（Mousetap）直接在力扣（leetcode.cn）与 LeetCode（leetcode.com）题目页面内提供真正的本地单步调试与数据结构可视化，无需来回复制到本地 IDE，也不依赖任何远程编译服务器。

  三步开始调试
  1. 打开任意力扣（leetcode.cn / leetcode.com）题目页面；
  2. 点击代码编辑器行号左侧设置红色断点；
  3. 点击顶部「调试」按钮，使用 F8（继续）、F10（单步跳过）、F11（单步进入）、Shift+F11（单步跳出）逐行排查代码。

  内置支持 7 门主流语言
  Python、C++、Java、JavaScript、TypeScript、Go、C —— 全部开箱即用，100% 在浏览器本地运行。

  核心调试与可视化能力
  - 数据结构图形可视化：自动将 TreeNode 渲染为二叉树图形、ListNode 渲染为链表结构图（支持环检测）、二维数组渲染为网格视图。
  - IDE 级单步排查：支持真实断点、调用栈、局部变量变化高亮、Watch 监视表达式、标准输出与暂停时即时求值。
  - 崩溃现场快照：代码抛出异常或崩溃时，自动高亮出错行并冻结当前所有局部变量，告别反复 print 猜错。
  - 原生页面融合：自动适配力扣明暗主题与底部面板布局。

  100% 本地运行与隐私保护
  扩展内置完整的本地 WebAssembly 运行时与编译器（约 133 MB），你的代码完全在浏览器本地执行，永不上传任何外部服务器。无遥测、无账号绑定、不申请 debugger 权限。

  常见问题（FAQ）
  Q：为什么插件体积约 133 MB？
  A：因为插件内置了 Python、C++、Java、Go、C、JS/TS 的完整本地 WebAssembly 调试运行时与编译器，确保你的代码 100% 在本地运行、无需远程服务器。

  Q：和力扣自带的「运行」有什么区别？
  A：力扣自带的「运行」只能在执行结束后看到最终结果和打印输出；猫步支持真实断点暂停、F8/F10/F11 逐行单步、实时查看调用栈与局部变量，并实时可视化二叉树和链表结构。

  Q：支持哪些编程语言？
  A：商店版开箱内置 Python、C++、Java、JavaScript、TypeScript、Go、C 共 7 门主流刷题语言。

  开源地址：https://github.com/joshuawm/mousetap
  问题反馈：https://github.com/joshuawm/mousetap/issues

  注：猫步（Mousetap）为独立开源项目，与力扣（LeetCode）官方无隶属或背书关系。
  ```

---

## 2. Chrome Web Store Privacy & Permission Justifications

- **Single Purpose Description**:
  `Provides an in-page local step-by-step code debugger for problem pages on leetcode.com and leetcode.cn.`

- **Host Permission Justification (`https://leetcode.com/*`, `https://leetcode.cn/*`)**:
  `Injects the Debug toolbar button, bottom Debug panel, and Monaco editor gutter breakpoints on LeetCode problem pages, and reads the active problem's code, test cases, and metadata (via same-origin /graphql) so the user can debug their solution locally.`

- **`offscreen` Permission Justification**:
  `Required by Manifest V3 to host local WebAssembly runtimes (Python, Java, C, C++ via bundled unkernel WASM guests) in an offscreen document so all debugging runs 100% locally without any remote code execution.`

- **Remote Code**:
  `No, I am not using remote code.` (All JS, WASM modules, and guest disk images are bundled inside the extension package.)

- **Data Usage Certification**:
  - Check **None** for all user data collection categories.
  - Certify all 3 Limited Use disclosures.
  - **Privacy Policy URL**: `https://github.com/joshuawm/mousetap/blob/main/PRIVACY.md` (or GitHub Pages URL once enabled).

---

## 3. Notes for Store Reviewers (Paste in "Notes for review")

```text
Mousetap is an open-source (Apache-2.0) local step-by-step debugger for LeetCode.
Source repository: https://github.com/joshuawm/mousetap

About the ~140 MB package size & bundled binaries:
- All bundled binaries under vendor/ are local language runtimes so user code executes 100% offline in the browser with zero remote code:
  * vendor/qjs/qjs_dbg.wasm: QuickJS-ng WebAssembly debugger for JS/TS (no chrome.debugger permission, no unsafe-eval).
  * vendor/go/go_dbg.wasm: Go (Yaegi) WebAssembly debugger for Go.
  * vendor/unkernel/: unkernel WebAssembly Linux VM + trimmed Alpine/OpenJDK/Python/GDB EROFS images and LLVM WASI compiler for Python, Java, C, and C++.
- Bundled vendor/unkernel/*.js files are standard ESM bundles built with Rolldown from the open-source unkernel SDK (minified, not obfuscated).
- Full third-party license inventory and GPL corresponding-source offer are included in LICENSE and THIRD-PARTY.md at the root of the extension package.

How to test (no LeetCode login required):
1. Open https://leetcode.com/problems/two-sum/description/
2. Click the gutter next to line 4 in the code editor to set a red breakpoint.
3. Click the "Debug" button in the top toolbar (next to Run/Submit), or open the bottom "Debug" tab and click "Start debugging".
4. Execution pauses at line 4 with local variables and step controls visible.
```

---

## 4. Visual Assets Checklist (Before Clicking Submit)

- [ ] **Store Icon**: `src/browser/icons/icon128.png` (128×128 PNG, already present)
- [ ] **Screenshots**: 3–5 PNGs at `1280×800` (can be captured directly from `leetcode.com` and `leetcode.cn` using `test_live_e2e.py` — e.g. paused state with variables & watch, TreeNode/ListNode debug, crash snapshot, dark & light themes)
- [ ] **Small Promo Tile**: `440×280` PNG (required by Chrome Web Store)
- [ ] **Edge Add-ons**: Submit the exact same `dist/mousetap-store-0.2.2.zip` to Microsoft Edge Add-ons (accessible in mainland China without VPN for `leetcode.cn` users)
