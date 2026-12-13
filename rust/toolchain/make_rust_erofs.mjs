#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Build assets/lang-rust.erofs: Alpine rootfs with the WASI
// rustc (oligamiq/rust_wasm v3.0.0, LLVM backend), aarch64-musl std sysroot,
// WASI llvm.wasm (ld.lld from the cpp-clang build), GDB + trimmed Python3,
// rust-gdb pretty printers, and the /opt/lc-debug/rustc-wasi wrapper.
//
// Usage: node make_rust_erofs.mjs
// Env:
//   RUSTC_WASM      (default /data/rust-build/rustc-wasm/rustc_opt.wasm)
//   RUST_SYSROOT    (default /data/rust-build/sysroot-fix)
//   SHIM_OBJ        (default /data/rust-build/rust_alloc_shim_a64.o)
//   LLVM_WASM       (default ../cpp-clang/build-clang-wasm/out/llvm.wasm)

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { sdk, guestReference, kernel } from "../../scripts/sdk.mjs";
const { createKernel, directBackend, fetchDistro, NetStack, nodeFs, serveWasiPrograms } = sdk;

const TOOLCHAIN_DIR = path.resolve(import.meta.dirname);
const ASSETS_DIR = path.resolve(TOOLCHAIN_DIR, "../../assets");
const MKFS_EROFS = process.env.MKFS_EROFS || "mkfs.erofs";
const TAR_PATH = path.join(ASSETS_DIR, "lang-rust.tar");
const EROFS_PATH = path.join(ASSETS_DIR, "lang-rust.erofs");

const RUST_BUILD_DIR = process.env.RUST_BUILD_DIR || path.resolve(import.meta.dirname, "../../../rust-build");
const RUSTC_WASM = process.env.RUSTC_WASM || path.join(RUST_BUILD_DIR, "rustc-wasm/rustc_opt.wasm");
const RUST_SYSROOT = process.env.RUST_SYSROOT || path.join(RUST_BUILD_DIR, "sysroot-fix");
const SHIM_OBJ = process.env.SHIM_OBJ || path.join(RUST_BUILD_DIR, "rust_alloc_shim_a64.o");
const LLVM_WASM = process.env.LLVM_WASM || path.resolve(TOOLCHAIN_DIR, "../../cpp-clang/build-clang-wasm/out/llvm.wasm");

for (const f of [RUSTC_WASM, SHIM_OBJ, LLVM_WASM]) {
	if (!fs.existsSync(f)) {
		console.error(`missing input: ${f}`);
		process.exit(1);
	}
}
if (!fs.existsSync(path.join(RUST_SYSROOT, "lib/rustlib/aarch64-unknown-linux-musl/lib"))) {
	console.error(`sysroot lacks lib/rustlib/aarch64-unknown-linux-musl: ${RUST_SYSROOT}`);
	process.exit(1);
}

// Host-side staging of the sysroot: add a README documenting the interface.
const STAGE = path.join(RUST_BUILD_DIR, "erofs-stage/rust");
fs.mkdirSync(STAGE, { recursive: true });
fs.copyFileSync(path.join(TOOLCHAIN_DIR, "README.md"), path.join(STAGE, "README.md"));

const GUEST_SCRIPT = `
set -euo pipefail

echo "=== Installing packages (gdb, python3, libstdc++, musl-dev, libgcc, gcc for CRT/libgcc.a) ==="
sudo apk add --no-cache gdb python3 libstdc++ libstdc++-dev musl-dev libgcc gcc

GCCVER=$(ls /usr/include/c++ | sort | tail -n 1)
GCCLIB="/usr/lib/gcc/aarch64-alpine-linux-musl/$GCCVER"
echo "GCCVER=$GCCVER GCCLIB=$GCCLIB"

echo "=== Keeping CRT, libgcc.a, libgcc_s; removing native gcc/binutils ==="
mkdir -p /tmp/gcc-crt
cp "$GCCLIB"/crtbegin*.o "$GCCLIB"/crtend*.o "$GCCLIB"/libgcc.a "$GCCLIB"/libgcc_eh.a /tmp/gcc-crt/
sudo apk del --no-cache gcc binutils || true
sudo mkdir -p "$GCCLIB"
sudo cp /tmp/gcc-crt/* "$GCCLIB/"
sudo ln -sf /usr/lib/libgcc_s.so.1 "$GCCLIB/libgcc_s.so"
sudo chmod -R a+rX "$GCCLIB"
rm -rf /tmp/gcc-crt

echo "=== Trimming Python3 & docs ==="
PYDIR=$(ls -d /usr/lib/python3.* | head -n 1)
sudo rm -rf \\
  "$PYDIR/test" "$PYDIR/idlelib" "$PYDIR/pydoc_data" "$PYDIR/ensurepip" \\
  "$PYDIR/tkinter" "$PYDIR/turtledemo" "$PYDIR/unittest" "$PYDIR/lib2to3" \\
  /usr/share/doc /usr/share/man /usr/share/info
# Keep __pycache__ so Python3 starts fast inside AArch64 emulation.

echo "=== Installing WASI llvm.wasm + rustc.wasm + rust sysroot + tooling ==="
sudo mkdir -p /usr/local/bin /opt/lc-debug/rust
sudo cp /mnt/llvm/llvm.wasm /usr/local/bin/llvm.wasm
sudo cp /mnt/rust/rustc_opt.wasm /usr/local/bin/rustc.wasm
sudo chmod 755 /usr/local/bin/llvm.wasm /usr/local/bin/rustc.wasm
# multicall dispatch by argv0 (same scheme as lang-cpp)
sudo ln -sf llvm.wasm /usr/local/bin/clang
sudo ln -sf llvm.wasm /usr/local/bin/clang++
sudo ln -sf llvm.wasm /usr/local/bin/ld.lld

sudo cp -a /mnt/sysroot/. /opt/lc-debug/rust/sysroot/
sudo cp /mnt/shim/rust_alloc_shim_a64.o /opt/lc-debug/rust/rust_alloc_shim_a64.o
# rust-gdb pretty printers (gdb_lookup.py imports rust_types.py too)
sudo mkdir -p /usr/share/rust/etc
sudo cp /mnt/rust-gdb/etc/gdb_lookup.py /mnt/rust-gdb/etc/gdb_providers.py /mnt/rust-gdb/etc/gdb_load_rust_pretty_printers.py /usr/share/rust/etc/
sudo cp /mnt/toolchain/rust_types.py /usr/share/rust/etc/
sudo chmod -R a+rX /opt/lc-debug/rust /usr/share/rust

echo "=== Installing /opt/lc-debug scripts (rustc-wasi + resident gdb daemon) ==="
sudo cp /mnt/toolchain/rustc-wasi /opt/lc-debug/rustc-wasi
sudo chmod 755 /opt/lc-debug/rustc-wasi
# Resident daemon: extension spawns: python3 -u /opt/lc-debug/gdb_daemon.py --lang rust
sudo cp /mnt/daemon-cpp/gdb_daemon.py /opt/lc-debug/gdb_daemon.py
sudo chmod 755 /opt/lc-debug/gdb_daemon.py
sudo cp /mnt/daemon-rust/harness_rust.py /mnt/daemon-rust/rust_inspect.py /opt/lc-debug/
sudo chmod 644 /opt/lc-debug/harness_rust.py /opt/lc-debug/rust_inspect.py

echo "=== Precompiling /opt/lc-debug/rust/lib_lc.rlib (debuginfo=0 harness crate) ==="
python3 -c "import sys; sys.path.insert(0, '/opt/lc-debug'); import harness_rust; open('/tmp/_lc.rs', 'w').write(harness_rust.emit_rlib_source())"
rustc.wasm --edition 2021 --crate-name _lc --crate-type rlib \
    -C opt-level=0 -C debuginfo=0 -C panic=abort -C embed-bitcode=no \
    --sysroot /opt/lc-debug/rust/sysroot \
    --target aarch64-unknown-linux-musl \
    /tmp/_lc.rs -o /tmp/lib_lc.rlib
sudo mv /tmp/lib_lc.rlib /opt/lc-debug/rust/lib_lc.rlib
sudo chmod 644 /opt/lc-debug/rust/lib_lc.rlib
rm -f /tmp/_lc.rs
ls -lh /opt/lc-debug/rust/lib_lc.rlib

echo "=== Smoke test: compile + link + run twosum via rustc-wasi ==="
cp /mnt/toolchain/twosum.rs /tmp/twosum.rs
time /opt/lc-debug/rustc-wasi /tmp/twosum.rs -o /tmp/twosum
/tmp/twosum
echo "SMOKE_OK"

echo "=== Smoke test: allocator growth (Vec 1e5, String format!, HashMap 1e4, formatted panic) ==="
cp /mnt/toolchain/growtest.rs /tmp/growtest.rs
/opt/lc-debug/rustc-wasi /tmp/growtest.rs -o /tmp/growtest
GROW_OUT=$(/tmp/growtest 2>&1 || true)
echo "$GROW_OUT"
echo "$GROW_OUT" | grep -q "vec len=100000 last=99999 sum=4999950000"
echo "$GROW_OUT" | grep -q "string len=8890 tail=98;item-999;"
echo "$GROW_OUT" | grep -q "map len=10000 get-9999=Some(69993)"
echo "$GROW_OUT" | grep -q "boom value=99999"
echo "GROW_SMOKE_OK"

echo "=== Smoke test: rust-gdb pretty printers load + print ==="
cat > /tmp/printer_check.py <<'PYEOF'
import gdb, sys
gdb.execute("set confirm off")
gdb.execute("file /tmp/twosum")
gdb.execute("break twosum.rs:36")
gdb.execute("run")
sys.stdout.write("PRINT_MAP: " + gdb.execute("print map", to_string=True))
sys.stdout.write("PRINT_NUMS: " + gdb.execute("print nums", to_string=True))
gdb.execute("kill")
PYEOF
PYTHONPATH=/usr/share/rust/etc gdb -q -batch -nx \\
  -iex "add-auto-load-safe-path /" \\
  -ex "source /usr/share/rust/etc/gdb_load_rust_pretty_printers.py" \\
  -ex "source /tmp/printer_check.py" 2>&1 | grep -E "PRINT_MAP|PRINT_NUMS"
echo "PRINTER_SMOKE_OK"

if [ "\${LC_KEEP_FULL_WASI:-0}" != "1" ]; then
  sudo sh -c 'echo ${guestReference("llvm")} | base64 -d > /usr/local/bin/llvm.wasm'
  sudo sh -c 'echo ${guestReference("rustc")} | base64 -d > /usr/local/bin/rustc.wasm'
  sudo chmod 755 /usr/local/bin/llvm.wasm /usr/local/bin/rustc.wasm
fi

echo "=== Packing / into /mnt/out/lang-rust.tar ==="
sudo tar -cf /mnt/out/lang-rust.tar \\
  --exclude='proc/*' --exclude='sys/*' --exclude='dev/*' --exclude='tmp/*' \\
  --exclude='run/*' --exclude='mnt/*' --exclude='var/cache/apk/*' \\
  -C / .
echo "TAR DONE"
`;

async function main() {
	const t0 = performance.now();
	const distro = await fetchDistro("alpine");
	const vm = await createKernel({
		kernel,
		distro,
		net: new NetStack({ backend: directBackend() }),
		mounts: {
			"/mnt/toolchain": { fs: nodeFs(TOOLCHAIN_DIR), readOnly: true },
			"/mnt/rust": { fs: nodeFs(path.dirname(RUSTC_WASM)), readOnly: true },
			"/mnt/llvm": { fs: nodeFs(path.dirname(LLVM_WASM)), readOnly: true },
			"/mnt/sysroot": { fs: nodeFs(RUST_SYSROOT), readOnly: true },
			"/mnt/shim": { fs: nodeFs(path.dirname(SHIM_OBJ)), readOnly: true },
			"/mnt/rust-gdb": { fs: nodeFs(path.join(RUST_BUILD_DIR, "dl/alpine-rustgdb/usr/share/rust")), readOnly: true },
			"/mnt/daemon-cpp": { fs: nodeFs(path.resolve(TOOLCHAIN_DIR, "../../cpp-clang")), readOnly: true },
			"/mnt/daemon-rust": { fs: nodeFs(path.resolve(TOOLCHAIN_DIR, "..")), readOnly: true },
			"/mnt/out": { fs: nodeFs(ASSETS_DIR), readOnly: false },
		},
	});
	const wasi = serveWasiPrograms(vm.vsock, { log: (m) => console.error("[wasi]", m) });
	try {
		const res = await vm.exec("sh", ["-c", GUEST_SCRIPT], { user: "root" });
		process.stdout.write(res.stdout);
		process.stderr.write(res.stderr);
		if (res.exitCode !== 0) {
			throw new Error(`Guest build failed with exit code ${res.exitCode}`);
		}
	} finally {
		try { wasi.close(); } catch {}
		try { await vm.stop?.(); } catch {}
	}

	console.log("=== Building lang-rust.erofs with mkfs.erofs (-zzstd,19 -C65536 -L kwroot) ===");
	if (fs.existsSync(EROFS_PATH)) fs.unlinkSync(EROFS_PATH);
	execFileSync(MKFS_EROFS, ["--quiet", "--tar=f", "-zzstd,19", "-C65536", "-L", "kwroot", EROFS_PATH, TAR_PATH], { stdio: "inherit" });
	fs.unlinkSync(TAR_PATH);

	if (process.env.LC_KEEP_FULL_WASI !== "1") {
		console.log("=== Generating assets/rustc.wasm.dr & llvm.wasm.dr and updating assets/wasi-manifest.json ===");
		const manifestPath = path.join(ASSETS_DIR, "wasi-manifest.json");
		const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};
		for (const [name, src] of [["rustc.wasm.dr", RUSTC_WASM], ["llvm.wasm.dr", LLVM_WASM]]) {
			const rawWasm = fs.readFileSync(src);
			const drBytes = zlib.deflateRawSync(rawWasm, { level: 6 });
			const drPath = path.join(ASSETS_DIR, name);
			fs.writeFileSync(`${drPath}.tmp`, drBytes);
			fs.renameSync(`${drPath}.tmp`, drPath);
			const drSha256 = crypto.createHash("sha256").update(drBytes).digest("hex");
			manifest[name] = { sha256: drSha256, drBytes: drBytes.byteLength, rawBytes: rawWasm.byteLength };
			console.log(`Wrote ${name} (${(drBytes.byteLength / 1e6).toFixed(2)} MB, sha256=${drSha256.slice(0, 12)}...)`);
		}
		fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
	}

	const sz = fs.statSync(EROFS_PATH).size;
	console.log(`Built ${EROFS_PATH}: ${(sz / (1024 * 1024)).toFixed(2)} MiB (${sz} bytes) in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
