# LeetCode Local Debugger — Chrome Extension (MV3 Side Panel)

A zero-build Chrome Extension (Manifest V3, Side Panel) for local, step-by-step LeetCode debugging with visual `TreeNode` (SVG) and `ListNode` (box-and-arrow) inspection.

## Supported languages

| Language | Runtime | Requirements |
|---|---|---|
| JavaScript | Native V8 via `chrome.debugger` (CDP) — `cdp_adapter.js`; falls back to the in-browser AST stepper (`js_stepper.js`, no eval, MV3 CSP-safe) | Required `"debugger"` permission |
| TypeScript | Same two engines after `ts_strip.js` erases types (line-preserving) | as above |

The JS engine selector ("JS Engine: Auto / Native (CDP) / Interpreter" in the
toolbar, shown for JS/TS) picks per session. Auto = Native when the debugger
permission is already granted, otherwise Interpreter. Native runs the solution
in a disposable `about:blank` tab (fallback: sandboxed extension page
`cdp_sandbox.html`) through `Debugger.setBreakpointByUrl` / `Debugger.paused` /
`evaluateOnCallFrame` — real V8 semantics (classes, async/await, callbacks),
~10x faster on hot loops than the interpreter.

| Go | Go WASM debugger (`vendor/go/go_dbg.wasm` + `wasm_exec.js`) | `scripts/sync_vendor.sh` |
| Python / Java / C++ / C | unkernel WASM Linux in the browser (`vendor/unkernel/web.js`) + guest daemons | `scripts/sync_vendor.sh` |

## Setup

### 1. Load the extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. **Load unpacked** → select `/data/lc-debug/extension`.

### 2. Populate `extension/vendor/` (required for Go / Python / Java / C++ / C)

`extension/vendor/` is gitignored. On a fresh clone only JavaScript and
TypeScript debugging work; everything else needs the vendored runtimes:

```sh
# from the repository root; UNKERNEL_DIR defaults to /data/unkernel
scripts/sync_vendor.sh                 # copies Go + all available unkernel runtime assets
scripts/sync_vendor.sh --build         # also (re)builds go/go_dbg.wasm via go/build.sh
UNKERNEL_DIR=/path/to/unkernel scripts/sync_vendor.sh
```

What it produces:

- `extension/vendor/go/` — `go_adapter.mjs`, `wasm_exec.js`, `go_dbg.wasm`
  (copied from `go/`; `go_dbg.wasm` is built by `go/build.sh` when it is
  missing or `--build` is passed).
- `extension/vendor/unkernel/` — `web.js` and `web-wasi-entry.js` plus the
  shared chunks rolldown emits (`load-*.js`, `net-tunnel-*.js`,
  `client-*.js`, `vk-host-*.js`, `vk-shader-*.js`). These are bundled from
  the unkernel checkout (`$UNKERNEL_DIR`, default `/data/unkernel`) with
  rolldown from its `node_modules`:
  `js/web.ts` → `web.js` and `js/web/web-wasi-entry.ts` →
  `web-wasi-entry.js` (the bundle's `./web-wasi-entry.ts` worker URL is
  rewritten to the shipped `.js` file). Upstream's `pnpm build` produces
  `dist/web.mjs`, but it requires a Zig/WASI kernel build first
  (`kernel/build.sh`), so the extension bundles `js/web.ts` directly —
  equivalent code, no kernel toolchain required. The script also copies
  `unkernel.wasm` from the unkernel checkout and any available
  `assets/*.erofs` images into this directory, making the unpacked extension
  self-contained. At runtime, bundled EROFS images are exposed through a
  temporary `blob:` URL so unkernel can perform the byte-range reads that
  `chrome-extension://` resources do not provide directly.

The Go adapter is imported lazily (`adapters.js` `loadGoAdapter()`): without
`vendor/`, JS/TS debugging still works and selecting Go shows an error
explaining to run `sync_vendor.sh` instead of failing the whole side panel.
The same applies to the unkernel SDK URL when Python/Java/C++ is selected.

### 3. Optional asset server

```sh
node assets/serve.mjs    # port 8765; serves unkernel.wasm, *.erofs, go_dbg.wasm
```

The default settings use assets bundled under `extension/vendor/`, so the
server is not required after `scripts/sync_vendor.sh` succeeds. Use it when
testing external asset URLs. `serve.mjs` sends the CORS/CORP/Range headers the
extension's COEP `require-corp` page requires.

### 4. Runtime settings

Click **⚙** in the side panel to set the unkernel SDK URL (default
`./vendor/unkernel/web.js`), distro URLs, kernel URL, optional Wisp proxy,
and the guest daemon paths. Settings persist in `localStorage`.

## Syncing from LeetCode

`content.js` reads the live Monaco buffer (via the injected
`page_bridge.js`), the problem's `metaData`/testcases via same-origin
`/graphql`, and the editor language. Language mapping is normalized to one
of `javascript`, `typescript`, `python`, `go`, `java`, `cpp`, `c` — matching
the `lang-select` options in `sidepanel.html`. DOM-scraped long files can be
partial (Monaco virtualization); use **Edit Code** to paste manually.

## TypeScript support

`ts_strip.js` erases TS types while preserving exact line numbers (stripped
spans are replaced with spaces, never deleted), so breakpoints and the
active-line highlight line up with the original source. Supported: class
field annotations (incl. `private`/`readonly`/`static`/`declare`/`?`/`!`/
index signatures), constructor parameter properties (assignments are emitted
at the start of the constructor body, after `super(...)` when present),
`enum`/`const enum` (rewritten to a JS object; numeric enums get explicit
indices), function overload signatures, `interface`/`type` (incl.
`export`), generics (incl. constraints/defaults and arrow-function
generics), `as const`/`satisfies`, non-null `!`, `declare`, `abstract`.
The generic-vs-comparison heuristic (`a < b >> c`) avoids silent
mis-stripping by refusing ambiguous cases rather than blanking them.

## Session lifecycle

Each Debug/Stop/language switch bumps a session generation token;
adapter events tagged with an older generation are dropped, so a slow
unkernel boot from a cancelled session cannot reset the UI mid-run.
Stop cancels a pending boot (the in-flight adapter is disposed), and the
Debug button is guarded against double-click booting two VMs.

## Tests

```sh
node extension/tests/ts_strip.test.mjs   # TS stripper: line counts, syntax, behavior
python3 test_chrome_e2e.py               # full Chromium E2E (JS/TS/Python/Go/Java/C++)
```

The standalone preview (`test_standalone.html` served over HTTP) exercises
the JS/TS stepper without loading the extension.

## Known limitations

- The TS stripper is a heuristic tokenizer, not a full TS parser. It does
  not support `namespace`/`module` code with runtime bodies, decorators, or
  `enum` members too dense to reflow (single-line enums whose member
  separators have no spare width fall back to shorthand members with
  undefined values). Reverse numeric enum mapping (`Color[5]`) is not
  emitted. Pathological one-line constructors cannot receive the parameter
  property assignments if no whitespace is available after `{`.
- Go debugging requires `vendor/go/go_dbg.wasm`; without it the adapter
  fails at start with a fetch error.
- Python/Java/C++/C require the unkernel images on the asset server; the
  kernel WASM must be built in the unkernel checkout (`kernel/build.sh`).
- Monaco DOM scraping can truncate very long files.
