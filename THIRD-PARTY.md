# Third-Party Software Notices

Mousetap's own source code is licensed under the **Apache License 2.0** (see [`LICENSE`](LICENSE)), except where individual source files carry an explicit SPDX header specifying another compatible license.

Built extension packages (`dist/store`, `dist/full`, `dist/dev`, and their `.zip` release archives) bundle third-party runtimes, compilers, debuggers, and guest filesystem images so debugging runs 100% locally in the browser. Each bundled component remains governed by its own license listed below.

---

## 1. Store Profile (`dist/store` — 7 languages)

Languages: JavaScript, TypeScript, Python, Java, Go, C, C++.

| Component | Bundled Artifact(s) | License | Upstream Source |
|---|---|---|---|
| **unkernel** (WASM Linux VM kernel & guest glue) | `vendor/unkernel/unkernel.wasm` | GPL-2.0-or-later | <https://github.com/pithings/unkernel> (fork commit `6b675efc356a1fa7c5f554baf438aceb93b0813c` on branch `feat/host-wasi-modules` at <https://github.com/joshuawm/unkernel>) |
| **unkernel JS/Web SDK** | `vendor/unkernel/web.js`, `web-*-entry.js`, chunk `.js` | MIT | <https://github.com/pithings/unkernel> (`LICENSE-MIT`) |
| **Linux kernel** (inside `unkernel.wasm`) | `vendor/unkernel/unkernel.wasm` | GPL-2.0 | <https://www.kernel.org> + `kernel/patches/linux` in unkernel (based on `linux-wasm`) |
| **BusyBox** (inside `unkernel.wasm` / guest rootfs) | `vendor/unkernel/unkernel.wasm`, `base-thin.erofs` | GPL-2.0 | <https://busybox.net> / Alpine `aports` (`main/busybox`) |
| **Alpine Linux base userspace & musl libc** | `base-thin.erofs`, `lang-*.erofs`, `snap-*.kwsnap.dr` | MIT / GPL-2.0 / various Alpine package licenses | <https://alpinelinux.org> / <https://gitlab.alpinelinux.org/alpine/aports> |
| **QuickJS-ng** (JS/TS WASM debugger runtime, Store profile) | `vendor/qjs/qjs_dbg.wasm` | MIT | <https://github.com/quickjs-ng/quickjs> + `js-qjs/quickjs-debug.patch` |
| **Go runtime & `wasm_exec.js`** | `vendor/go/go_dbg.wasm`, `vendor/go/wasm_exec.js` | BSD-3-Clause | <https://go.dev> (built with Go 1.24.4) |
| **Yaegi** (Go interpreter embedded in `go_dbg.wasm`) | `vendor/go/go_dbg.wasm` | Apache-2.0 | <https://github.com/traefik/yaegi> (`v0.16.3`) |
| **CPython (Python 3)** | `vendor/unkernel/base-thin.erofs`, `snap-python.kwsnap.dr` | PSF-2.0 | <https://www.python.org> / Alpine `python3` package |
| **OpenJDK 21** (trimmed JDK/JVM) | `vendor/unkernel/lang-java.erofs`, `snap-java.kwsnap.dr` | GPL-2.0 WITH Classpath-exception-2.0 | <https://openjdk.org> / Alpine `openjdk21-jdk` package |
| **LLVM / Clang / LLD** (host WASI compiler + Clang resource headers) | `vendor/unkernel/llvm.wasm.dr`, `lang-cpp.erofs` | Apache-2.0 WITH LLVM-exception | <https://github.com/llvm/llvm-project> (Clang 22, built with `wasi-sdk-25.0`; sha256 `cd5890c5…` in `runtime.lock.json`) |
| **uthash** (`uthash.h`, C hash table header) | `cpp-clang/uthash.h`, `lang-cpp.erofs` | BSD-1-Clause | <https://troydhanson.github.io/uthash/> (Copyright 2003–2026 Troy D. Hanson) |
| **GNU GDB** (C/C++ guest debugger) | `vendor/unkernel/lang-cpp.erofs`, `snap-cpp.kwsnap.dr` | GPL-3.0-or-later | <https://www.sourceware.org/gdb/> / Alpine `gdb` package |
| **GCC runtime libraries (`libstdc++`, `libgcc`, CRT, GDB pretty-printers)** | `vendor/unkernel/lang-cpp.erofs` | GPL-3.0-or-later WITH GCC-exception-3.1 | <https://gcc.gnu.org> / Alpine `libstdc++`, `libgcc`, `gcc` packages |
| **zlib** (Java/guest shared dependency) | `vendor/unkernel/lang-java.erofs` | Zlib | <https://zlib.net> / Alpine `zlib` package |

---

## 2. Additional Components in Full / Dev Profiles (`dist/full`, `dist/dev` — 18 languages)

The Store language overview and Full language manager use Devicon 2.17.0 language icons from <https://github.com/devicons/devicon> (MIT, see `languages/LICENSE`). The logos belong to their respective owners.

Full includes `qjs_dbg.wasm` as an alternative to Chrome V8. The following components are bundled in Dev and available on demand in Full:

| Component | Bundled Artifact(s) | License | Upstream Source |
|---|---|---|---|
| **Rust (`rustc` WASI compiler & stdlib)** | `vendor/unkernel/rustc.wasm.dr`, `lang-rust.erofs`, `snap-rust.kwsnap.dr` | MIT OR Apache-2.0 | <https://github.com/rust-lang/rust> / <https://github.com/oligamiq/rust_wasm> (`v3.0.0`, sha256 `7d6e1da4…` in `runtime.lock.json`) |
| **Swift (`swift-frontend` WASI compiler & runtime)** | `vendor/unkernel/swift-frontend.wasm.dr`, `lang-swift.erofs`, `snap-swift.kwsnap.dr` | Apache-2.0 (with Runtime Library Exception) | <https://github.com/swiftlang/swift> (Swift `6.3.3` AArch64 runtime & WASI frontend, sha256 `37c37a9b…` in `runtime.lock.json`) |
| **PHP 8.5** | `vendor/unkernel/lang-php.erofs`, `snap-php.kwsnap.dr` | PHP-3.01 | <https://www.php.net> / Alpine `php85` package |
| **Ruby** | `vendor/unkernel/lang-ruby.erofs`, `snap-ruby.kwsnap.dr` | BSD-2-Clause OR Ruby | <https://www.ruby-lang.org> / Alpine `ruby` package |
| **.NET 10 SDK / Runtime (C#)** | `vendor/unkernel/lang-csharp.erofs`, `snap-csharp.kwsnap.dr` | MIT | <https://github.com/dotnet/runtime> / Alpine `dotnet10-sdk` package |
| **Kotlin Compiler (`v2.1.20`)** | `vendor/unkernel/lang-kotlin.erofs`, `snap-kotlin.kwsnap.dr` | Apache-2.0 | <https://github.com/JetBrains/kotlin/releases/tag/v2.1.20> |
| **Scala Compiler & Library (`2.13.16`)** | `vendor/unkernel/lang-scala.erofs`, `snap-scala.kwsnap.dr` | Apache-2.0 | <https://github.com/scala/scala> (Maven Central `org/scala-lang` `2.13.16`) |
| **Dart SDK (`3.14` stable)** | `vendor/unkernel/lang-dart.erofs`, `snap-dart.kwsnap.dr` | BSD-3-Clause | <https://github.com/dart-lang/sdk> (`dartsdk-linux-arm64-release.zip`, Dart 3.14 stable channel) |
| **Erlang/OTP** | `vendor/unkernel/lang-beam.erofs`, `snap-erlang.kwsnap.dr` | Apache-2.0 | <https://github.com/erlang/otp> / Alpine `erlang` package |
| **Elixir** | `vendor/unkernel/lang-beam.erofs`, `snap-elixir.kwsnap.dr` | Apache-2.0 | <https://github.com/elixir-lang/elixir> / Alpine `elixir` package |
| **Racket Minimal (`9.3`)** | `vendor/unkernel/lang-racket.erofs`, `snap-racket.kwsnap.dr` | MIT OR Apache-2.0 | <https://download.racket-lang.org/releases/9.3/> / <https://github.com/racket/racket> |
| **GNU GDB & GCC runtime (Rust / Swift images)** | `lang-rust.erofs`, `lang-swift.erofs` | GPL-3.0-or-later / GPL-3.0-or-later WITH GCC-exception-3.1 | <https://www.sourceware.org/gdb/>, <https://gcc.gnu.org> |

Note: `unkernel`'s own `THIRD-PARTY.md` (in <https://github.com/pithings/unkernel>) also covers transitive components inside `unkernel.wasm` (Linux 7.3, BusyBox 1.37.0, musl, Emscripten runtime, etc.).

---

## 3. GPL Corresponding Source & Written Offer

Several bundled runtime artifacts contain software licensed under the **GNU General Public License** (including Linux kernel and BusyBox under GPL-2.0, unkernel under GPL-2.0-or-later, OpenJDK under GPL-2.0 with Classpath Exception, GNU GDB under GPL-3.0-or-later, and GCC runtime libraries under GPL-3.0-or-later with GCC Runtime Library Exception).

- **Corresponding Source Locations**:
  - **unkernel**: Built from commit `6b675efc356a1fa7c5f554baf438aceb93b0813c` (pinned in `runtime.lock.json`) on branch `feat/host-wasi-modules` at <https://github.com/joshuawm/unkernel> (forked from <https://github.com/pithings/unkernel>).
  - **Guest filesystem images & build scripts**: Reproducible build scripts for each `.erofs` image and `.kwsnap.dr` snapshot live in the Mousetap repository at <https://github.com/joshuawm/mousetap> (e.g. `assets/make_base_thin.mjs`, `cpp-clang/make_cpp_erofs.mjs`, `java/make_java_erofs.sh`, and per-language `make_*_erofs*` scripts).
  - **Alpine Linux packages** (GDB, OpenJDK, BusyBox, GCC runtime, etc.): Corresponding source packages are published by Alpine Linux at <https://gitlab.alpinelinux.org/alpine/aports> and the respective upstream repositories listed above.
- **Written Offer**:
  For at least three (3) years from the date of distribution of any Mousetap binary package, the Mousetap maintainers will provide a complete machine-readable copy of the corresponding source code for any GPL-licensed component distributed in that package upon request. To request corresponding source, open an issue at <https://github.com/joshuawm/mousetap/issues> specifying the Mousetap version and profile (`store` or `full`).
