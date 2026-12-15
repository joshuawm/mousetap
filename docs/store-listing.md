# Chrome Web Store & Microsoft Edge Add-ons Submission Kit

Ready-to-paste copy, permission justifications, privacy answers, and reviewer notes for submitting **Mousetap (Store profile, v0.2.4)**.

---

## 1. Store Listing Copy

### English (`en`)
- **Name**: `Mousetap – Local Debugger for LeetCode`
- **Short Summary (≤ 132 chars)**:
  `Debug LeetCode solutions in your browser. Set breakpoints, inspect variables, and visualize trees and linked lists as you step.`
- **Category**: `Developer Tools`
- **Detailed Description**:
  ```text
  Got a Wrong Answer? Pause your solution right on the LeetCode problem page and find the first step where the values differ from what you expected. No need to copy code into an IDE.

  Try it on Invert Binary Tree
  1. Open problem 226 on leetcode.com or leetcode.cn and write your solution.
  2. Click to the left of the line number where you swap the children. A red dot marks your breakpoint.
  3. Click Debug next to Run and Submit. When execution pauses, press F10 to step over the swap and watch the branches change.

  What you can inspect
  • See binary trees and linked lists as diagrams. Switch a 2D array to grid view to check individual cells.
  • Add an expression like target - nums[i] to Watch. Its value updates each time execution pauses.
  • Inspect local variables, try expressions while paused and read standard output in the Debug panel.
  • When the runtime reports an error location or captures local variables, inspect the highlighted line or snapshot.

  Use F8 to continue, F10 to step over, F11 to step into a function and Shift+F11 to step out. The toolbar works in both light and dark mode.

  Seven languages, no toolchain to install
  Python 3, C++, Java, JavaScript, TypeScript, Go and C are built in. The package is about 140 MB because it includes the runtimes and compilers. Python, C++, Java and C need a browser with WebAssembly JSPI support.

  How local debugging works
  Mousetap reads the code and test case on the problem page and requests problem details from LeetCode. It runs your solution in your browser without sending it to a remote compiler. The Store edition has no telemetry and does not request the browser's debugger permission.

  Mousetap is an independent open-source project, unaffiliated with LeetCode.
  Source code (Apache-2.0) https://github.com/joshuawm/mousetap
  Report an issue https://github.com/joshuawm/mousetap/issues
  ```

### Simplified Chinese (`zh_CN`)
- **Name**: `猫步 Mousetap - 力扣 LeetCode 本地调试器`
- **Short Summary**:
  `直接在力扣题目页打断点，逐行查看变量、二叉树和链表的变化。支持 Python、C++、Java 等 7 种语言，代码在浏览器本地运行。`
- **Detailed Description**:
  ```text
  刷题遇到「解答错误」，还在一行行加 print？

  用猫步（Mousetap）直接在力扣题目页打断点，逐行看变量从哪一步开始和预期不同。代码留在网页里，不用复制到本地 IDE。

  用第 226 题「翻转二叉树」试一试
  1. 打开 leetcode.cn 或 leetcode.com，写好解法。
  2. 找到交换左右子树的那一行，点一下行号左侧。出现红点就设好了断点。
  3. 点击「运行」「提交」旁的「调试」。暂停后按 F10，就能看到树上的两条分支交换位置。

  调试时能看到什么？
  • 遇到递归和指针问题，直接看二叉树和链表图。排查二维数组下标时，还能切换到网格视图。
  • 做「两数之和」时，把 target - nums[i] 加入「监视」，每次暂停都能看到当前要找的数。
  • 在「调试」面板查看局部变量和打印输出，暂停时还能输入表达式，立即查看结果。
  • 发生运行时错误时，猫步会根据运行环境提供的信息高亮出错行、显示捕获到的变量快照。

  可以用悬浮工具栏控制执行，也可以按 F8 继续、F10 单步跳过、F11 进入函数、Shift+F11 跳出函数。调试面板跟随力扣的明暗主题。

  内置 7 种语言，无需单独配置环境
  支持 Python 3、C++、Java、JavaScript、TypeScript、Go 和 C。安装包约 140 MB，包含本地运行时和编译器。调试 Python、C++、Java 和 C 需要浏览器支持 WebAssembly JSPI。

  本地调试时，代码会发到哪里？
  猫步读取当前编辑器的代码和测试用例，向力扣请求题目信息。调试代码在浏览器本地运行，猫步不会把它上传到远程编译器。商店版无遥测，不申请浏览器的 debugger 权限。

  猫步是独立开源项目，与力扣（LeetCode）官方无隶属关系。
  查看源码（Apache-2.0） https://github.com/joshuawm/mousetap
  反馈问题 https://github.com/joshuawm/mousetap/issues
  ```

---

## 2. Chrome Web Store Privacy & Permission Justifications

- **Single Purpose Description**:
  `Provides an in-page local step-by-step code debugger for problem pages on leetcode.com and leetcode.cn.`

- **Host Permission Justification (`https://leetcode.com/*`, `https://leetcode.cn/*`)**:
  `Injects the Debug toolbar button, bottom Debug panel, and Monaco editor gutter breakpoints on LeetCode problem pages, and reads the active problem's code, test cases, and metadata (via same-origin /graphql) so the user can debug their solution locally.`

- **`offscreen` Permission Justification**:
  `Hosts the bundled WebAssembly runtime for Python, Java, C and C++ in an offscreen document so the extension can execute and debug solutions locally.`

- **Remote Code**:
  `No, I am not using remote code.` (All JS, WASM modules, and guest disk images are bundled inside the extension package.)

- **Data Usage Certification**:
  - Compare the Store build's data handling with the privacy policy and the disclosures in each dashboard before certifying.
  - **Privacy Policy URL**: `https://github.com/joshuawm/mousetap/blob/main/PRIVACY.md` (or GitHub Pages URL once enabled).

---

## 3. Notes for Store Reviewers (Paste in "Notes for review")

```text
Mousetap is an open-source (Apache-2.0) local step-by-step debugger for LeetCode.
Source repository: https://github.com/joshuawm/mousetap

About the ~140 MB package size & bundled binaries:
- The extension requests problem details from LeetCode's same-origin /graphql endpoint. Compilation and execution use the following bundled runtimes in the browser.
  * vendor/qjs/qjs_dbg.wasm: QuickJS-ng WebAssembly debugger for JS/TS (no chrome.debugger permission, no unsafe-eval).
  * vendor/go/go_dbg.wasm: Go (Yaegi) WebAssembly debugger for Go.
  * vendor/unkernel/: unkernel WebAssembly Linux VM + trimmed Alpine/OpenJDK/Python/GDB EROFS images and LLVM WASI compiler for Python, Java, C, and C++.
- Bundled vendor/unkernel/*.js files are standard ESM bundles built with Rolldown from the open-source unkernel SDK.
- Full third-party license inventory and GPL corresponding-source offer are included in LICENSE and THIRD-PARTY.md at the root of the extension package.

How to test without signing in
1. Open https://leetcode.com/problems/two-sum/description/ and select JavaScript and Case 2 ([3,2,4], target 6).
2. Replace the editor contents with this solution.

function twoSum(nums, target) {
    const seen = new Map();
    for (let index = 0; index < nums.length; index++) {
        const need = target - nums[index];
        if (seen.has(need)) return [seen.get(need), index];
        seen.set(nums[index], index);
    }
    return [];
}

3. Click the gutter next to line 4 (const need). Click the extension's Debug button beside Run and Submit.
4. Inspect nums and target in the Debug panel. Press F10 to step to line 5, where need is 3.
5. Remove the breakpoint and press F8 to continue. The result is [1,2]. No submission is needed.
```

---

## 4. Visual Assets Checklist (Before Clicking Submit)

- [ ] **Store Icon**: `src/browser/icons/icon128.png` (128×128 PNG, already present)
- [ ] **Screenshots** — Use the five `1280×800` PNGs in [English](store-assets/en/) or [Simplified Chinese](store-assets/zh/) for the corresponding locale. Upload in filename order.
- [ ] **Small promo tile** — [440×280 PNG](store-assets/promo-440x280.png) for both languages.
- [ ] **Store package** — Run `npm run build` and `npm run verify:release`. Confirm the names and summaries in both `_locales` folders inside `dist/mousetap-store-0.2.4.zip` match the copy above before uploading to Chrome or Edge.

| Order | Screenshot | Capture |
| --- | --- | --- |
| 01 | [Breakpoints](store-assets/en/01-breakpoints-1280x800.png) · [断点](store-assets/zh/01-breakpoints-1280x800.png) | Python 3, Invert Binary Tree, paused before swapping the children of node 4. |
| 02 | [Data structures](store-assets/en/02-structures-1280x800.png) · [数据结构](store-assets/zh/02-structures-1280x800.png) | Before and after one step, plus linked list and grid views from Reverse Linked List and Rotate Image. |
| 03 | [Watch](store-assets/en/03-watch-1280x800.png) · [监视](store-assets/zh/03-watch-1280x800.png) | C++, Two Sum, Case 2. The first two iterations show `target - nums[i]` changing from 3 to 4. |
| 04 | [Crash snapshot](store-assets/en/04-snapshot-1280x800.png) · [出错快照](store-assets/zh/04-snapshot-1280x800.png) | JavaScript, Two Sum. Accessing `seen[need].index` fails while `seen` is empty. |
| 05 | [Languages](store-assets/en/05-languages-1280x800.png) · [本地调试](store-assets/zh/05-languages-1280x800.png) | Store language list and a Java breakpoint on Two Sum. |
