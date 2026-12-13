// SPDX-License-Identifier: Apache-2.0
// Host-driven rustc benchmark inside unkernel guest (uses SDK API, no console TTY).
import { createKernel, openDisk, NetStack, nodeFs, directBackend } from "../../unkernel/js/node.ts";
import fs from "node:fs";
import path from "node:path";

const WORK = "/tmp/rust-research";
const SCRIPT = process.argv[2] ?? "bench_rust2.sh";

const t0 = performance.now();
const diskPath = path.join(WORK, "data3.ext4");
if (!fs.existsSync(diskPath)) {
	// create from bundled template: cli.ts does this; here we create sparse copy via openDisk? Use exec dd from template.
	const { execFileSync } = await import("node:child_process");
	// find template: kernel bundle custom section is complex; simplest: use an existing 4GiB template copy
	// cli creates it from the kernel's bundled data disk template. We mimic by using cli-created file if exists else sparse ext4 won't have kwdata label.
	// Fallback: copy template from unkernel vendor
	const UNKERNEL_DIR = process.env.UNKERNEL_DIR || new URL("../../unkernel", import.meta.url).pathname;
	const tpl = `${UNKERNEL_DIR}/vendor/build/disk/kwdata.kwsparse.gz`;
	if (fs.existsSync(tpl)) {
		execFileSync("sh", ["-c", `gzip -dc ${tpl} > ${diskPath}`]);
	} else {
		console.error("no template found");
		process.exit(1);
	}
}
const distro = await openDisk(`${process.env.UNKERNEL_DIR || new URL("../../unkernel", import.meta.url).pathname}/vendor/build/distro/alpine.erofs`, { readOnly: true });
const vm = await createKernel({ distro, net: new NetStack({ backend: directBackend() }), mounts: { "/work": { fs: nodeFs(WORK), readOnly: false } } });
console.log(`[boot] ${(performance.now() - t0).toFixed(0)} ms`);
try {
	// Run the script, then re-run rustc invocations' exit codes are captured inside the
	// script itself (rc() helpers must NOT pipe rustc through tail, which masks $?
	// with tail's status). This driver reports the script's overall exit code.
	const res = await vm.exec("sh", ["-c", `sh /work/${SCRIPT}; echo SCRIPT_EXIT_$?`]);
	process.stdout.write(res.stdout);
	process.stderr.write(res.stderr);
	console.log(`[exit] ${res.exitCode} after ${((performance.now() - t0) / 1000).toFixed(0)}s`);
} finally {
	try { await vm.sync?.({ timeout: 30000 }); } catch {}
	try { await vm.stop?.(); } catch {}
}
process.exit(0);
