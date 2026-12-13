# Chrome Web Store & Microsoft Edge Add-ons Submission Kit

Ready-to-paste copy, permission justifications, privacy answers, and reviewer notes for submitting **Mousetap (Store profile, v0.2.2)**.

---

## 1. Store Listing Copy

### English (`en`)
- **Name**: `Mousetap — Local LeetCode Debugger (Beta)`
- **Short Summary (≤ 132 chars)**:
  `Step-by-step local debugger inside LeetCode. Set breakpoints, step, inspect variables & watch expressions — 100% in your browser.`
- **Category**: `Developer Tools`
- **Detailed Description**:
  ```text
  Mousetap adds a native, 100% local step-by-step debugger directly inside leetcode.com and leetcode.cn — no remote compiler server and no copy-pasting into a local IDE.

  HOW IT WORKS
  1. Open any problem on leetcode.com or leetcode.cn.
  2. Click the editor gutter (left of the line numbers) to set breakpoints.
  3. Click "Debug" in the top toolbar (or open the bottom "Debug" tab and click "Start debugging").
  4. Step through your solution with Continue (F8), Step Over (F10), Step Into (F11), and Step Out (Shift+F11).

  KEY FEATURES
  - 7 Core Languages Included: JavaScript, TypeScript, Python, Java, Go, C, and C++.
  - Need more languages? The 18-language Full edition (adding Rust, Swift, C#, Kotlin, Scala, PHP, Ruby, Dart, Erlang, Elixir, and Racket) is available on GitHub Releases.
  - Native In-Page Experience: Seamlessly integrates with LeetCode's Monaco editor, light/dark themes, and bottom tab panel.
  - Inspect Everything: View local variables, changed-value highlights, call frames, watch expressions, stdout, return values, and crash snapshots.
  - 100% Local & Private: Your code runs entirely inside local WebAssembly runtimes bundled in the extension. Zero telemetry, zero external servers, and no `debugger` permission required.

  OPEN SOURCE
  Mousetap is open source (Apache-2.0): https://github.com/joshuawm/mousetap
  Bug reports & feature requests: https://github.com/joshuawm/mousetap/issues

  Note: Mousetap is an independent open-source project and is not affiliated with or endorsed by LeetCode.
  ```

### Simplified Chinese (`zh_CN`)
- **Name**: `猫步 Mousetap — 力扣本地单步调试器 (Beta)`
- **Short Summary**:
  `在力扣网页内直接打断点单步调试：查看变量、监视表达式与崩溃快照，支持 7 门主流语言，100% 浏览器本地运行。`
- **Detailed Description**:
  ```text
  猫步（Mousetap）直接在 leetcode.cn 与 leetcode.com 题目页面中提供 100% 本地单步调试能力，无需切换到本地 IDE，也不依赖任何远程编译服务器。

  使用方式
  1. 打开任意力扣题目页面；
  2. 点击代码编辑器行号左侧设置断点；
  3. 点击顶部「调试」按钮，或在底部「调试」面板中点击「开始调试」；
  4. 使用快捷键 F8（继续）、F10（单步跳过）、F11（单步进入）、Shift+F11（单步跳出）逐行排查代码。

  核心特性
  - 内置 7 门主流语言：JavaScript、TypeScript、Python、Java、Go、C、C++。
  - 需要更多语言？包含全部 18 门语言（额外支持 Rust、Swift、C#、Kotlin、Scala、PHP、Ruby、Dart、Erlang、Elixir、Racket）的完整 Full 版可在 GitHub Releases 下载。
  - 原生页面融合：贴合力扣明暗主题与底部面板布局，支持断点列表、变量检查、Watch 监视表达式、输出控制台与崩溃现场快照。
  - 100% 本地与隐私优先：所有代码均在扩展内置的本地 WebAssembly 运行时中执行，无遥测、不上传代码、不申请 debugger 权限。

  开源地址：https://github.com/joshuawm/mousetap
  问题反馈：https://github.com/joshuawm/mousetap/issues

  注：猫步为独立开源项目，与力扣（LeetCode）官方无隶属关系。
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
