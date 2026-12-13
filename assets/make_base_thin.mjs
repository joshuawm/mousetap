// SPDX-License-Identifier: Apache-2.0
// Build assets/base-thin.erofs: Alpine + trimmed python3 +
// /opt/lc-debug/{harness.py,lc_runtime.py,dbg_daemon.py} (runs the existing make_thin_tar.sh
// inside the guest, then packs with mkfs.erofs).
// Usage: node --experimental-wasm-jspi make_base_thin.mjs

import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const ASSETS_DIR = path.resolve(import.meta.dirname);
const LC_DIR = path.resolve(ASSETS_DIR, "..");
const UNKERNEL_DIR = path.resolve(process.env.UNKERNEL_DIR || path.join(LC_DIR, "..", "unkernel"));
const { createKernel, directBackend, fetchDistro, nodeFs } = await import(
	pathToFileURL(path.join(UNKERNEL_DIR, "js/node.ts")).href
);
const MKFS_EROFS = path.join(UNKERNEL_DIR, "vendor/toolchain/erofs-utils/bin/mkfs.erofs");
const TAR_OUT = path.join(ASSETS_DIR, "base-thin.tar");
const EROFS_OUT = path.join(ASSETS_DIR, "base-thin.erofs");

const vm = await createKernel({
	distro: await fetchDistro("alpine"),
	net: directBackend(),
	mounts: {
		"/mnt/lc": { fs: nodeFs(LC_DIR), readOnly: false },
	},
});

try {
	const uname = await vm.exec("uname", ["-a"]);
	console.log(`[boot] ${uname.stdout.trim()}`);

	const apkRes = await vm.exec("apk", ["add", "--no-cache", "python3"], { user: "root" });
	if (apkRes.exitCode !== 0) {
		console.error(apkRes.stderr);
		process.exit(1);
	}
	console.log("[guest] python3 installed");

	const tarRes = await vm.exec("sh", ["-c", "sh /mnt/lc/assets/make_thin_tar.sh"], { user: "root" });
	process.stdout.write(tarRes.stdout);
	if (tarRes.stderr) process.stderr.write(tarRes.stderr);
	if (tarRes.exitCode !== 0) {
		process.exit(tarRes.exitCode);
	}
} finally {
	try { vm.kill(); } catch {}
}

execFileSync(MKFS_EROFS, ["-L", "kwroot", "-zzstd,3", "-C65536", "--tar=f", EROFS_OUT + ".tmp", TAR_OUT], { stdio: "inherit" });
execFileSync("mv", ["-f", EROFS_OUT + ".tmp", EROFS_OUT]);
execFileSync("rm", ["-f", TAR_OUT]);
console.log("DONE:", EROFS_OUT);
