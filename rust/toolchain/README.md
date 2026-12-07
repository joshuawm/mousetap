# Rust toolchain for the lc-debug guest (Path B: rustc as a WASI program)

This directory builds and ships `assets/lang-rust.erofs`: an Alpine aarch64
rootfs whose Rust compiler is a WASI program (`rustc.wasm`) executed on the
HOST wasm engine by unkernel's `serveWasiPrograms` (vsock port 1021, exactly
like `llvm.wasm` for C++). No emulated rustc runs in the guest.

## Components

| Path in image | What |
| --- | --- |
| `/usr/local/bin/rustc.wasm` | rustc 1.83.0-dev, LLVM backend (oligamiq/rust_wasm v3.0.0 `rustc_opt.wasm`, 91 MiB raw) |
| `/usr/local/bin/llvm.wasm` (+ `ld.lld`, `clang`, `clang++` symlinks) | multicall clang+lld from `cpp-clang/build-clang-wasm` (lld 22.1.8, AArch64 ELF) |
| `/opt/lc-debug/rust/sysroot` | aarch64-unknown-linux-musl std rlibs (panic=abort sysroot from the same release) + `self-contained/` musl CRT (`crt1.o`, `Scrt1.o`, `crti.o`, `crtn.o`, `libc.a`, `libunwind.a`, `libgcc_s.so.1`) |
| `/opt/lc-debug/rust/rust_alloc_shim_a64.o` | allocator/OOM shim rustc would otherwise generate at link time. ABI (Rust 1.83): `__rust_alloc(size, align)`, `__rust_dealloc(ptr, size, align)`, `__rust_alloc_zeroed(size, align)`, `__rust_realloc(ptr, old_size, align, new_size)` (align > 8: `aligned_alloc` + memcpy min(old,new) + free), `__rust_alloc_error_handler(size, align)` = abort (panic=abort sysroot), plus the `__rust_alloc_error_handler_should_panic` / `__rust_no_alloc_shim_is_unstable` constants. Exercise: Vec to 1e5, `format!` Strings, HashMap 1e4 inserts, formatted panic (image smoke test) |
| `/opt/lc-debug/rustc-wasi` | the compile driver (below) |
| `/opt/lc-debug/gdb_daemon.py` | resident daemon, spawned by the extension as `python3 -u /opt/lc-debug/gdb_daemon.py --lang rust` |
| `/opt/lc-debug/harness_rust.py`, `/opt/lc-debug/rust_inspect.py` | the daemon's Rust harness and gdb JSON inspector |
| `/usr/share/rust/etc/` | rust-gdb pretty printers: `gdb_lookup.py`, `gdb_providers.py`, `gdb_load_rust_pretty_printers.py` (Alpine `rust-gdb`) + `rust_types.py` (from rust 1.83.0 src/etc — Alpine's package omits it and `gdb_lookup.py` imports it) |
| `/usr/lib/gcc/aarch64-alpine-linux-musl/<v>/libgcc.a` | static libgcc, kept from the `gcc` apk like lang-cpp does |

## Interface for gdb_daemon (guest shell command)

    /opt/lc-debug/rustc-wasi <src.rs> -o <exe> [extra rustc flags...]

- Compiles `<src.rs>` with `-C opt-level=0 -g -C panic=abort` for
  `aarch64-unknown-linux-musl`, emits an ELF object, then links a PIE with
  `ld.lld` + musl CRT + std rlibs + libgcc.
- Compiler/linker diagnostics go to **stderr**; exit status is 0 only when
  `<exe>` was produced. Standard rustc error format (file:line:col, error
  codes like E0308) so existing line-remapping logic applies.
- The binary's DWARF is read by the guest gdb + rust-gdb printers; source
  paths are the guest-visible path of `<src.rs>`.
- Extra flags are passed through to rustc (e.g. `--edition`, `-C`).

## Build

    node rust/toolchain/make_rust_erofs.mjs

Inputs (override with env; see the script): `rustc_opt.wasm`,
restructured sysroot (`<sysroot>/lib/rustlib/aarch64-unknown-linux-musl/lib`),
`rust_alloc_shim_a64.o`, `cpp-clang` `llvm.wasm` (+ `gdb_daemon.py`,
`harness_rust.py`, `rust_inspect.py`). The build boots a throwaway guest,
installs packages, and runs three smoke tests through the image contents:
twosum compile+run, the allocator-growth/formatted-panic test
(`growtest.rs`), and rust-gdb printer loading (`print map` ->
`HashMap(size=...)`, `print nums` -> `Vec(size=4) = {2, 7, 11, 15}`).

## Verification

    node --experimental-wasm-jspi rust/verify_rust.mjs

Boots the built image and runs all 8 daemon checks (twoSum, invertTree,
reverseList, compile error, borrow error, panic line, start-while-running,
quit-while-running). `LC_VERIFY_LIVE=1` overlays the working-tree daemon
scripts on the image copies first.

## Measured (2026-12-07, 1-CPU kwemu guest, all runs in this workspace)

- lang-rust.erofs: 153.10 MiB zstd (lang-cpp is 82 MiB; the delta is mostly
  rustc.wasm 91 MiB raw + 89 MiB std rlibs)
- twosum.rs (65 lines, HashMap + Rc/RefCell tree): cold compile+load 8.6 s in
  the daemon session (fresh VM; 91 MiB wasm module transfer+compile incl.),
  warm 3.9-4.6 s; stepOver 95 ms
- rust/verify_rust.mjs: all 8 checks pass, total ~53 s; LC_VERIFY_LIVE=1 also
  passes (~51 s)
- broken.rs: rustc E0308 diagnostics on stderr, nonzero exit (exit 134: after
  printing diagnostics the panic=abort rustc traps; treat any nonzero as
  compile error and surface stderr)
- binary runs in the guest (`two_sum=[0, 1]`, `tree_sum=6`, inverted tree
  `1 3 2`); guest gdb 16.3 stops at a source line with correct locals/args —
  `Vec`, `HashMap`, `Option<Rc<RefCell<TreeNode>>>`, `RefMut` all visible
  (raw DWARF structs; pretty JSON is rust_inspect.py's job, other agent)
- host-side note: qemu-user rejects lld-linked PIEs ("Exec format error"),
  which is a qemu loader quirk only — the guest kernel runs them, and
  invoking them via `ld-musl-aarch64.so.1 <bin>` works everywhere
