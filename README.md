# Mousetap

An in-page debugger for LeetCode problems on leetcode.com and leetcode.cn.
Set a breakpoint in the Monaco gutter and click Debug. The extension reads
the live editor and requests problem metadata from the site's GraphQL endpoint.
Debugging runs locally without a compiler service.

## Build

Use Linux, Node 24 with native TypeScript stripping, npm, Git and `zip`.
The root package has no npm dependencies. Run `npm test` for core tests.

1. Place unkernel at `../unkernel` or set `UNKERNEL_DIR`. Check out the exact
   revision in `runtime.lock.json` (host WASI PR branch). Run
   `pnpm install --frozen-lockfile` in that checkout for its SDK bundler.
2. Obtain the matching binary set from the maintainer. There is no public
   mirror configured. `LC_ASSET_BASE` must point to a flat directory or HTTPS
   base containing the locked files, including `go_dbg.wasm`.
   `LC_ASSET_BASE=/path/to/assets npm run assets:fetch -- store` verifies
   each file before installing it. Omit `-- store` for all languages.
3. Run `npm run build` and `npm run verify:release`. Load `dist/store` as an
   unpacked extension. The ZIP has a root manifest.
4. For Full use `npm run build -- full` and `npm run verify:release -- full`.
   `npm run dev` emits `dist/dev` without packaging. Load only these build
   outputs in Chrome. All profiles share `src/browser`, `src/adapters`,
   `src/protocol` and `src/core`. Node tests live separately in `tests/`.

Store includes JavaScript, TypeScript, Go, Python, Java, C and C++.
Full also includes Rust, Swift, PHP, Ruby, C#, Kotlin, Scala, Dart, Erlang,
Elixir and Racket. Capabilities differ; see `src/core/registry.ts`.
The debugger permission controls a disposable V8 target for JS/TS.
Offscreen hosts other runtimes. Linux guests require a JSPI-capable browser.

## Verification

After building Store, install Python Playwright and its Chromium browser, then
run `xvfb-run -a npm run test:e2e` on Linux. This uses a mocked LeetCode page,
not a live account. For compiler tests run `node --experimental-wasm-jspi`
with `cpp-clang/verify_unified.mjs`, `rust/verify_rust.mjs` or `swift/verify_swift.mjs`.

See [architecture](docs/architecture.md) and [contributing](CONTRIBUTING.md).

Run `xvfb-run -a python3 audit_languages.py --deep` against `dist/full` for
breakpoints, stepping, locals, Watch, array/list/tree mutations and returns.
This also exercises recursive stepping in JavaScript and Python and nested
same-line Racket breakpoints. Use `--expand` separately to check all 96
indices and values in an array on runtimes advertising expansion. The report
distinguishes initial items from additional pages. Both modes accept
`--profile store` or explicit language names. They use a mock Monaco page.

Local ZIPs are development artifacts, not a claim of store approval or
permission to redistribute third-party assets.
