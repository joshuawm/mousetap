<p align="center">
  <img src="src/browser/icons/icon128.png" width="112" height="112" alt="猫步 Mousetap 图标" />
</p>

<h1 align="center">猫步（Mousetap）</h1>

<p align="center">
  <strong>力扣本地调试与可视化工具</strong><br />
  直接在 <code>leetcode.com</code> 与 <code>leetcode.cn</code> 页面中设置断点并单步调试，无需任何远程编译服务器。
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

---

**猫步（Mousetap）** 是一个 Chrome Manifest V3 扩展，将力扣内置的 Monaco 编辑器升级为完整的本地单步调试环境。点击行号左侧即可打断点，点击 **调试**（英文站为 **Debug**）即可在题目页面内查看局部变量、调用栈、监视表达式、崩溃快照以及树/链表等数据结构可视化。

## 核心特性

- **原生页面内调试体验** — 在「运行 / 提交」旁注入 **调试** 按钮，提供可拖拽悬浮调试控制条与支持拖拽缩放的底部 **调试** 面板（Shadow DOM 隔离，空闲态提供显式 **开始调试** 按钮），并兼容力扣 SPA 页面切换与明暗主题。
- **Monaco 断点与单步控制** — 直接在行号栏切换断点，支持快捷键：**继续**（`F8`）、**单步跳过**（`F10`）、**单步进入**（`F11`）、**单步跳出**（`Shift+F11`）、**重新调试** 与 **停止**。
- **数据结构可视化** — 自动将 `TreeNode` 渲染为交互式 SVG 二叉树、`ListNode` 渲染为链表结构图（支持环检测）、二维数组渲染为网格表格；同时支持变量变化高亮与大集合分页展开。
- **监视表达式、控制台与崩溃快照** — 支持添加固定 **监视（Watch）** 表达式并在每次暂停时自动求值；**输出** 面板展示标准输出、返回值/错误横幅并支持即时求值；发生运行时异常或崩溃时自动高亮崩溃行并冻结局部变量快照。
- **100% 本地运行** — 读取当前 Monaco 编辑器内容与题目元数据（优先 GraphQL，支持页面内嵌元数据回退），完全在浏览器本地通过四种后端执行：
  - **QuickJS-ng WASM Worker（Store 和 Full 版 JS/TS 默认引擎）** — 在 Web Worker 中运行，无需附加 Chrome 调试器。
  - **CDP 沙箱（Full 版可选，Dev 版默认）** — 通过 Chrome DevTools Protocol 附加至独立可销毁的 V8 沙箱目标，运行 JavaScript 与 TypeScript。
  - **Go WASM Worker** — 在 Web Worker 中运行浏览器端 Go 调试器（`go_dbg.wasm`）。
  - **`unkernel` Linux 客户机** — 在 Offscreen 文档中运行基于快照加速的 Wasm Linux 运行时，并通过宿主 WASI 编译器（`llvm`、`rustc`、`swift-frontend`）支持编译型语言。

## 支持语言

猫步提供两种构建配置：**Store**（7 种核心语言）与 **Full**（全部 18 种语言）。各语言能力定义见 [`src/core/registry.ts`](src/core/registry.ts)。

| 语言 | 构建配置 | 调试后端 | Host WASI 模块 | CallPlan | 分页展开 | 热复用 |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: |
| JavaScript (`js`) | Store, Full | QuickJS-ng WASM / V8（Full 可选） | — | ✓ | ✓ | QuickJS ✓ / V8 — |
| TypeScript (`ts`) | Store, Full | QuickJS-ng WASM / V8（Full 可选） | — | ✓ | ✓ | QuickJS ✓ / V8 — |
| Go (`golang`) | Store, Full | Go WASM Worker | — | ✓ | ✓ | ✓ |
| Python (`python3`) | Store, Full | `unkernel` | — | ✓ | ✓ | ✓ |
| Java | Store, Full | `unkernel` | — | ✓ | ✓ | ✓ |
| C++ (`c++`) | Store, Full | `unkernel` + GDB | `llvm` | ✓ | ✓ | ✓ |
| C | Store, Full | `unkernel` + GDB | `llvm` | ✓ | ✓ | ✓ |
| Rust | Full | `unkernel` + GDB | `llvm`, `rustc` | ✓ | ✓ | ✓ |
| Swift | Full | `unkernel` + GDB | `llvm`, `swift-frontend` | ✓ | ✓ | ✓ |
| PHP | Full | `unkernel` | — | ✓ | ✓ | ✓ |
| Ruby | Full | `unkernel` | — | ✓ | ✓ | ✓ |
| C# (`c#`) | Full | `unkernel` (.NET) | — | ✓ | ✓ | ✓ |
| Kotlin | Full | `unkernel` (JVM) | — | ✓ | ✓ | ✓ |
| Scala | Full | `unkernel` (JVM) | — | ✓ | ✓ | ✓ |
| Dart | Full | `unkernel` (Dart VM) | — | ✓ | ✓ | ✓ |
| Erlang | Full | `unkernel` (BEAM) | — | ✓ | ✓ | ✓ |
| Elixir | Full | `unkernel` (BEAM) | — | ✓ | ✓ | ✓ |
| Racket | Full | `unkernel` | — | ✓ | ✓ | ✓ |

> **浏览器权限与环境说明**：**Store** 版**不申请** `debugger` 权限，也不使用 `unsafe-eval` 沙箱（JS/TS 运行在 QuickJS-ng WASM Web Worker 中）。在 **Full / Dev** 版中，`debugger` 权限仅用于控制 JS/TS 的独立可销毁 V8 沙箱目标；其余语言运行在 Offscreen 文档中，其中 `unkernel` Linux 客户机需要支持 JSPI 的 Chromium 浏览器。

支持热复用的语言在运行结束或确认停止后，会在同一标签页、同一道题中保留运行环境，空闲最长 5 分钟。「重新调试」也会复用这个环境。Java、Kotlin 和 Scala 在源码不变时复用上次的编译结果，每轮使用新的类加载器。Dart 每轮使用新的 isolate，只更换输入值或修改断点时会复用上次的编译结果。修改代码或改变设计题的方法调用顺序会触发重新编译。

编译中停止会跳过本轮执行，最多等 60 秒让编译完成。执行中停止若 2 秒内未获确认，下一轮会重新创建运行环境。更换 C 语言测试用例可能需要重新编译。

### Store 版冷启动与内存实测（全新 Chromium Profile）

基于 `dist/store`（v0.2.2）在 `226. 翻转二叉树` 上从点击「调试」到首次命中断点的实测数据：

| 语言 | 后端 | 首次冷启动 | 热复用启动 | 进程树内存增量（RSS） |
| :--- | :--- | :---: | :---: | :---: |
| JavaScript / TS | QuickJS-ng WASM | ~0.4 s | ~0.2 s | +213 MiB |
| Python | `unkernel` 快照 | ~0.7 s | ~0.4 s | +363 MiB |
| Go | Go WASM Worker | ~0.9 s | ~0.5 s | +322 MiB |
| Java | `unkernel` (OpenJDK 21) | ~3.5 s | ~3.2 s | +440 MiB |
| C++ / C | `unkernel` + WASI LLVM + GDB | ~4.6 s | ~2.8 s | +458 MiB |

## 目录结构

```text
src/
  browser/     # MV3 manifest、background/offscreen/content 脚本、page_bridge、调试 UI 与图标
  core/        # 语言注册表（registry.ts）与调试会话状态机（session.ts）
  adapters/    # QuickJS-ng、CDP、unkernel、TypeScript 剥离与磁盘镜像适配器
  protocol/    # DVal 数据协议、CallPlan / problem_spec 与运行时辅助模块
scripts/       # 构建、资产锁定/拉取/校验、EROFS 打包与快照生成脚本
tests/         # Node 单元测试（零 npm 依赖）
docs/          # 架构说明、运行时升级文档与商店上架素材
<lang>/        # 各语言调试守护进程、测试框架与镜像/工具链构建脚本
```

## 快速安装（预构建安装包）

直接前往 [GitHub Releases](https://github.com/joshuawm/mousetap/releases) 下载对应安装包：

- **`mousetap-store-<version>.zip`**（约 140 MB，推荐）：内置 7 门主流语言，不申请 `debugger` 权限。
  在任意页面点击扩展图标，都可以查看内置语言并打开「两数之和」。在力扣题目页，点击编辑器中的「调试」即可开始调试。
- **`mousetap-full-<version>.zip`**（约 30 MB）：内置 JavaScript、TypeScript 和 Python，其他 15 门语言可在题目页按需安装。点击扩展图标可管理语言包，或为 JS/TS 选择 Chrome V8 或 QuickJS。语言包从 GitHub Releases 下载，通过扩展内置的 SHA-256 校验后保存在浏览器本地。C 和 C++ 共用一个语言包。

解压后打开 `chrome://extensions`（或 `edge://extensions`），开启**开发者模式**，点击**加载已解压的扩展程序**并选择包含 `manifest.json` 的目录即可。

## 从源码构建

### 环境要求

- Linux
- **Node.js >= 24**（使用原生 TypeScript 类型剥离；根包无 npm 依赖）
- `npm`、`git` 与 `zip`

### 构建步骤

1. **检出 `unkernel`**：从 [`joshuawm/unkernel`](https://github.com/joshuawm/unkernel)（`feat/host-wasi-modules` 分支）检出到 `../unkernel`（或通过 `UNKERNEL_DIR` 指定路径）并切换到 [`runtime.lock.json`](runtime.lock.json) 中锁定的提交，然后安装 SDK 打包依赖：
   ```bash
   git clone -b feat/host-wasi-modules https://github.com/joshuawm/unkernel.git ../unkernel
   cd ../unkernel && pnpm install --frozen-lockfile
   ```

2. **拉取并校验运行时资产**：默认从 `runtime-assets-v<runtimeVersion>` GitHub Release 下载。`runtime.lock.json` 独立锁定运行时版本和 SHA-256，与扩展版本无关。也可通过 `LC_ASSET_BASE=/path/to/assets` 指定本地目录。
   ```bash
   # 拉取 Store 配置资产（7 种语言）
   npm run assets:fetch -- store

   # 或拉取全部 18 种语言资产
   npm run assets:fetch
   ```

3. **构建与校验**：
   ```bash
   # Store 配置 -> dist/store 及 dist/mousetap-store-<version>.zip
   npm run build
   npm run verify:release

   # Full 配置 -> dist/full 及 dist/mousetap-full-<version>.zip
   npm run build -- full
   npm run verify:release -- full

   # 开发构建（不打 zip）-> dist/dev
   npm run dev
   ```

4. **在 Chrome 中加载**：打开 `chrome://extensions`，开启**开发者模式**，点击**加载已解压的扩展程序**，选择 `dist/store`、`dist/full` 或 `dist/dev`（请仅加载 `dist/` 下的构建产物）。

## 测试与验证

- **单元测试**（协议、会话、DVal、TS 剥离、镜像打包）：
  ```bash
  npm test
  ```

- **浏览器 E2E 测试**（使用本地模拟的力扣页面，无需真实账号；需先安装 Python Playwright 与 Chromium）：
  ```bash
  xvfb-run -a npm run test:e2e
  ```

- **真实力扣页面 E2E 冒烟测试**（直连真实 `leetcode.cn` 与 `leetcode.com` 页面）：
  ```bash
  xvfb-run -a npm run test:e2e:live
  ```

- **多语言深度审计**（验证断点、单步、局部变量、Watch、数组/链表/树修改、返回值、JS/Python 递归以及 Racket 同行嵌套断点）：
  ```bash
  xvfb-run -a python3 audit_languages.py --deep
  xvfb-run -a python3 audit_languages.py --lifecycle
  xvfb-run -a python3 audit_languages.py --lifecycle --profile store
  ```
  `--lifecycle` 验证重新调试、停止后更换输入、暂停时修改断点，以及执行结束后修改代码再运行。部分用例还会检查跨轮状态隔离和控制台输出。使用 `--expand` 可单独测试支持分页展开的运行时对 96 元素数组的完整索引与值读取。以上模式均支持 `--profile store` 或指定语言名称。

- **Host WASI 编译器校验**：
  ```bash
  node --experimental-wasm-jspi cpp-clang/verify_unified.mjs
  node --experimental-wasm-jspi rust/verify_rust.mjs
  node --experimental-wasm-jspi swift/verify_swift.mjs
  ```

## 更多文档

- [架构设计与运行时升级指南（English）](docs/architecture.md)
- [贡献指南（English）](CONTRIBUTING.md)
- [隐私政策（中英双语）](PRIVACY.md)
- [Web Store 与 Edge 上架提审材料](docs/store-listing.md)

## 致谢

- **[unkernel](https://github.com/pithings/unkernel)** — 猫步（Mousetap）的浏览器内 Linux 客户机运行时与快照加速执行基于 `unkernel` 构建。衷心感谢上游 `unkernel` 项目及其贡献者，让浏览器内基于 WebAssembly 的本地沙箱 Linux 执行成为可能。

## 许可证

猫步（Mousetap）自身源代码采用 [Apache License 2.0](LICENSE) 许可（带有独立 SPDX 头的文件保留其声明的许可证）。

构建后的扩展包内置了第三方运行时、编译器、调试器与客户机镜像，完整的第三方许可证清单及 GPL 对应源码获取方式见 [THIRD-PARTY.md](THIRD-PARTY.md)。
