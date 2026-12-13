// SPDX-License-Identifier: Apache-2.0
// End-to-end benchmark & verification of the resident Python LeetCode debugger inside unkernel (Alpine).

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, directBackend, fetchDistro, nodeFs } from "../../unkernel/js/node.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

class JsonLineClient {
	#writer;
	#reader;
	#encoder = new TextEncoder();
	#decoder = new TextDecoder();
	#buf = "";
	#lines = [];

	constructor(proc) {
		this.#writer = proc.stdin.getWriter();
		this.#reader = proc.stdout.getReader();
	}

	async send(obj) {
		const payload = JSON.stringify(obj) + "\n";
		await this.#writer.write(this.#encoder.encode(payload));
	}

	async recv() {
		while (this.#lines.length === 0) {
			const { value, done } = await this.#reader.read();
			if (done) {
				if (this.#buf.trim()) {
					const last = this.#buf.trim();
					this.#buf = "";
					return JSON.parse(last);
				}
				throw new Error("Unexpected EOF from dbg_daemon.py stdout");
			}
			this.#buf += this.#decoder.decode(value, { stream: true });
			let nl;
			while ((nl = this.#buf.indexOf("\n")) !== -1) {
				const line = this.#buf.slice(0, nl).trim();
				this.#buf = this.#buf.slice(nl + 1);
				if (line) this.#lines.push(line);
			}
		}
		return JSON.parse(this.#lines.shift());
	}

	async close() {
		try {
			await this.#writer.close();
		} catch {}
		try {
			this.#reader.releaseLock();
		} catch {}
	}
}

async function drainStream(readable) {
	const reader = readable.getReader();
	const dec = new TextDecoder();
	let out = "";
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		out += dec.decode(value, { stream: true });
	}
	return out + dec.decode();
}

function fmtMs(ms) {
	return `${ms.toFixed(1)} ms`;
}

function fmtMiB(bytes) {
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB (${bytes.toLocaleString()} B)`;
}

const TWO_SUM_META = {
	name: "twoSum",
	params: [
		{ name: "nums", type: "integer[]" },
		{ name: "target", type: "integer" },
	],
	return: { type: "integer[]" },
};

const TWO_SUM_CODE = `class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        seen = {}
        for i, x in enumerate(nums):
            print(f"checking {i}:{x}")
            need = target - x
            if need in seen:
                return [seen[need], i]
            seen[x] = i
        return []
`;

const INVERT_TREE_META = {
	name: "invertTree",
	params: [{ name: "root", type: "TreeNode" }],
	return: { type: "TreeNode" },
};

const INVERT_TREE_CODE = `class Solution:
    def invertTree(self, root: Optional[TreeNode]) -> Optional[TreeNode]:
        if not root:
            return None
        left = self.invertTree(root.left)
        right = self.invertTree(root.right)
        root.left, root.right = right, left
        return root
`;

const MAX_DEPTH_META = {
	name: "maxDepth",
	params: [{ name: "root", type: "TreeNode" }],
	return: { type: "integer" },
};

const MAX_DEPTH_CODE = `class Solution:
    def maxDepth(self, root: Optional[TreeNode]) -> int:
        if not root:
            return 0
        l = self.maxDepth(root.left)
        r = self.maxDepth(root.right)
        return 1 + max(l, r)
`;

async function main() {
	const tBoot0 = performance.now();
	const distro = await fetchDistro("alpine");
	const vm = await createKernel({
		distro,
		net: directBackend(),
		mounts: {
			"/mnt/lc": { fs: nodeFs(__dirname), readOnly: true },
		},
	});

	try {
		// Wait for guest init + 9p mount by running a quick check.
		const uname = await vm.exec("uname", ["-a"]);
		const bootMs = performance.now() - tBoot0;
		console.log(`[boot] ${uname.stdout.trim()} (${fmtMs(bootMs)})`);

		// Install python3 in Alpine guest.
		const tApk0 = performance.now();
		const apkRes = await vm.exec("apk", ["add", "--no-cache", "python3"], { user: "root" });
		assert.equal(apkRes.exitCode, 0, `apk add python3 failed: ${apkRes.stderr}`);
		const apkMs = performance.now() - tApk0;
		const pyVer = (await vm.exec("python3", ["--version"])).stdout.trim();
		console.log(`[apk] installed ${pyVer} in ${fmtMs(apkMs)}`);

		// Measure disk size of python3 + stdlib (full vs trimmed).
		const sizeCmd = `
PYLIB=$(python3 -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')
FULL_BIN=$(du -sb /usr/bin/python3* /usr/lib/libpython3* 2>/dev/null | awk '{s+=$1} END {print s+0}')
FULL_STDLIB=$(du -sb "$PYLIB" | awk '{print $1}')
FULL_TOTAL=$((FULL_BIN + FULL_STDLIB))
EXCL_BYTES=$(find "$PYLIB" \\( -name test -o -name idlelib -o -name pydoc_data -o -name __pycache__ \\) -prune -exec du -sb {} + 2>/dev/null | awk '{s+=$1} END {print s+0}')
TRIMMED_TOTAL=$((FULL_TOTAL - EXCL_BYTES))
EXTRA_EXCL=$(find "$PYLIB" \\( -name ensurepip -o -name tkinter -o -name turtledemo -o -name lib2to3 -o -name unittest -o -name distutils \\) -prune -exec du -sb {} + 2>/dev/null | awk '{s+=$1} END {print s+0}')
MINIMAL_TOTAL=$((TRIMMED_TOTAL - EXTRA_EXCL))
echo "$PYLIB|$FULL_BIN|$FULL_STDLIB|$FULL_TOTAL|$EXCL_BYTES|$TRIMMED_TOTAL|$EXTRA_EXCL|$MINIMAL_TOTAL"
`;
		const sizeRes = await vm.exec("sh", ["-c", sizeCmd]);
		assert.equal(sizeRes.exitCode, 0, `size check failed: ${sizeRes.stderr}`);
		const [pylib, fullBin, fullStdlib, fullTotal, exclBytes, trimmedTotal, extraExcl, minimalTotal] =
			sizeRes.stdout.trim().split("|");
		console.log(`\n=== Alpine python3 Disk Size (${pylib}) ===`);
		console.log(`  python3 binary + libpython: ${fmtMiB(Number(fullBin))}`);
		console.log(`  stdlib (full):              ${fmtMiB(Number(fullStdlib))}`);
		console.log(`  TOTAL (full):               ${fmtMiB(Number(fullTotal))}`);
		console.log(`  Excluded (test/idlelib/pydoc_data/__pycache__): ${fmtMiB(Number(exclBytes))}`);
		console.log(`  TOTAL (trimmed):            ${fmtMiB(Number(trimmedTotal))}`);
		console.log(`  Extra trimmable (ensurepip/tkinter/turtledemo/unittest): ${fmtMiB(Number(extraExcl))}`);
		console.log(`  TOTAL (minimal):            ${fmtMiB(Number(minimalTotal))}`);

		// Start resident debug daemon and measure cold startup time.
		console.log("\n=== Starting Resident Debug Daemon ===");
		const tCold0 = performance.now();
		const proc = await vm.spawn("python3", ["-u", "/mnt/lc/dbg_daemon.py"], { pty: false });
		const stderrPromise = drainStream(proc.stderr);
		const client = new JsonLineClient(proc);

		const readyEv = await client.recv();
		const coldStartupMs = performance.now() - tCold0;
		assert.equal(readyEv.event, "ready", `Expected ready event, got ${JSON.stringify(readyEv)}`);
		console.log(`  Cold startup (spawn -> ready): ${fmtMs(coldStartupMs)}`);

		// ------------------------------------------------------------------
		// Run #1: twoSum (breakpoint, eval, stepOver, continue, locals, stdout)
		// ------------------------------------------------------------------
		console.log("\n=== Run #1: twoSum (breakpoints + stepOver + eval + locals) ===");
		const tRun1 = performance.now();
		await client.send({
			cmd: "start",
			metaData: TWO_SUM_META,
			code: TWO_SUM_CODE,
			testCase: "[2,7,11,15]\n9",
			breakpoints: [6],
		});
		const r1Stop1 = await client.recv();
		const r1FirstStopMs = performance.now() - tRun1;
		console.log(`  Stop 1: line=${r1Stop1.line} fn=${r1Stop1.function} locals=${JSON.stringify(r1Stop1.locals)} stdout=${JSON.stringify(r1Stop1.stdout)}`);
		assert.equal(r1Stop1.event, "stopped");
		assert.equal(r1Stop1.line, 6);
		assert.equal(r1Stop1.function, "twoSum");
		assert.equal(r1Stop1.locals.i, 0);
		assert.equal(r1Stop1.locals.x, 2);
		assert.deepEqual(r1Stop1.locals.seen, {});
		assert.equal(r1Stop1.stdout, "checking 0:2\n");

		await client.send({ cmd: "eval", expr: "target - x" });
		const r1Eval = await client.recv();
		console.log(`  Eval 'target - x': ${JSON.stringify(r1Eval)}`);
		assert.equal(r1Eval.event, "evalResult");
		assert.equal(r1Eval.result, 7);

		const tStep0 = performance.now();
		await client.send({ cmd: "stepOver" });
		const r1Step = await client.recv();
		const stepOverMs = performance.now() - tStep0;
		console.log(`  stepOver (${fmtMs(stepOverMs)}): line=${r1Step.line} locals.need=${r1Step.locals.need}`);
		assert.equal(r1Step.event, "stopped");
		assert.equal(r1Step.line, 7);
		assert.equal(r1Step.locals.need, 7);

		await client.send({ cmd: "continue" });
		const r1Stop2 = await client.recv();
		console.log(`  Stop 2: line=${r1Stop2.line} locals.i=${r1Stop2.locals.i} locals.x=${r1Stop2.locals.x} locals.seen=${JSON.stringify(r1Stop2.locals.seen)}`);
		assert.equal(r1Stop2.event, "stopped");
		assert.equal(r1Stop2.line, 6);
		assert.equal(r1Stop2.locals.i, 1);
		assert.equal(r1Stop2.locals.x, 7);
		assert.deepEqual(r1Stop2.locals.seen, { "2": 0 });

		await client.send({ cmd: "continue" });
		const r1Exit = await client.recv();
		const run1Ms = performance.now() - tRun1;
		console.log(`  Exited: returnValue=${JSON.stringify(r1Exit.returnValue)} error=${r1Exit.error} (total ${fmtMs(run1Ms)}, firstStop ${fmtMs(r1FirstStopMs)})`);
		assert.equal(r1Exit.event, "exited");
		assert.deepEqual(r1Exit.returnValue, [0, 1]);
		assert.equal(r1Exit.error, null);

		// ------------------------------------------------------------------
		// Run #2: invertTree (TreeNode deserialization, breakpoint, stepInto, locals TreeNode summary)
		// ------------------------------------------------------------------
		console.log("\n=== Run #2: invertTree (TreeNode + breakpoint + stepInto + locals) ===");
		const tRun2 = performance.now();
		await client.send({
			cmd: "start",
			metaData: INVERT_TREE_META,
			code: INVERT_TREE_CODE,
			testCase: "[4,2,7,1,3,6,9]",
			breakpoints: [7],
		});
		const r2Stop1 = await client.recv();
		const r2FirstStopMs = performance.now() - tRun2;
		console.log(`  Stop 1: line=${r2Stop1.line} fn=${r2Stop1.function} locals=${JSON.stringify(r2Stop1.locals)}`);
		assert.equal(r2Stop1.event, "stopped");
		assert.equal(r2Stop1.line, 7);
		assert.equal(r2Stop1.function, "invertTree");
		// First leaf to reach line 7 (post-order) is node 1.
		assert.equal(r2Stop1.locals.root.$type, "TreeNode");
		assert.equal(r2Stop1.locals.root.val, 1);

		await client.send({ cmd: "stepOver" });
		const r2Step = await client.recv();
		console.log(`  stepOver: line=${r2Step.line} root=${JSON.stringify(r2Step.locals.root)}`);
		assert.equal(r2Step.event, "stopped");
		assert.equal(r2Step.line, 8);

		// Continue through remaining nodes until exit.
		let r2Exit;
		while (true) {
			await client.send({ cmd: "continue" });
			const ev = await client.recv();
			if (ev.event === "exited") {
				r2Exit = ev;
				break;
			}
		}
		const run2Ms = performance.now() - tRun2;
		console.log(`  Exited: returnValue=${JSON.stringify(r2Exit.returnValue)} error=${r2Exit.error} (total ${fmtMs(run2Ms)}, firstStop ${fmtMs(r2FirstStopMs)})`);
		assert.equal(r2Exit.event, "exited");
		assert.deepEqual(r2Exit.returnValue, [4, 7, 2, 9, 6, 3, 1]);
		assert.equal(r2Exit.error, null);

		// ------------------------------------------------------------------
		// Run #3: maxDepth (TreeNode + breakpoint + stepInto + stepOut + fast round-trip)
		// ------------------------------------------------------------------
		console.log("\n=== Run #3: maxDepth (TreeNode + stepInto + stepOut) ===");
		const tRun3 = performance.now();
		await client.send({
			cmd: "start",
			metaData: MAX_DEPTH_META,
			code: MAX_DEPTH_CODE,
			testCase: "[3,9,20,null,null,15,7]",
			breakpoints: [5],
		});
		const r3Stop1 = await client.recv();
		const r3FirstStopMs = performance.now() - tRun3;
		console.log(`  Stop 1: line=${r3Stop1.line} root=${JSON.stringify(r3Stop1.locals.root)}`);
		assert.equal(r3Stop1.event, "stopped");
		assert.equal(r3Stop1.line, 5);
		assert.deepEqual(r3Stop1.locals.root.tree, [3, 9, 20, null, null, 15, 7]);

		await client.send({ cmd: "stepInto" });
		const r3Into = await client.recv();
		console.log(`  stepInto: line=${r3Into.line} root=${JSON.stringify(r3Into.locals.root)}`);
		assert.equal(r3Into.event, "stopped");
		assert.equal(r3Into.line, 3);
		assert.equal(r3Into.locals.root.val, 9);

		// stepOut from leaf node (val=9) returns to caller (val=3, line 6) after hitting bp 5?
		// Wait: node 9 will reach line 5 before returning, so let's stepInto -> leaf None -> stepOut!
		await client.send({ cmd: "stepOver" });
		const r3LeafL5 = await client.recv();
		assert.equal(r3LeafL5.event, "stopped");
		assert.equal(r3LeafL5.line, 5);
		await client.send({ cmd: "stepInto" });
		const r3Null = await client.recv();
		assert.equal(r3Null.event, "stopped");
		assert.equal(r3Null.line, 3);
		assert.equal(r3Null.locals.root, null);
		await client.send({ cmd: "stepOut" });
		const r3Out = await client.recv();
		console.log(`  stepOut (from None -> node 9): line=${r3Out.line} root.val=${r3Out.locals.root?.val} l=${r3Out.locals.l}`);
		assert.equal(r3Out.event, "stopped");
		assert.equal(r3Out.line, 6);
		assert.equal(r3Out.locals.root.val, 9);
		assert.equal(r3Out.locals.l, 0);

		// Continue to finish.
		let r3Exit;
		while (true) {
			await client.send({ cmd: "continue" });
			const ev = await client.recv();
			if (ev.event === "exited") {
				r3Exit = ev;
				break;
			}
		}
		const run3Ms = performance.now() - tRun3;
		console.log(`  Exited: returnValue=${JSON.stringify(r3Exit.returnValue)} error=${r3Exit.error} (total ${fmtMs(run3Ms)}, firstStop ${fmtMs(r3FirstStopMs)})`);
		assert.equal(r3Exit.event, "exited");
		assert.equal(r3Exit.returnValue, 3);
		assert.equal(r3Exit.error, null);

		// ------------------------------------------------------------------
		// Pure warm start->exited round-trip latency (no breakpoints)
		// ------------------------------------------------------------------
		const tWarmNoBp = performance.now();
		await client.send({
			cmd: "start",
			metaData: TWO_SUM_META,
			code: TWO_SUM_CODE,
			testCase: "[2,7,11,15]\n9",
			breakpoints: [],
		});
		const warmExit = await client.recv();
		const warmNoBpMs = performance.now() - tWarmNoBp;
		assert.equal(warmExit.event, "exited");
		assert.deepEqual(warmExit.returnValue, [0, 1]);

		// Verify standalone harness.py line_offset + ListNode/TreeNode execution
		const harnessCheck = await vm.exec("python3", [
			"-c",
			`import sys; sys.path.insert(0, '/mnt/lc'); from harness import generate_harness; ` +
			`code = 'class Solution:\\n    def rev(self, head):\\n        prev = None\\n        while head:\\n            nxt = head.next\\n            head.next = prev\\n            prev = head\\n            head = nxt\\n        return prev\\n'; ` +
			`h = generate_harness({'name':'rev','params':[{'name':'head','type':'ListNode'}],'return':{'type':'ListNode'}}, code, '[1,2,3,4]'); ` +
			`ns = {}; exec(h['source'], ns, ns); ` +
			`assert ns['__lc_result'] == [4,3,2,1], ns['__lc_result']; ` +
			`assert h['source'].splitlines()[h['line_offset']] == 'class Solution:'; ` +
			`print('harness_ok line_offset=' + str(h['line_offset']))`,
		]);
		assert.equal(harnessCheck.exitCode, 0, `harness check failed: ${harnessCheck.stderr}`);
		console.log(`\n[harness.py] ${harnessCheck.stdout.trim()}`);

		// Quit resident daemon cleanly.
		await client.send({ cmd: "quit" });
		await client.close();
		const exitStatus = await proc.ended;
		const daemonStderr = await stderrPromise;
		assert.equal(exitStatus.type, "exit", `unexpected daemon end: ${JSON.stringify(exitStatus)}`);
		assert.equal(exitStatus.code, 0, `daemon exited with ${exitStatus.code}, stderr: ${daemonStderr}`);
		if (daemonStderr.trim()) {
			console.log(`  daemon stderr: ${daemonStderr.trim()}`);
		}

		console.log("\n=== Latency Summary ===");
		console.log(`  VM boot (Alpine):              ${fmtMs(bootMs)}`);
		console.log(`  Cold startup (python3 daemon): ${fmtMs(coldStartupMs)}`);
		console.log(`  Run #1 (twoSum, debug):        ${fmtMs(run1Ms)} (start->bp1: ${fmtMs(r1FirstStopMs)}, stepOver: ${fmtMs(stepOverMs)})`);
		console.log(`  Run #2 (invertTree, debug):    ${fmtMs(run2Ms)} (start->bp1: ${fmtMs(r2FirstStopMs)})`);
		console.log(`  Run #3 (maxDepth, debug):      ${fmtMs(run3Ms)} (start->bp1: ${fmtMs(r3FirstStopMs)})`);
		console.log(`  Warm run (twoSum, no bp):      ${fmtMs(warmNoBpMs)}`);
		console.log("\nALL ASSERTIONS PASSED.");
	} finally {
		try {
			vm.kill();
		} catch {}
	}
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
