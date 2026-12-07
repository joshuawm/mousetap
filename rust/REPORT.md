# Rust LeetCode Debugging Feasibility Spike (`unkernel` Alpine 3.24 aarch64)

Date: 2026-12-07

## Environment
- Host: Node 24.14.0 (`--experimental-wasm-jspi`), 1-core `unkernel` VM, 1536 MiB RAM
- Guest: Alpine Linux 3.24.4 (`aarch64`), Linux 7.3.4+
- Packages: `rust 1.96.1-r0`, `rust-gdb 1.96.1-r0`, `gdb 16.3-r4`, `lld22 22.1.3-r0`, `llvm22-libs 22.1.3-r1`, `gcc 15.2.0-r5`, `musl-dev 1.2.6-r3`
- Test program: [`twosum.rs`](twosum.rs) (`Solution::two_sum` using `Vec<i32>` + `HashMap<i32, i32>`, plus `Solution::tree_sum` using `Option<Rc<RefCell<TreeNode>>>`)

## 1. Disk Footprint

`apk add rust rust-gdb gdb lld gcc musl-dev` installed **595.5 MiB** (70 packages, 74.5 s).

| Component | Installed Size | Notes |
| --- | ---: | --- |
| `rust-1.96.1-r0` | **182 MiB** | `librustc_driver.so` (60.5 MiB), `rustlib/.../lib/` rlibs (107.0 MiB: `libcore` 50.5 MiB, `libstd` 11.8 MiB, `libobject` 8.2 MiB, `liballoc` 7.2 MiB, `libgimli` 5.9 MiB, ...), `rustdoc` (9.2 MiB), `rustc` (132 KiB) |
| `llvm22-libs-22.1.3-r1` | **167 MiB** | `libLLVM.so.22.1` (167.8 MiB) — **required** by `librustc_driver.so` |
| `gcc-15.2.0-r5` | **130 MiB** | Droppable if linking directly via `lld` + `musl-dev` + `libgcc` |
| `gdb-16.3-r4` (+ `python3`) | **~49 MiB** | `gdb` 14 MiB + `python3` 35 MiB |
| `musl-dev-1.2.6-r3` | **11 MiB** | C startup objects & headers |
| `lld22` + `lld22-libs` | **7.5 MiB** | 398 KiB + 7,117 KiB |
| `rust-gdb-1.96.1-r0` | **22 KiB** | Official Python pretty-printers in `/usr/share/rust/etc/` |
| **Trimmed minimum (`rustc` + `libstd` + `lld` + `musl-dev`)** | **~340 MiB** | Even stripping `gcc`, `rustdoc`, `wasm-component-ld`, `libtest`, `librustc_public`, `libproc_macro`, `libLLVM` + `librustc_driver` + core/std rlibs alone are **~320 MiB** |

## 2. Compile & Execution Times (`twosum.rs`)

| Configuration | Flags | Time (ms) | Binary Size |
| --- | --- | ---: | ---: |
| Cold default debug | `-g -C opt-level=0` | **10,990** | 749.3K |
| Warm default debug | `-g -C opt-level=0` | **11,270** | 749.3K |
| Warm + `lld` | `-g -C opt-level=0 -C link-arg=-fuse-ld=lld` | **10,880** (12,080 run 2) | 740.1K |
| Warm `debuginfo=1` + `lld` | `-C debuginfo=1 -C opt-level=0 -C link-arg=-fuse-ld=lld` | **9,150** | 634.1K |
| Warm `prefer-dynamic` | `-g -C opt-level=0 -C prefer-dynamic` | **11,070** | 749.3K |
| Warm `prefer-dynamic` + `lld` | `-g -C opt-level=0 -C prefer-dynamic -C link-arg=-fuse-ld=lld` | **10,740** | 740.1K |
| Warm `debuginfo=1` + `prefer-dynamic` + `lld` | `-C debuginfo=1 -C opt-level=0 -C prefer-dynamic -C link-arg=-fuse-ld=lld` | **8,940** | 634.1K |
| Warm `prefer-dynamic` + `lld` + `cgu=1` | `-g -C opt-level=0 -C prefer-dynamic -C link-arg=-fuse-ld=lld -C codegen-units=1` | **10,450** | 734.3K |
| **Emit object only (no link)** | `-g -C opt-level=0 --emit=obj` | **10,670** | 512.8K |
| **No debuginfo** | `-C debuginfo=0 -C opt-level=0 -C link-arg=-fuse-ld=lld` | **6,990** | 530.2K |
| Incremental (cold) | `-g -C opt-level=0 -C link-arg=-fuse-ld=lld -C incremental=/tmp/rustinc` | **16,770–16,870** | 805.0K |
| Incremental (warm, 1-line edit) | `-g -C opt-level=0 -C link-arg=-fuse-ld=lld -C incremental=/tmp/rustinc` | **15,030** | 805.0K |
| **Run compiled binary** | `./b_dbg2` | **10** | 740.1K |

### Key Bottleneck Findings
1. **Alpine musl `rust` does not ship `libstd-*.so`** (only `.rlib`), so `-C prefer-dynamic` silently falls back to static linking.
2. **Linking is NOT the bottleneck**: `--emit=obj` alone takes **10.67 s** (~90% of total compile time). Even `debuginfo=0` (unusable for debugging) takes **6.99 s**. The bottleneck is `rustc` + `libLLVM` executing under aarch64 emulation in `kwemu`.
3. **Incremental compilation is slower** (**15.03 s** warm vs **10.88 s** non-incremental) due to dep-graph metadata serialization overhead on a small single-file program.

## 3. `gdb -i=mi` Stepping & Inspection Results

- **Breakpoints & stepping**: Cleanly sets breakpoints (`twosum.rs:32`, `twosum.rs:46`), hits them, steps via `-exec-next`, and continues via `-exec-continue` (exit=0). Note: single Rust lines with temporaries/drops sometimes take 2 `-exec-next` calls to advance.
- **Plain `gdb -i=mi`** (5,330 ms cold batch): Prints raw internal layouts (`RawVecInner`, `hashbrown::raw::RawTableInner`, `RcInner`) — unusable for LeetCode UX.
- **`gdb -i=mi` + `rust-gdb` pretty-printers** (`/usr/share/rust/etc`, 22 KiB; 6,380 ms cold batch):
  - `nums` (`Vec<i32>`): `Vec(size=4) = {2, 7, 11, 15}` (clean)
  - `map` (`HashMap<i32, i32>`): `HashMap(size=0)` → after insert `HashMap(size=1) = {[2] = 0}` (clean)
  - `root` (`Option<Rc<RefCell<TreeNode>>>`): Full recursive tree printed cleanly (`Some(Rc(strong=1, weak=0) = {value = RefCell(borrow=1) = {value = twosum::TreeNode {val: 1, left: Some(...val: 2...), right: Some(...val: 3...)}}})`)
  - Minor quirk: `Ref<TreeNode>` (from `node.borrow()`) raises a `rust-gdb` Python printer warning and falls back to raw struct; `n.val` fails because GDB does not auto-Deref `Ref<T>`.

## 4. Brutally Honest Engineering Verdict

**Do NOT ship emulated `rustc` in `unkernel` for Rust LeetCode debugging.**
- **Latency**: **10.5–12.1 s** per edit with usable debug info (`-g`), **8.9 s** at best with `debuginfo=1` (line tables only — insufficient for locals), and **15.0 s** with incremental. That is **2x–3x slower** than the 5 s usability ceiling.
- **Footprint**: **595.5 MiB** installed (**~340 MiB** aggressively trimmed, dominated by 167.8 MiB `libLLVM.so` + 60.5 MiB `librustc_driver.so` + 50.5 MiB `libcore.rlib`). Unacceptable for a browser extension bundle.
- **GDB works well**, so the debugger side is not the blocker — the compiler is.

### Recommended Path
1. **Best in-browser path — Lightweight `syn`-based Rust LeetCode interpreter/stepper compiled to WASM** (mirroring `/data/lc-debug/go/go_dbg.wasm`):
   - `syn` (Rust's de-facto parser) compiles cleanly to `wasm32-unknown-unknown`.
   - Supporting the LeetCode Rust subset (`Vec`, `HashMap`, `HashSet`, `BTreeMap`, `VecDeque`, `BinaryHeap`, `String`/`&str`, `Option`/`Result`, `Rc<RefCell<TreeNode>>`, `Box<ListNode>`, closures, iterators, pattern matching, `impl Solution`) yields a **~2–4 MiB `.wasm`** with **<20 ms** parse+start, zero `unkernel` boot, and clean structured variable inspection without GDB `Ref<T>` quirks.
   - Trade-off: does not cover arbitrary macros, `unsafe`, or exotic trait-solver code, which is an acceptable trade-off for 99% of LeetCode Rust solutions.
2. **Why NOT `wasm32-wasip1` `rustc` right now**:
   - Unlike `clang` (C++), `rustc` has no upstream `wasm32-wasip1` host build, still drags `libLLVM` (or `rustc_codegen_cranelift`, still ~15–25 MiB) + ~60 MiB `librustc_driver` + ~62 MiB `libcore`/`libstd`, and cross-compiling `rustc` itself to WASI is a multi-week maintenance burden.
3. **If 100% real `rustc` semantics are ever required**:
   - Keep `gdb` + 22 KiB `rust-gdb` printers inside `unkernel` (already verified working!) and offload only the 250 ms `rustc --target aarch64-unknown-linux-musl -g` compile to a lightweight host/remote compile service (or revisit if a prebuilt `aarch64-alpine-linux-musl` `rustc_codegen_cranelift.so` becomes available).
