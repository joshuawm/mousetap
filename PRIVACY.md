# Privacy Policy — Mousetap (猫步)

*Last updated: December 15, 2026*

## Summary (TL;DR)

**Mousetap runs 100% locally inside your browser.** We do not collect, store, transmit, sell, or share any personal data, source code, problem history, or usage analytics.

---

## 1. Data We Access Locally

To provide step-by-step debugging inside `leetcode.com` and `leetcode.cn`, Mousetap reads the following data **strictly in memory inside your browser tab / extension worker**:

- **Editor source code & breakpoints** from the active LeetCode Monaco editor.
- **Problem metadata & test cases** from the active LeetCode problem page (via the page DOM and same-origin `https://leetcode.com/graphql` or `https://leetcode.cn/graphql` requests using your existing browser session).

This data is passed exclusively to local in-browser runtimes (Web Workers and an Offscreen Document bundled inside the extension) to compile, execute, and step through your code. **It never leaves your device.**

## 2. Data We Do NOT Collect

- No source code or test cases are sent to any Mousetap server or third-party compiler API.
- No telemetry, crash reporting, analytics, cookies, or tracking identifiers.
- No browsing history outside `leetcode.com` and `leetcode.cn`.
- No account credentials, email addresses, or personally identifiable information (PII).

## 3. Permissions Justification

- **Host permissions (`https://leetcode.com/*`, `https://leetcode.cn/*`)**: Required to inject the Debug button, bottom Debug panel, and Monaco editor gutter breakpoints, and to read the active problem's metadata and test cases on the same origin.
- **`offscreen`**: Required by Manifest V3 to host the local WebAssembly Linux runtime (`unkernel`) used to execute Python, Java, C, and C++ locally in the browser without any remote server.

- **Full edition only:** `github.com`, `objects.githubusercontent.com`, and `release-assets.githubusercontent.com` serve language packs when you request an installation or update. GitHub receives the requested file name and standard network metadata, not your code or test cases. `storage` and `unlimitedStorage` keep settings and verified packs on your device. `debugger` controls the isolated Chrome V8 target for JS/TS.

*(The Store edition does **not** request the `debugger` permission or `unsafe-eval`.)*

## 4. Open Source Verification

Mousetap is open source under the Apache License 2.0. You can audit the complete source code and build the extension yourself at:
<https://github.com/joshuawm/mousetap>

## 5. Contact

For privacy questions or requests, open an issue at:
<https://github.com/joshuawm/mousetap/issues>

---

# 隐私政策 — 猫步（Mousetap）

*最后更新：2026 年 12 月 15 日*

## 核心承诺

**猫步（Mousetap）100% 在你的浏览器本地运行。** 我们不收集、不存储、不传输、不出售也不共享任何个人数据、源代码、做题记录或使用统计。

## 1. 本地读取的数据

为了在 `leetcode.com` 与 `leetcode.cn` 页面内提供单步调试功能，扩展仅在你的浏览器内存中读取：

- 当前力扣 Monaco 编辑器中的代码与断点行号；
- 当前题目的元数据与测试用例（来自当前页面 DOM 及同源 `/graphql` 接口）。

上述数据仅传递给扩展内置的本地运行时（Web Worker 与 Offscreen 文档）用于本地执行与单步调试，**绝不会离开你的设备**。

## 2. 我们不收集任何数据

- 不向任何远程服务器或第三方编译接口上传代码或测试用例；
- 无埋点、无遥测、无广告、无追踪标识；
- 不读取其他网站的浏览记录；
- 不读取或保存账号密码及任何个人身份信息。

## 3. 权限说明

- **站点权限（`https://leetcode.com/*`、`https://leetcode.cn/*`）**：用于在题目页注入「调试」按钮、底部调试面板与行号断点，并读取当前题目元数据。
- **`offscreen` 权限**：Manifest V3 要求使用 Offscreen 文档承载本地 WebAssembly 运行时，以在浏览器本地执行 Python / Java / C / C++ 调试，无需任何远程服务器。
- **仅完整版**：安装或更新语言包时，扩展从 `github.com`、`objects.githubusercontent.com` 和 `release-assets.githubusercontent.com` 下载文件。GitHub 可见请求的文件名和常规网络信息，不会收到代码或测试用例。`storage` 和 `unlimitedStorage` 用于在本地保存设置和已校验的语言包，`debugger` 用于控制 JS/TS 的独立 Chrome V8 调试环境。

## 4. 开源可审计

本项目基于 Apache License 2.0 开源，完整源码可随时审计：<https://github.com/joshuawm/mousetap>。如有隐私相关问题，请通过 GitHub Issues 联系。
