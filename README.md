<p align="center">
  <img src="src/browser/icons/icon128.png" width="112" height="112" alt="Mousetap icon" />
</p>

<h1 align="center">Mousetap</h1>

<p align="center">
  <strong>Local Debugger & Visualizer for LeetCode</strong><br />
  Debug directly inside <code>leetcode.com</code> and <code>leetcode.cn</code> — no remote compiler service required.
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

---

**Mousetap** (localized as **猫步** on `leetcode.cn`) is a Chrome Manifest V3 extension that turns LeetCode's Monaco editor into a local step-by-step debugger. Set breakpoints in the editor gutter, click **Debug**, and inspect variables, call stacks, watch expressions, and data structures right inside the problem page.

## Features

- **Native In-Page Workflow** — Injects a **Debug** button next to Run/Submit, a draggable floating debug toolbar, and a resizable bottom **Debug** panel (Shadow DOM isolated, with an explicit **Start debugging** button) that follows LeetCode SPA navigation.
- **Monaco Gutter Breakpoints & Stepping** — Click the gutter to toggle breakpoints and control execution with **Continue** (`F8`), **Step Over** (`F10`), **Step Into** (`F11`), **Step Out** (`Shift+F11`), **Restart**, and **Stop**.
- **Rich Data Structure Visualization** — Automatically renders `TreeNode` as interactive SVG trees, `ListNode` as linked-list diagrams (with cycle detection), and 2D arrays as grids, alongside changed-value highlighting and paginated expansion for large collections.
- **Watch, Console & Crash Snapshots** — Pin watch expressions that re-evaluate on every pause, view `stdout`, return/error banners, and evaluate ad-hoc expressions while paused. When code throws or crashes, Mousetap highlights the failing line and preserves local variables in a crash snapshot.
- **100% Local Execution** — Reads the live Monaco buffer and problem metadata (GraphQL with embedded-metadata fallback) and executes entirely inside the browser via four local backends:
  - **QuickJS-ng WASM Worker (Store and Full default for JS/TS)** — Runs in a Web Worker without attaching Chrome’s debugger.
  - **CDP Sandbox (optional in Full, default in Dev)** — Disposable V8 target via Chrome DevTools Protocol for JavaScript & TypeScript.
  - **Go WASM Worker** — In-browser Go debugger (`go_dbg.wasm`) running in a Web Worker.
  - **`unkernel` Linux Guests** — Snapshot-accelerated Wasm Linux runtimes in an Offscreen document, with host WASI compilers (`llvm`, `rustc`, `swift-frontend`) for compiled languages.

## Supported Languages

Mousetap builds in two release profiles — **Store** (7 core languages) and **Full** (all 18 languages). Capabilities are defined in [`src/core/registry.ts`](src/core/registry.ts).

| Language | Profile | Backend | Host WASI Modules | CallPlan | Expand | Warm Reuse |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: |
| JavaScript (`js`) | Store, Full | QuickJS-ng WASM / optional V8 (Full) | — | ✓ | ✓ | QuickJS ✓ / V8 — |
| TypeScript (`ts`) | Store, Full | QuickJS-ng WASM / optional V8 (Full) | — | ✓ | ✓ | QuickJS ✓ / V8 — |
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

> **Browser notes:** The **Store** profile does **not** request the `debugger` permission or an `unsafe-eval` sandbox (JS/TS run in a QuickJS-ng WASM Web Worker). In the **Full** and **Dev** profiles, the `debugger` permission attaches only to a disposable V8 sandbox target for JS/TS. Other runtimes run in an Offscreen document; `unkernel` Linux guests require a JSPI-capable Chromium browser.

Warm reuse keeps the runtime for up to five idle minutes in the same tab and problem after completion or a confirmed stop. Restart also reuses it. Java, Kotlin and Scala reuse the last compilation for unchanged source and create a fresh class loader for each run. Dart runs each test in a fresh isolate and reuses the last compilation when only input values or breakpoints change. Editing the code or changing a design problem's method sequence triggers recompilation.

Stopping during compilation skips execution and lets the compiler finish for up to 60 seconds. During execution, an unconfirmed stop discards the runtime after two seconds. Changing a C test case can require recompilation.

### Store Profile Cold-Start & Memory (Fresh Chromium Profile)

Measured on `dist/store` (v0.2.2) from clicking **Debug** to first breakpoint pause on `226. Invert Binary Tree`:

| Language | Backend | Cold Start | Warm Start | Peak Memory Delta (RSS) |
| :--- | :--- | :---: | :---: | :---: |
| JavaScript / TS | QuickJS-ng WASM | ~0.4 s | ~0.2 s | +213 MiB |
| Python | `unkernel` snapshot | ~0.7 s | ~0.4 s | +363 MiB |
| Go | Go WASM Worker | ~0.9 s | ~0.5 s | +322 MiB |
| Java | `unkernel` (OpenJDK 21) | ~3.5 s | ~3.2 s | +440 MiB |
| C++ / C | `unkernel` + WASI LLVM + GDB | ~4.6 s | ~2.8 s | +458 MiB |

## Project Structure

```text
src/
  browser/     # MV3 manifest, background/offscreen/content scripts, page bridge, UI & icons
  core/        # Language registry (registry.ts) and debug session state machine (session.ts)
  adapters/    # QuickJS-ng, CDP, unkernel, TS stripping, and package-disk adapters
  protocol/    # DVal value contract, CallPlan / problem_spec, and runtime helpers
scripts/       # Build, asset lock/fetch/verify, EROFS packaging, and snapshot builders
tests/         # Node unit tests (no npm dependencies)
docs/          # Architecture, runtime upgrade guide, and store listing assets
<lang>/        # Per-language debug daemons, harnesses, and image/toolchain build scripts
```

## Install (Prebuilt Releases)

Download a ready-to-install archive from [GitHub Releases](https://github.com/joshuawm/mousetap/releases):

- **`mousetap-store-<version>.zip`** (~140 MB, recommended): 7 core languages, zero `debugger` permission.
  Click the extension icon on any page to see the built-in languages and try Two Sum. On a LeetCode problem page, click **Debug** in the editor to start debugging.
- **`mousetap-full-<version>.zip`** (~30 MB): JavaScript, TypeScript and Python are built in. Install the other 15 languages on demand from the problem page or click the extension icon to manage language packs and choose Chrome V8 or QuickJS for JS/TS. Downloads come from GitHub Releases, are checked against the packaged SHA-256 hashes, and stay in local browser storage. C and C++ share one pack.

Unzip the archive, open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select the unzipped folder containing `manifest.json`.

## Build from Source

### Prerequisites

- Linux
- **Node.js >= 24** (uses native TypeScript type stripping; root package has no npm dependencies)
- `npm`, `git`, and `zip`

### Steps

1. **Check out `unkernel`** at `../unkernel` (or set `UNKERNEL_DIR`) from [`joshuawm/unkernel`](https://github.com/joshuawm/unkernel) (`feat/host-wasi-modules` branch) at the exact commit pinned in [`runtime.lock.json`](runtime.lock.json), then install its SDK bundler dependencies:
   ```bash
   git clone -b feat/host-wasi-modules https://github.com/joshuawm/unkernel.git ../unkernel
   cd ../unkernel && pnpm install --frozen-lockfile
   ```

2. **Fetch verified runtime assets** from the `runtime-assets-v<runtimeVersion>` GitHub release. `runtime.lock.json` pins the runtime version and SHA-256 digests independently of the extension version. Set `LC_ASSET_BASE=/path/to/assets` to use local files.
   ```bash
   # Store profile assets (7 languages)
   npm run assets:fetch -- store

   # Or all 18 languages
   npm run assets:fetch
   ```

3. **Build and verify**:
   ```bash
   # Store profile -> dist/store + dist/mousetap-store-<version>.zip
   npm run build
   npm run verify:release

   # Full profile -> dist/full + dist/mousetap-full-<version>.zip
   npm run build -- full
   npm run verify:release -- full

   # Unpacked dev build (no zip) -> dist/dev
   npm run dev
   ```

4. **Load in Chrome**: Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `dist/store`, `dist/full`, or `dist/dev`. Only load build outputs from `dist/`.

## Verification & Testing

- **Unit tests** (protocol, session, DVal, TS stripping, packaging):
  ```bash
  npm test
  ```

- **Browser E2E tests** (mocked LeetCode page, no live account required; requires Python Playwright + Chromium):
  ```bash
  xvfb-run -a npm run test:e2e
  ```

- **Live LeetCode E2E smoke test** (runs against live `leetcode.cn` and `leetcode.com` pages):
  ```bash
  xvfb-run -a npm run test:e2e:live
  ```

- **Multi-language deep audit** (breakpoints, stepping, locals, Watch, array/list/tree mutations, return values, JS/Python recursion, nested same-line Racket breakpoints):
  ```bash
  xvfb-run -a python3 audit_languages.py --deep
  xvfb-run -a python3 audit_languages.py --lifecycle
  xvfb-run -a python3 audit_languages.py --lifecycle --profile store
  ```
  `--lifecycle` checks restart, stop/start with changed input, breakpoint edits and edited code after completion. Selected fixtures also check run isolation and console output. Use `--expand` separately to verify paginated expansion across 96 array elements on runtimes advertising `expand`. These modes accept `--profile store` or explicit language names.

- **Host WASI compiler verifiers**:
  ```bash
  node --experimental-wasm-jspi cpp-clang/verify_unified.mjs
  node --experimental-wasm-jspi rust/verify_rust.mjs
  node --experimental-wasm-jspi swift/verify_swift.mjs
  ```

## Documentation

- [Architecture & Runtime Upgrades](docs/architecture.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Privacy Policy](PRIVACY.md)
- [Web Store & Edge Submission Kit](docs/store-listing.md)

## Acknowledgments

- **[unkernel](https://github.com/pithings/unkernel)** — Mousetap's in-browser Linux guest runtimes and snapshot-accelerated execution are built on top of `unkernel`. Special thanks to the upstream `unkernel` project and its contributors for making local, sandboxed Linux execution inside WebAssembly possible.

## License

Mousetap's source code is licensed under the [Apache License 2.0](LICENSE) (individual files with explicit SPDX headers retain their stated licenses).

Built extension packages bundle third-party runtimes, compilers, debuggers, and guest images; see [THIRD-PARTY.md](THIRD-PARTY.md) for the complete license inventory and GPL corresponding-source offer.
