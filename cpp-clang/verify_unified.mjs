// SPDX-License-Identifier: MIT
// Verification of unified JSON debug protocol for C++ resident GDB daemon inside unkernel.

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, openDisk, serveWasiPrograms } from "/data/unkernel/js/node.ts";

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
		await this.#writer.write(this.#encoder.encode(JSON.stringify(obj) + "\n"));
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
				throw new Error("Unexpected EOF from gdb_daemon.py stdout");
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
		try { await this.#writer.close(); } catch {}
		try { this.#reader.releaseLock(); } catch {}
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

const TWO_SUM_META = {
	name: "twoSum",
	params: [
		{ name: "nums", type: "integer[]" },
		{ name: "target", type: "integer" },
	],
	return: { type: "integer[]" },
};

const TWO_SUM_CODE = `class Solution {
public:
    vector<int> twoSum(vector<int>& nums, int target) {
        unordered_map<int, int> seen;
        for (int i = 0; i < (int)nums.size(); ++i) {
            cout << "checking " << i << ":" << nums[i] << endl;
            int need = target - nums[i];
            if (seen.count(need)) {
                return {seen[need], i};
            }
            seen[nums[i]] = i;
        }
        return {};
    }
};
`;

const INVERT_TREE_META = {
	name: "invertTree",
	params: [{ name: "root", type: "TreeNode" }],
	return: { type: "TreeNode" },
};

const INVERT_TREE_CODE = `class Solution {
public:
    TreeNode* invertTree(TreeNode* root) {
        if (!root) return nullptr;
        TreeNode* left = invertTree(root->left);
        TreeNode* right = invertTree(root->right);
        root->left = right;
        root->right = left;
        return root;
    }
};
`;

async function main() {
	const t0 = performance.now();
	const erofsPath = process.env.LANG_CPP_EROFS || path.resolve(__dirname, "../assets/lang-cpp.erofs");
	const distro = await openDisk(erofsPath, { readOnly: true });
	const vm = await createKernel({
		distro,
	});
	const wasi = serveWasiPrograms(vm.vsock);

	try {
		const uname = await vm.exec("uname", ["-a"]);
		console.log(`[boot] ${uname.stdout.trim()} (${(performance.now() - t0).toFixed(0)} ms)`);

		// Start resident GDB daemon speaking Unified JSON Debug Protocol (directly from lang-cpp.erofs)
		const tCold = performance.now();
		const proc = await vm.spawn("python3", ["-u", "/opt/lc-debug/gdb_daemon.py", "/opt/lc-debug/stl_inspect.py"], { pty: false });
		const stderrPromise = drainStream(proc.stderr);
		const client = new JsonLineClient(proc);

		const readyEv = await client.recv();
		console.log(`[daemon] ready in ${(performance.now() - tCold).toFixed(0)} ms:`, JSON.stringify(readyEv));
		assert.equal(readyEv.event, "ready");

		// ---------------------------------------------------------------
		// Test 1: twoSum (REAL on-the-fly WASI clang+lld compile, breakpoint, locals, stdout, eval, stepOver, continue -> exited)
		// ---------------------------------------------------------------
		console.log("\n=== Test 1: twoSum (on-the-fly llvm.wasm compile) ===");
		const t1 = performance.now();
		await client.send({
			cmd: "start",
			metaData: TWO_SUM_META,
			code: TWO_SUM_CODE,
			testCase: "[2,7,11,15]\n9",
			breakpoints: [7],
		});

		const tsStop1 = await client.recv();
		console.log(`  stop1 (compile+link+load+run: ${(performance.now() - t1).toFixed(0)} ms):`, JSON.stringify(tsStop1));
		assert.equal(tsStop1.event, "stopped");
		assert.equal(tsStop1.line, 7);
		assert.equal(tsStop1.function, "twoSum");
		assert.equal(tsStop1.locals.i, 0);
		assert.deepEqual(tsStop1.locals.nums, [2, 7, 11, 15]);
		assert.deepEqual(tsStop1.locals.seen, {});
		assert.equal(tsStop1.stdout, "checking 0:2\n");

		await client.send({ cmd: "eval", expr: "target - nums[i]" });
		const tsEval = await client.recv();
		console.log("  eval 'target - nums[i]':", JSON.stringify(tsEval));
		assert.equal(tsEval.event, "evalResult");
		assert.equal(tsEval.result, 7);

		const tStep = performance.now();
		await client.send({ cmd: "stepOver" });
		const tsStep = await client.recv();
		console.log(`  stepOver (${(performance.now() - tStep).toFixed(0)} ms):`, JSON.stringify(tsStep));
		assert.equal(tsStep.event, "stopped");
		assert.equal(tsStep.line, 8);
		assert.equal(tsStep.locals.need, 7);

		await client.send({ cmd: "continue" });
		const tsStop2 = await client.recv();
		console.log("  stop2 (iter 2):", JSON.stringify(tsStop2));
		assert.equal(tsStop2.event, "stopped");
		assert.equal(tsStop2.line, 7);
		assert.equal(tsStop2.locals.i, 1);
		assert.deepEqual(tsStop2.locals.seen, { "2": 0 });
		assert.equal(tsStop2.stdout, "checking 0:2\nchecking 1:7\n");

		await client.send({ cmd: "continue" });
		const tsExit = await client.recv();
		console.log("  exited:", JSON.stringify(tsExit));
		assert.equal(tsExit.event, "exited");
		assert.deepEqual(tsExit.returnValue, [0, 1]);
		assert.equal(tsExit.error, null);

		// ---------------------------------------------------------------
		// Test 2: invertTree (REAL on-the-fly WASI compile + warm reload in SAME GDB, TreeNode* locals + eval + exited)
		// ---------------------------------------------------------------
		console.log("\n=== Test 2: invertTree (TreeNode*, on-the-fly llvm.wasm compile + warm GDB reload) ===");
		const t2 = performance.now();
		await client.send({
			cmd: "start",
			metaData: INVERT_TREE_META,
			code: INVERT_TREE_CODE,
			testCase: "[4,2,7,1,3,6,9]",
			breakpoints: [5],
		});

		const invStop1 = await client.recv();
		console.log(`  stop1 (warm compile+link+reload+run: ${(performance.now() - t2).toFixed(0)} ms):`, JSON.stringify(invStop1));
		assert.equal(invStop1.event, "stopped");
		assert.equal(invStop1.line, 5);
		assert.equal(invStop1.function, "invertTree");
		assert.deepEqual(invStop1.locals.root, {
			$type: "TreeNode",
			val: 4,
			tree: [4, 2, 7, 1, 3, 6, 9],
		});

		await client.send({ cmd: "eval", expr: "root->left" });
		const invEval = await client.recv();
		console.log("  eval 'root->left':", JSON.stringify(invEval));
		assert.equal(invEval.event, "evalResult");
		assert.deepEqual(invEval.result, {
			$type: "TreeNode",
			val: 2,
			tree: [2, 1, 3],
		});

		// Step into recursive call on root->left (val=2)
		await client.send({ cmd: "continue" });
		const invStop2 = await client.recv();
		console.log("  stop2 (recursive left):", JSON.stringify(invStop2));
		assert.equal(invStop2.event, "stopped");
		assert.equal(invStop2.line, 5);
		assert.deepEqual(invStop2.locals.root, {
			$type: "TreeNode",
			val: 2,
			tree: [2, 1, 3],
		});

		// Continue through remaining recursive calls until exited
		let invExit;
		for (let guard = 0; guard < 20; guard++) {
			await client.send({ cmd: "continue" });
			const ev = await client.recv();
			if (ev.event === "exited") {
				invExit = ev;
				break;
			}
			assert.equal(ev.event, "stopped");
		}
		console.log("  exited:", JSON.stringify(invExit));
		assert.ok(invExit, "invertTree did not exit");
		assert.equal(invExit.event, "exited");
		assert.deepEqual(invExit.returnValue, [4, 7, 2, 9, 6, 3, 1]);
		assert.equal(invExit.error, null);

		await client.send({ cmd: "quit" });
		await client.close();
		const exitStatus = await proc.ended;
		const stderr = await stderrPromise;
		if (stderr.trim()) console.log("[daemon stderr]:", stderr.trim());
		assert.equal(exitStatus.type, "exit", `unexpected daemon end: ${JSON.stringify(exitStatus)}`);
		assert.equal(exitStatus.code, 0, `gdb_daemon exited with ${exitStatus.code}`);
		console.log("\nALL UNIFIED C++ PROTOCOL CHECKS PASSED!");
	} finally {
		try {
			wasi.close();
		} catch {}
		try {
			await vm.stop?.();
		} catch {}
	}
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
