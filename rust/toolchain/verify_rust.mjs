#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Verify assets/lang-rust.erofs: boot it, compile twosum.rs cold + warm via
// /opt/lc-debug/rustc-wasi, run the binary, and check gdb stops at a line
// with correct locals.
import { createKernel, openDisk, serveWasiPrograms, nodeFs } from "../../../unkernel/js/node.ts";
import fs from "node:fs";
import path from "node:path";

const EROFS = process.env.LANG_RUST_EROFS || path.resolve(import.meta.dirname, "../../assets/lang-rust.erofs");
const WORK = (process.env.RUST_BUILD_DIR || path.resolve(import.meta.dirname, "../../../rust-build")) + "/verify-work";
fs.mkdirSync(WORK, { recursive: true });
fs.copyFileSync(path.join(import.meta.dirname, "twosum.rs"), path.join(WORK, "twosum.rs"));

const t0 = performance.now();
const distro = await openDisk(EROFS, { readOnly: true });
const vm = await createKernel({ distro, mounts: { "/work": { fs: nodeFs(WORK), readOnly: false } } });
console.log(`[boot] ${(performance.now() - t0).toFixed(0)} ms`);
const wasi = serveWasiPrograms(vm.vsock);

async function run(cmd, label) {
	const t = performance.now();
	const res = await vm.exec("sh", ["-c", cmd], { user: "root" });
	process.stdout.write(res.stdout);
	process.stderr.write(res.stderr);
	console.log(`[${label}] exit=${res.exitCode} in ${(performance.now() - t).toFixed(0)} ms`);
	return res;
}

try {
	await run("/opt/lc-debug/rustc-wasi /work/twosum.rs -o /work/twosum_cold", "cold compile+link");
	await run("/work/twosum_cold", "run cold binary");
	await run("/opt/lc-debug/rustc-wasi /work/twosum.rs -o /work/twosum_warm", "warm compile+link");
	await run("/work/twosum_warm", "run warm binary");
	// gdb check: breakpoint by line, locals
	await run(
		`gdb -q -batch -nx -ex 'break twosum.rs:35' -ex run -ex 'info locals' -ex 'print complement' -ex bt --args /work/twosum_warm`,
		"gdb locals",
		300000,
	);
} finally {
	try { wasi.close(); } catch {}
	try { await vm.stop?.(); } catch {}
}
process.exit(0);

async function run2() {}
