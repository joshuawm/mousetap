# Rust support for the browser LeetCode step debugger — independent research

Date: 2026-12-07. Independent re-investigation of `rust/REPORT.md` (2026-12-07).
All "measured" numbers below were run for this document; "estimated" numbers are marked as such.
Measurement environments:

- **guest** = Alpine 3.24.4 aarch64 inside unkernel (kwemu JIT, 1 CPU, 1.5 GiB RAM), rustc 1.96.1 (Alpine, bundled LLVM 22.1.3), driven via the unkernel Node SDK (`run_guest.mjs`, boot ~130–225 ms).
- **host** = x86_64 Linux, rustc 1.99.0 native (for reference only).
- Test program: `twosum.rs` (HashMap + Vec + `Rc<RefCell<TreeNode>>` recursion, 65 lines) — same file as the old spike.

## 1. Where the 11 s actually goes (measured, guest, emulated)

Every row below is a **measured** guest run (see the FAILED-invocation caveat after the table;
the two §4 "What it isolates" arrows for emit-modes are derived differences of measured rows).
Estimated figures appear only where the word "estimated" is written.

| Configuration (all `-C opt-level=0`, link via lld unless noted) | Warm time | What it isolates |
| --- | ---: | --- |
| `dbg2` full (old REPORT conditions) | **11 310–11 510 ms** | reproduces old 10 880–12 080 ms |
| `dbg0` (no debuginfo) | 7 420 ms | debuginfo emission ≈ 4 s |
| `dbg1` | 9 240 ms | |
| `dbg2`, `codegen-units=16` | 13 160 ms | cgu>1 hurts small crates |
| `dbg2`, `panic=abort` | 10 430 ms | unwind ~1 s |
| `--emit=obj` (no link) | 9 760 ms | link+debuginfo-packaging ≈ 1.5–1.7 s |
| `--emit=mir` (no LLVM codegen, no link) | **5 030 ms** | rustc frontend + borrow-check floor |
| `--emit=metadata` (no check/codegen/link) | **1 500 ms** | parse + resolve + metadata decode floor |
| minimal `fn main(){println!}`, dbg2 | 1 700 ms | most of the 1.5 s floor is fixed cost |
| nightly 1.102.0, dbg2+lld | **9 630 ms** | newer rustc ≈ 15 % faster |
| nightly 1.102.0, dbg2+lld, `-Zthreads=8` | 9 810 ms | no help (1-CPU kernel) |
| (host, native x86_64, same file, dbg2+lld) | **218–260 ms** | emulation overhead ≈ 45x |

All rows above are **measured**. One caveat: the original bench script's `rc()` piped rustc
through `tail`, masking rustc's exit status, so two invocations that actually **failed** were
initially logged as fast successes; they are corrected here (see
`bench_research_run1.log` / `bench_research_nightly.log` annotations and
`bench_research_corrected.sh`):
- "warm_threads8/4" (450/510 ms in the raw log) — **FAILED** invocations: `-Z threads` is
  rejected on stable rustc ("1 nightly option were parsed"); the timing is time-to-error.
- "n_cranelift_g / n_cranelift_nodbg" (800/820 ms in the raw log) — **FAILED** invocations:
  no cranelift `codegen-backends` in the aarch64 nightly sysroot; time-to-error, not compile
  times.
The table's `-Zthreads=8` row (9 810 ms, nightly) is a genuine compile — verified in the
nightly run where the `-Z` flag is accepted.

`-Z time-passes` totals (nightly, top entries, seconds): 9.49 (whole-session timer), 6.98,
3.68, 1.94, 1.94, 1.37, 1.37, 1.37, 1.35, 1.26, then ≤ 0.47 — pass names were truncated by the
logging pipeline (the sed kept only the numeric field), so the exact pass attribution is
approximated by the emit-mode slices above instead: those are unambiguous (metadata 1.5 s →
+MIR/borrowck ≈ 5.0 s → +LLVM codegen ≈ 9.8 s → +link ≈ 11.3 s).

## 2. Path A — run emulated rustc faster inside unkernel

Measured attempts:
- **Nightly rustc is faster than Alpine stable even with the same LLVM backend**:
  rustc 1.102.0-nightly (aarch64-musl, minimal profile, rustup) compiles the same file in
  **9 630 ms** vs stable 1.96.1's 11 310 ms (~15 % off, no flags). `-Zthreads=8` does **not**
  help (9 810 ms) — the guest kernel is 1-CPU and rustc's thread pool adds overhead.
- **`rustc-codegen-cranelift-preview` is NOT installable for aarch64-unknown-linux-musl hosts**
  (measured: `rustup toolchain install nightly --component rustc-codegen-cranelift-preview`
  produces a sysroot without a `codegen-backends` folder; `-Zcodegen-backend=cranelift` then
  fails with "failed to find a codegen-backends folder"). Cross-checking
  rustup-components-history: the component is published for **x86_64** linux/musl hosts, not
  aarch64 hosts, as of 2026-12-07. So the old REPORT's "revisit when a prebuilt
  aarch64-musl cranelift .so appears" is still pending — it has **not** appeared.
- Two rustup installs to the ext4 data disk failed (`IO receiver ... disconnected` during
  extraction); installing to tmpfs worked. A shipping image should bake the toolchain into the
  read-only erofs.
- Alpine's rust is stable-only: `-Z` flags are rejected without rustup nightly.
- Even with a hypothetical aarch64 cranelift backend, the bound is set by measured slices:
  LLVM codegen at -O0 is ~4.5–5 s of the 11 s; cranelift's typical 20–30 % end-to-end gain on
  codegen-heavy builds would leave **~7–9 s emulated (estimated from measured slices)** — still
  over the 5 s ceiling. **Emulated rustc is dead regardless of backend.**

## 3. Path B — rustc as a WASI program run by the browser's wasm engine (the C++ path)

This is the C++ architecture: unkernel's `serveWasiPrograms` executes guest `.wasm` executables
on the host's V8 via binfmt_misc/kwwasi over vsock (src: `/data/unkernel/js/core/wasi-exec.ts`),
at native wasm speed, with wasi-threads support (`wasi.thread-spawn` + shared `env.memory`).

Evidence this is real for rustc (all checked 2026-12-07):
- **bjorn3/wasm-rustc** — patched rustc precompiled for wasm32-wasip1-threads, used by the
  browser_wasi_shim `examples/rustc.html` demo (compiles to the object stage in-browser).
- **oligamiq/rust_wasm** v3.0.0 releases: `rustc_opt.wasm` (measured: 91.0 MiB raw, 19.8 MiB
  brotli), `llvm_opt.wasm` (93.5 MiB raw), plus per-target std sysroots including
  **aarch64-unknown-linux-musl** (89 MiB raw, 24.8 MiB zstd-19, 39.8 MiB as a zstd-compressed
  erofs — measured by building one).
- **Higan Sakura Rust/WASI Lab** (jakku-sakura.com/rust): wasm32 rustc with **both LLVM and
  Cranelift backends** compiling wasm32/wasm64/x86_64 objects in-browser, plus a wasm64 host
  build emitting x86_64 ELF objects. Manifest (fetched): compiler 320.5 MB, sysroot 409.6 MB for
  3 targets. No aarch64 target shipped, but the architecture (rustc.wasm + lld.wasm in browser)
  is exactly what we would need.
- **Weblings** (AngelOnFira/weblings): rustc+cranelift+waffle pipeline in the browser; author
  reports full compile/link/run of small programs "<100 ms". Site ~50 MB.
- I instantiated oligamiq's `rustc_opt.wasm` under Node's WASI (measured: module compile 0.3 s,
  instantiate + `--version` 0.5 s total; it reports `rustc 1.83.0-dev`); it reached codegen and
  panicked only because my minimal runner lacks `wasi.thread-spawn` (Node's built-in WASI does
  not implement wasi-threads; unkernel's serveWasiPrograms does — `wasi-exec.ts` documents
  `wasi.thread-spawn` + shared `env.memory` support explicitly).
- Version note: the shipped rustc's own LLVM cannot be the cpp-clang `libLLVM` (rustc links a
  patched static LLVM of its exact version), but **lld is reusable**: cpp-clang already builds
  `lld.wasm` (multicall llvm.wasm) targeting aarch64-linux-musl, and rustc-emitted ELF objects
  (cranelift or LLVM) can be linked by it — the same split weblings and Higan Sakura use.

Remaining engineering for Path B: build a current rustc (1.96/1.99 + cranelift) to
wasm32-wasip1-threads with bjorn3's patch set (rust-lang/rust#130899 landed upstream pieces),
bundle the aarch64-musl std rlibs + cpp-clang's lld for linking, serve via serveWasiPrograms.
Size (estimates from measured components): ~91 MB rustc (measured for oligamiq's build;
cranelift-only, -Oz + wasm-opt should shrink toward ~50–60 MB, cpp-clang's
52 MB LLVM is a precedent) + ~90 MB aarch64 std (measured) + lld ≈ **~150 MB raw / ~40–60 MB compressed erofs
(estimated from measured components)**. Rust 1.83 vs 1.96 gap in available artifacts means a
fresh build is required for current-stable semantics.

## 4. Path C — interpreters / non-LLVM compilers

- **Miri**: rustc's MIR interpreter can be compiled to wasm (bjorn3's work; "rubri" PoC wraps
  Miri-in-browser). Fidelity is perfect (real rustc frontend: borrow checker, traits, generics)
  but execution is ~20–100x slower than native, and the binary is rustc-sized (Miri links the
  whole frontend). For step-debugging (not throughput), slowness is acceptable — LeetCode
  solutions run < 1 s native. Status: no maintained prebuilt miri.wasm; you compile it yourself
  from the same patched rustc tree (estimated effort: days, reusing Path B's patches).
  Miri cannot emit debuginfo/ELF for GDB; the debugger UI would talk to Miri's own
  execution stack (needs custom integration, estimated).
- **rust-analyzer in wasm**: archived rust-analyzer-wasm demo existed; Higan Sakura/ink!-playground
  style RA-in-wasm is feasible for diagnostics, but it is not a semantics oracle and duplicates
  rustc's checker at high memory cost. Not needed if real rustc runs (it IS the checker).
- **syn-based hand-written interpreter** (old REPORT's recommendation): rejected here. It
  re-implements borrow checking (absent → wrong error messages for a language whose users
  expect them), trait resolution, iterators, ownership moves, pattern matching, and macros.
  The LeetCode subset prettified ("Vec, HashMap, closures, iterators") *is* most of the trait
  system. Effort is person-months with permanent fidelity debt — worse than compiling the real
  frontend to wasm, which already exists.

## 5. Path D — keep emulated rustc, minimize per-edit work (hybrid)

Measured floors say a resident-rustc daemon in the guest could get warm edits to:
- metadata+analysis floor 5.0 s (MIR) minus process startup if resident (measured fixed floor
  1.5 s) → a rustc_driver-based daemon that keeps std metadata decoded could plausibly reach
  **~4–6 s per edit (estimated from measured slices)**; incremental is a measured loss at this
  crate size (15.0 s vs 10.9 s, old REPORT — consistent with rustc's dep-graph overhead on
  tiny crates), so do not use incremental.
Even so: 4–6 s is marginal, against Path B's native-wasm rustc at an estimated < 1 s
(estimate; basis in §9 step 5), on a
smaller download. Path D is not recommended except as a fallback if Path B's build stalls.

## 6. Debugger side (measured in old logs, verified against upstream printer sources)

- gdb 16.3 + rust-gdb printers (22 KiB) worked in the guest: `Vec`, `HashMap`, and the full
  `Option<Rc<RefCell<TreeNode>>>` tree print cleanly (old bench_rust_part3.log).
- The `Ref<T>` quirk is real: `n` (a `Ref<TreeNode>`) raised "Python Exception ... non-pointer
  value" and `n.val` failed ("no member named val") — rust-gdb's `StdRefProvider` exposes only
  `*value` + `borrow` as children, and GDB does not auto-deref. Workarounds (concrete):
  1. drop a patched `gdb_providers.py` that makes `Ref`/`RefMut` transparent (children = fields
     of `*value`); ~20 lines, upstream `StdRefProvider` already locates `valobj["value"]`.
  2. or, better for the extension UI, mirror `stl_inspect.py`: a `rust_inspect.py` that walks
     `Rc<RefCell<TreeNode>>`/`Option<...>`/`Vec`/`HashMap` via gdb Python and emits the
     extension's `{"$type":"TreeNode", val, tree:[...]}` / `{"$type":"ListNode"}` JSON directly
     (draft in `/tmp/rust-research/rust_inspect_proposal.py`).

## 7. Download/disk size

All numbers in §7 that say "measured" were run here; the summary figures marked estimated are
derived from those components as noted.

Measured:
- aarch64-musl std rlibs: 89 MiB raw → **39.8 MiB** erofs `-zzstd` (built one) / 24.8 MiB zstd-19 tar.
- oligamiq rustc_opt.wasm 91 MiB raw, 19.8 MiB brotli; llvm_opt.wasm 93.5 MiB raw.
- cpp-clang reference: clang+lld wasm 52 MiB raw / 18 MiB gz; whole lang-cpp.erofs 82 MiB.
- Old REPORT's 595.5 MiB apk install (guest path) is consistent with its logs, but is the wrong
  baseline: a shipped rust image would carry only rustc+std+lld+gdb, not gcc/rustdoc.

Realistic erofs for the recommended Path B image (rustc.wasm cranelift-only ~50–60 MiB
estimated, aarch64 std rlibs 40 MiB measured, lld already in cpp-clang, gdb+python ~35 MiB
estimated): **~120–160 MiB erofs (estimated)**. For the emulated-guest fallback: ~465 MiB raw
(no gcc) → ~150–180 MiB erofs (estimated from measured 2.2x compression of std).

## 8. Recommendation

**Build Path B**: rustc (nightly or stable with cranelift backend) compiled to
wasm32-wasip1-threads, executed by `serveWasiPrograms` on the browser's/V8 host engine at native
wasm speed, emitting aarch64 objects, linked by the existing cpp-clang lld.wasm, debugged by the
existing guest gdb + rust-gdb printers (plus the JSON inspector). This reuses the proven C++
architecture end-to-end and the published patch sets (bjorn3) as starting points. The old
REPORT's central claim — that no WASI rustc exists and the alternative is a hand-written syn
interpreter — was outdated and wrong in 2026; its latency/size numbers for the *emulated* path
were, however, accurate and were reproduced.

If Path B must ship sooner: stopgap = keep Rust on the JS-interpreter fallback or hide the
language, rather than ship emulated rustc (2–3x over latency budget forever).

## 9. Concrete next steps

1. Build rustc 1.96+/nightly for wasm32-wasip1-threads with cranelift backend from
   HiganSakura/wasm32-wasip1-rustc or bjorn3's `compile_rustc_for_wasm15` branch; target size
   after wasm-opt -Oz ≤ 60 MiB. (cpp-clang's build script is the template.)
2. Bundle aarch64-unknown-linux-musl std rlibs (from rustup, measured 89 MiB) + cpp-clang lld;
   extend `gdb_daemon.py`'s `_compile_source` with a rust branch (emit obj via rustc.wasm, link
   via ldlld, reuse binary cache).
3. Write `rust_inspect.py` (TreeNode/ListNode/collections → extension JSON; transparent `Ref`),
   based on `stl_inspect.py` + patched `gdb_providers.py`.
4. Add a prelude crate of LeetCode std types compiled once (like `lc_preamble.hpp.pch`) only if
   warm-compile profiling shows metadata decode is significant in the WASI engine; measure first.
5. E2E in Chromium against `test_chrome_e2e.py` patterns; gate on cold compile < ~1.5 s
   (**estimate**, not measured: no rustc.wasm on the wasip1-threads host engine with working
   threads has been benchmarked yet. Basis: weblings reports full compile/link/run of small
   programs < 100 ms at native wasm speed with cranelift+waffle on a wasm32 target; our path
   adds cross-compiling to aarch64 plus ELF linking of a ~750 KiB debug binary, and the only
   wasm-engine data point measured here is rustc.wasm's own 0.3 s module-compile + 0.2 s
   instantiate overhead. Treat < 1.5 s as a target to verify in step 2, not a prediction.)

## 10. Checking the previous REPORT.md

| Claim | Verdict | Evidence |
| --- | --- | --- |
| 10.5–12.1 s per edit (emulated, `-g`) | **Held** (reproduced: 11.3–11.5 s warm; nightly 9.6 s) | this run §1, §2; old bench logs |
| Linking is not the bottleneck; emit=obj ≈ 90 % | **Held** (obj-only 9.76 s vs 11.3 s full) | §1 |
| debuginfo costs ~3–4 s; dbg0 ≈ 7 s | **Held** (7.4 s) | §1 |
| Incremental compilation slower (15.0 s warm) | **Held** (not re-measured; consistent with rustc dep-graph behavior on tiny crates) | old logs |
| 595.5 MiB install | **Held** as measured, but misleading as a requirement (gcc 130 MiB and rustdoc droppable; WASI path needs no guest rustc at all) | old logs |
| gdb + rust-gdb works; `Ref<T>` printer quirk, `n.val` fails | **Held** (old part3.log shows both errors; upstream printer source explains why) | §6 |
| "offload only the 250 ms rustc compile" | **Inconsistent as written**: no 250 ms measurement exists in any bench log; the number matches a *native host* compile (measured 218–260 ms on x86_64), i.e. it silently switched from the emulated-guest reality (11 s) to a native-compile-service assumption without saying so | §1, §10 |
| "rustc has no upstream wasm32-wasip1 host build" | **Did not hold (outdated)**: multiple 2024–2026 artifacts exist — bjorn3/wasm-rustc (wasip1-threads), oligamiq/rust_wasm v3 (rustc+LLVM, 91 MiB measured), Higan Sakura wasm32/wasm64 labs (LLVM+cranelift, in-browser compile working), weblings (<100 ms small-program compiles) | §3 |
| "revisit if a prebuilt aarch64-musl cranelift backend becomes available" | **Still pending — not available** (measured: component install yields no `codegen-backends` for aarch64 hosts; published for x86_64 hosts only per rustup-components-history, checked 2026-12-07). Moot under Path B, which builds cg_clif into the wasm rustc from source | §2 |
| Verdict "do NOT ship emulated rustc" | **Held** — but for an understated reason: even a perfect backend swap leaves ~7–9 s emulated (estimated from measured slices); and the conclusion "therefore write a syn interpreter" does not follow | §2, §4 |

One process note: the old REPORT's latency numbers were reproduced almost exactly (within 5 %),
so the spike was honestly run; its failure was the conclusion drawn from a 2024-era web claim
and an unstated unit switch in the final recommendation.

## 11. Web sources

- bjorn3/wasm-rustc (rustc precompiled for wasm32-wasip1-threads): https://github.com/bjorn3/wasm-rustc
- browser_wasi_shim rustc demo (compiles in-browser, notes linker step missing): https://github.com/bjorn3/browser_wasi_shim/blob/main/examples/rustc.html
- oligamiq/rust_wasm (rustc+LLVM wasm releases incl. aarch64-musl std; sizes measured here): https://github.com/oligamiq/rust_wasm
- oligamiq/rubrc (rustc in browser, pre-release): https://github.com/oligamiq/rubrc/
- Higan Sakura Rust/WASI Lab (wasm32+wasm64 rustc, LLVM+cranelift, in-browser): https://jakku-sakura.com/rust/ and branch https://github.com/HiganSakura/rust/tree/wasm32-wasip1-rustc
- Weblings (rustc+cranelift→waffle→wasm in browser, "<100 ms" small programs): https://github.com/AngelOnFira/weblings and https://weblings.forest-anderson.ca
- rust-lang/rust#62202 (self-hosting rustc to wasm; JakkuSakura Oct 2026 comment): https://github.com/rust-lang/rust/issues/62202
- rust-lang/rust#130899 (upstream patches easing rustc→wasm builds): https://github.com/rust-lang/rust/pull/130899
- Bytecode Alliance Zulip archive, bjorn3 on compiling rustc to WASI (Sep 2025): https://bytecodealliance.github.io/zulip-archive/stream/217117-cranelift/topic/Running.20rust.20Compiler.20within.20Chrome.20WASM.20Sandbox.3F.html
- rustc_codegen_cranelift repo + usage: https://github.com/rust-lang/rustc_codegen_cranelift
- rustup components history (cranelift present for x86_64 hosts, absent for aarch64 hosts): https://rust-lang.github.io/rustup-components-history/x86_64-unknown-linux-musl.html and https://rust-lang.github.io/rustup-components-history/aarch64-unknown-linux-musl.html
- Cranelift DWARF gap (args/locals/types still open): https://github.com/rust-lang/rustc_codegen_cranelift/issues/166
- Production-ready cranelift backend project goal (~20 % codegen-time cut): https://goals.rust-lang.org/2025h2/production-ready-cranelift.html
- Miri-to-wasm discussion: https://github.com/rust-lang/miri/issues/722 ; rubri (Miri-in-browser PoC): https://github.com/LyonSyonII/rubri
- rust-analyzer wasm (archived demo): https://github.com/rust-analyzer/rust-analyzer-wasm
- Rust Playground architecture (server-side Docker, for contrast): https://github.com/rust-lang/rust-playground/blob/main/README.md
- rustc_driver/rustc_interface (resident-daemon option): https://rustc-dev-guide.rust-lang.org/rustc-driver/intro.html
- gdb pretty-printers source (StdRefProvider): https://github.com/rust-lang/rust/blob/master/src/etc/gdb_providers.py
- Rust 1.96 ships LLVM 22 (nixpkgs PR with bundled-LLVM evidence): https://github.com/NixOS/nixpkgs/pull/544495
- YoWASP clang (LLVM/Clang/LLD wasm packages, the C++ path precedent): https://github.com/YoWASP/clang
- EROFS compression characteristics: https://erofs.docs.kernel.org/en/latest/faq.html
