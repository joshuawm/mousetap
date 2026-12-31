// SPDX-License-Identifier: Apache-2.0
// Verification of unified JSON debug protocol for C++ resident GDB daemon inside unkernel.

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sdk, kernel } from "../scripts/sdk.mjs";
const { prepareWasiModule, createKernel, openDisk, serveWasiPrograms, nodeFs } = sdk;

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

	recvWithTimeout(ms, label = "event") {
		return Promise.race([
			this.recv(),
			new Promise((_, rej) =>
				setTimeout(() => rej(new Error(`Timeout after ${ms} ms waiting for ${label}`)), ms)
			).then((v) => {
				throw new Error(`Timeout after ${ms} ms waiting for ${label}`);
			}),
		]);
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
        visited.push_back(root->val);
        TreeNode* left = invertTree(root->left);
        TreeNode* right = invertTree(root->right);
        root->left = right;
        root->right = left;
        return root;
    }
private:
    vector<int> visited;
};
`;

const BROKEN_META = {
	name: "badSum",
	params: [
		{ name: "nums", type: "integer[]" },
		{ name: "target", type: "integer" },
	],
	return: { type: "integer[]" },
};

// Error on user line 4 (int x = ;) plus one on user line 5.
const BROKEN_CODE = `class Solution {
public:
    vector<int> badSum(vector<int>& nums, int target) {
        int x = ;
        return  nums;
    }
};
`;

const STL_STEP_META = {
	name: "stlUser",
	params: [{ name: "nums", type: "integer[]" }],
	return: { type: "integer[]" },
};

// stepInto over sort + push_back must stay in user code (never enter STL,
// never run to exit).
const STL_STEP_CODE = `class Solution {
public:
    vector<int> stlUser(vector<int>& nums) {

        vector<int> out;
        for (int x : nums) {
            out.push_back(x * 2);
        }
        sort(out.begin(), out.end());
        return out;
    }
};
`;

const DOUBLE_META = {
	name: "mulDouble",
	params: [
		{ name: "a", type: "double" },
		{ name: "b", type: "double" },
	],
	return: { type: "double" },
};

const DOUBLE_CODE = `class Solution {
public:
    double mulDouble(double a, double b) {
        double r = a * b;
        return r;
    }
};
`;

const LOOP_META = {
	name: "spin",
	params: [],
	return: { type: "void" },
};

const LOOP_CODE = `class Solution {
public:
    void spin() {
        volatile unsigned long long i = 0;
        while (true) {
            i++;
        }
    }
};
`;

const MERGE_RUN = {
	cmd: "start",
	metaData: {
		name: "merge",
		params: [
			{ name: "nums1", type: "integer[]" },
			{ name: "m", type: "integer" },
			{ name: "nums2", type: "integer[]" },
			{ name: "n", type: "integer" },
		],
		return: { type: "void" },
	},
	code: `class Solution {
public:
    void merge(vector<int>& nums1, int m, vector<int>& nums2, int n) {
        int left = 0;
        int right = 0;
        int pos = 0;
        vector<int> stack;

        while (left < m && right < n) {
            if (nums1[left] < nums2[right] && stack.empty()) {
                stack.erase(stack.begin());
            }
            stack.push_back(nums1[pos]);
            break;
        }
    }
};`,
	testCase: "[1,2,3,0,0,0]\n3\n[2,5,6]\n3",
	breakpoints: [],
};

const integer = value => ({ k: "int", v: String(value) });
const tree = (...values) => ({ k: "tree", val: integer(values[0]), nodes: values.map(integer) });

async function verifyStringVectors(client) {
	const words = Array.from({ length: 642 }, (_, index) => `word-${index}`);
	words[0] = "猫";
	words[1] = "";
	words[2] = 'a"b';
	words[3] = "x".repeat(100);
	const stringValue = v => ({ k: "str", t: "std::string", v });
	await client.send({
		cmd: "start",
		metaData: {
			name: "countWords",
			params: [{ name: "words", type: "string[]" }],
			return: { type: "integer" },
		},
		code: `class Solution {
public:
    int countWords(const vector<string>& words) {
        vector<pair<string, int>> matches{{words.front(), 7}};
        unordered_map<string, int> counts{{words.back(), 1}};
        multimap<string, int> duplicates;
        for (int i = 0; i < 65; ++i) duplicates.emplace("key", i);
        auto tupleValues = make_tuple(${Array.from({ length: 33 }, (_, i) => i).join(", ")});
        vector<vector<vector<vector<int>>>> deep{{{{7}}}};
        array<string, 2> fixed{{words.front(), words.back()}};
        vector<bool> bits(20001);
        bits[1] = bits[64] = bits.back() = true;
        unordered_map<int, int> large;
        for (int i = 0; i <= 10000; ++i) large[i] = i + 1;
        deque<int> pending(20001, 5);
        return words.size();
    }
};`,
		testCase: JSON.stringify(words),
		breakpoints: [16],
	});
	const stop = await client.recv();
	assert.equal(stop.event, "stopped", stop.error);
	const { words: local, matches, counts } = stop.locals;
	assert.equal(local.k, "seq");
	assert.match(local.t, /std::vector<std::string>/);
	assert.equal(local.len, words.length);
	assert.deepEqual(local.items, words.slice(0, 32).map(stringValue));
	assert.ok(local.ref > 0);
	assert.deepEqual(matches.items[0].fields, [["first", stringValue(words[0])], ["second", integer(7)]]);
	assert.equal(counts.k, "map");
	assert.deepEqual(counts.entries, [[stringValue(words.at(-1)), integer(1)]]);
	const { duplicates, tupleValues, deep, fixed, bits, large, pending } = stop.locals;
	assert.equal(bits.len, 20001);
	assert.deepEqual(bits.items.slice(0, 2), [{ k: "bool", v: false }, { k: "bool", v: true }]);
	assert.equal(large.len, 10001);
	assert.equal(large.entries.length, 32);
	for (const [key, value] of large.entries) assert.deepEqual(value, integer(Number(key.v) + 1));
	assert.equal(pending.len, 20001);
	assert.equal(duplicates.k, "map");
	assert.equal(duplicates.len, 65);
	assert.deepEqual(duplicates.entries[0], [stringValue("key"), integer(0)]);
	assert.equal(tupleValues.sub, "tuple");
	assert.equal(tupleValues.len, 33);
	assert.deepEqual(deep.items[0].items[0].items[0].items, [integer(7)]);
	assert.deepEqual(fixed.items, [stringValue(words[0]), stringValue(words.at(-1))]);
	for (const [ref, start, expected] of [
		[duplicates.ref, 64, { entries: [[stringValue("key"), integer(64)]] }],
		[tupleValues.ref, 32, { items: [integer(32)] }],
		[bits.ref, 20000, { items: [{ k: "bool", v: true }] }],
		[pending.ref, 20000, { items: [integer(5)] }],
	]) {
		assert.ok(ref > 0);
		await client.send({ cmd: "expand", ref, start, count: 32, reqId: start });
		const page = await client.recv();
		assert.equal(page.event, "expandResult");
		assert.equal(page.ref, ref);
		assert.deepEqual(page.value.entries ?? page.value.items, expected.entries ?? expected.items);
	}

	await client.send({ cmd: "eval", expr: "words" });
	const watch = await client.recv();
	assert.equal(watch.event, "evalResult");
	assert.equal(watch.result.k, "seq");
	assert.deepEqual(watch.result.items, local.items);
	assert.ok(watch.result.ref > 0);
	for (const [ref, start] of [[local.ref, 32], [watch.result.ref, 640]]) {
		await client.send({ cmd: "expand", ref, start, count: 32, reqId: start });
		const page = await client.recv();
		assert.equal(page.event, "expandResult");
		assert.equal(page.reqId, start);
		assert.equal(page.ref, ref);
		assert.equal(page.value.k, "seq");
		assert.equal(page.value.len, words.length);
		assert.deepEqual(page.value.items, words.slice(start, start + 32).map(stringValue));
	}
	await client.send({ cmd: "continue" });
	const exit = await client.recv();
	assert.equal(exit.event, "exited");
	assert.equal(exit.returnValue, words.length);
}

async function main() {
	const t0 = performance.now();
	const erofsPath = process.env.LANG_CPP_EROFS || path.resolve(__dirname, "../assets/lang-cpp.erofs");
	const useLiveScripts = process.env.LC_VERIFY_LIVE === "1";
	const mounts = useLiveScripts
		? { "/mnt/live-cpp": { fs: nodeFs(__dirname), readOnly: true } }
		: {};
	const distro = await openDisk(erofsPath, { readOnly: true });
	const vm = await createKernel({
		kernel,
		distro,
		mounts,
	});
	const llvmDrPath = path.resolve(__dirname, "../assets/llvm.wasm.dr");
	let hostLlvm = null;
	const fsMod = await import("node:fs");
	if (fsMod.existsSync(llvmDrPath)) {
		const { inflateRawSync } = await import("node:zlib");
		hostLlvm = await prepareWasiModule(inflateRawSync(fsMod.readFileSync(llvmDrPath)));
	}
	const wasi = serveWasiPrograms(
		vm.vsock,
		{ hostModules: { llvm: hostLlvm } },
	);

	try {
		const uname = await vm.exec("uname", ["-a"]);
		console.log(`[boot] ${uname.stdout.trim()} (${(performance.now() - t0).toFixed(0)} ms)`);

		if (useLiveScripts) {
			// Overlay the working-tree scripts onto the image copies so the
			// newest daemon can be verified before rebuilding lang-cpp.erofs.
			const inj = await vm.exec(
				"sh",
				["-c", "cp /mnt/live-cpp/gdb_daemon.py /mnt/live-cpp/harness_cpp.py /mnt/live-cpp/stl_inspect.py /opt/lc-debug/ && chmod 755 /opt/lc-debug/gdb_daemon.py && chmod 644 /opt/lc-debug/harness_cpp.py /opt/lc-debug/stl_inspect.py && echo INJECT-OK"],
				{ user: "root" }
			);
			if (!inj.stdout.includes("INJECT-OK")) {
				throw new Error(`live script injection failed: ${inj.stdout} ${inj.stderr}`);
			}
			console.log("[verify] injected live cpp-clang scripts over image copies");
		}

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
		assert.deepEqual(tsStop1.locals.i, integer(0));
		assert.equal(tsStop1.locals.nums.k, "seq");
		assert.deepEqual(tsStop1.locals.nums.items, [2, 7, 11, 15].map(integer));
		assert.equal(tsStop1.locals.seen.k, "map");
		assert.deepEqual(tsStop1.locals.seen.entries, []);
		assert.equal(tsStop1.stdout, "checking 0:2\n");

		await client.send({ cmd: "eval", expr: "target - nums[i]" });
		const tsEval = await client.recv();
		console.log("  eval 'target - nums[i]':", JSON.stringify(tsEval));
		assert.equal(tsEval.event, "evalResult");
		assert.deepEqual(tsEval.result, integer(7));

		const tStep = performance.now();
		await client.send({ cmd: "stepOver" });
		const tsStep = await client.recv();
		console.log(`  stepOver (${(performance.now() - tStep).toFixed(0)} ms):`, JSON.stringify(tsStep));
		assert.equal(tsStep.event, "stopped");
		assert.equal(tsStep.line, 8);
		assert.deepEqual(tsStep.locals.need, integer(7));

		await client.send({ cmd: "continue" });
		const tsStop2 = await client.recv();
		console.log("  stop2 (iter 2):", JSON.stringify(tsStop2));
		assert.equal(tsStop2.event, "stopped");
		assert.equal(tsStop2.line, 7);
		assert.deepEqual(tsStop2.locals.i, integer(1));
		assert.deepEqual(tsStop2.locals.seen.entries, [[integer(2), integer(0)]]);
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
			breakpoints: [6],
		});

		const invStop1 = await client.recv();
		console.log(`  stop1 (warm compile+link+reload+run: ${(performance.now() - t2).toFixed(0)} ms):`, JSON.stringify(invStop1));
		assert.equal(invStop1.event, "stopped");
		assert.equal(invStop1.line, 6);
		assert.equal(invStop1.function, "invertTree");
		assert.partialDeepStrictEqual(invStop1.locals.root, tree(4, 2, 7, 1, 3, 6, 9));
		assert.deepEqual(invStop1.locals["this->visited"].items, [integer(4)]);

		await client.send({ cmd: "eval", expr: "root->left" });
		const invEval = await client.recv();
		console.log("  eval 'root->left':", JSON.stringify(invEval));
		assert.equal(invEval.event, "evalResult");
		assert.partialDeepStrictEqual(invEval.result, tree(2, 1, 3));

		// Step into recursive call on root->left (val=2)
		await client.send({ cmd: "continue" });
		const invStop2 = await client.recv();
		console.log("  stop2 (recursive left):", JSON.stringify(invStop2));
		assert.equal(invStop2.event, "stopped");
		assert.equal(invStop2.line, 6);
		assert.partialDeepStrictEqual(invStop2.locals.root, tree(2, 1, 3));
		assert.deepEqual(invStop2.locals["this->visited"].items, [integer(4), integer(2)]);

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

		// ---------------------------------------------------------------
		// Test 3: compile error reported with USER-relative line numbers
		// ---------------------------------------------------------------
		console.log("\n=== Test 3: compile error line remapping ===");
		const t3 = performance.now();
		await client.send({
			cmd: "start",
			metaData: BROKEN_META,
			code: BROKEN_CODE,
			testCase: "[1,2]\n3",
			breakpoints: [],
		});
		const badEv = await client.recv();
		console.log(`  compile error (${(performance.now() - t3).toFixed(0)} ms):`, JSON.stringify(badEv));
		assert.equal(badEv.event, "exited");
		assert.ok(badEv.error && badEv.error.startsWith("CompileError"), badEv.error);
		// User line 4 must be reported as sol.cpp:4 (not sol.cpp:50/51).
		assert.ok(/sol\.cpp:4/.test(badEv.error), `expected sol.cpp:4 in: ${badEv.error}`);
		assert.ok(!/sol\.\w+:5[0-9]:/.test(badEv.error), `harness-absolute line leaked: ${badEv.error}`);
		assert.ok(!/sol_\w+\.cpp/.test(badEv.error), `internal file name leaked: ${badEv.error}`);

		// ---------------------------------------------------------------
		// Test 4: breakpoint on a blank line moves to the next code line
		// ---------------------------------------------------------------
		console.log("\n=== Test 4: breakpoint on blank line (line 4) ===");
		const t4 = performance.now();
		await client.send({
			cmd: "start",
			metaData: STL_STEP_META,
			code: STL_STEP_CODE,
			testCase: "[3,1,2]",
			breakpoints: [4], // blank line between { and the for loop
		});
		const blStop = await client.recv();
		console.log(`  stop1 (${(performance.now() - t4).toFixed(0)} ms):`, JSON.stringify(blStop));
		assert.equal(blStop.event, "stopped");
		// Must land on the next line that has code (5), not run past it.
		assert.equal(blStop.line, 5, `expected line 5, got ${JSON.stringify(blStop)}`);
		assert.equal(blStop.function, "stlUser");

		console.log("\n=== Test 5: vector<string> locals, watch and expansion ===");
		await verifyStringVectors(client);
		const nodes = Array.from({ length: 1001 }, (_, i) => i);
		for (const type of ["ListNode", "TreeNode"]) {
			await client.send({
				cmd: "start",
				metaData: { name: "echo", params: [{ name: "x", type }], return: { type } },
				code: `class Solution { public: ${type}* echo(${type}* x) { return x; } };`,
				testCase: JSON.stringify(nodes),
				breakpoints: [],
			});
			const result = await client.recv();
			assert.equal(result.event, "exited");
			assert.equal(result.error, null);
			assert.deepEqual(result.returnValue, nodes);
		}

		// ---------------------------------------------------------------
		// Test 6: double return value round-trips exactly
		// ---------------------------------------------------------------
		console.log("\n=== Test 6: double return value ===");
		await client.send({
			cmd: "start",
			metaData: DOUBLE_META,
			code: DOUBLE_CODE,
			testCase: "0.1\n3",
			breakpoints: [4],
		});
		const dblStop = await client.recv();
		console.log("  stop:", JSON.stringify(dblStop));
		assert.equal(dblStop.event, "stopped");
		assert.equal(dblStop.line, 4);
		// Line 4 is `double r = a * b;` — r is not initialized yet at the stop.
		assert.deepEqual(dblStop.locals.a, { k: "float", v: 0.1 });
		assert.deepEqual(dblStop.locals.b, { k: "float", v: 3 });
		await client.send({ cmd: "eval", expr: "a * b" });
		const dblEval = await client.recv();
		console.log("  eval 'a * b':", JSON.stringify(dblEval));
		assert.equal(dblEval.event, "evalResult");
		assert.deepEqual(dblEval.result, { k: "float", v: 0.30000000000000004 });
		await client.send({ cmd: "continue" });
		const dblExit = await client.recv();
		console.log("  exited:", JSON.stringify(dblExit));
		assert.equal(dblExit.event, "exited");
		assert.equal(dblExit.returnValue, 0.30000000000000004);
		assert.equal(dblExit.error, null);

		// ---------------------------------------------------------------
		// Test 7: `start` while an infinite loop is running interrupts it
		// and begins a fresh session on the same resident daemon.
		// ---------------------------------------------------------------
		console.log("\n=== Test 7: start-while-running interrupts and restarts ===");
		const t7 = performance.now();
		await client.send({
			cmd: "start",
			metaData: LOOP_META,
			code: LOOP_CODE,
			testCase: "",
			breakpoints: [],
		});
		await new Promise((r) => setTimeout(r, 2000)); // let it spin
		// A new start must interrupt the spinning program (no stopped event is
		// emitted for it) and run the new session to completion.
		await client.send({
			cmd: "start",
			metaData: DOUBLE_META,
			code: DOUBLE_CODE,
			testCase: "6\n7",
			breakpoints: [],
		});
		const restartEv = await client.recv();
		console.log(`  next event after start-while-running (${(performance.now() - t7).toFixed(0)} ms):`, JSON.stringify(restartEv));
		assert.equal(restartEv.event, "exited", `expected exited for new session, got ${JSON.stringify(restartEv)}`);
		assert.equal(restartEv.returnValue, 42, `wrong return after restart: ${JSON.stringify(restartEv)}`);
		assert.equal(restartEv.error, null);

		// The daemon still works after the interrupt: one more warm session.
		await client.send({
			cmd: "start",
			metaData: DOUBLE_META,
			code: DOUBLE_CODE,
			testCase: "1.5\n2",
			breakpoints: [4],
		});
		const afterStop = await client.recv();
		console.log("  post-interrupt stop:", JSON.stringify(afterStop));
		assert.equal(afterStop.event, "stopped");
		assert.equal(afterStop.line, 4);

		console.log("\n=== Test 8: corrupt vector crash and restart after GDB exit ===");
		await client.send(MERGE_RUN);
		const crash = await client.recvWithTimeout(30000, "merge crash");
		assert.equal(crash.event, "exited");
		assert.match(crash.error, /SIGSEGV/);
		assert.equal(crash.locals.stack.k, "unavail");
		assert.equal(crash.locals.nums1.len, 6);
		const retry = { ...MERGE_RUN, breakpoints: [9] };
		await client.send(retry);
		const mergeStop = await client.recvWithTimeout(10000, "merge after crash");
		assert.equal(mergeStop.event, "stopped");
		assert.equal(mergeStop.line, 9);
		await client.send({ cmd: "stop" });
		assert.equal((await client.recvWithTimeout(5000, "stop merge")).event, "cancelled");
		const killed = await vm.exec("killall", ["-9", "gdb"]);
		assert.equal(killed.exitCode, 0, killed.stderr);
		await client.send(retry);
		const recovered = await client.recvWithTimeout(30000, "merge with fresh GDB");
		assert.equal(recovered.event, "stopped");
		assert.equal(recovered.line, 9);
		assert.equal(recovered.locals.stack.len, 0);
		assert.deepEqual(recovered.locals.nums2.items, [2, 5, 6].map(integer));

		// ---------------------------------------------------------------
		// Test 9: stepInto over push_back / sort never enters STL code
		// (runs last: the gdb inline-skip path is the slowest test)
		// ---------------------------------------------------------------
		console.log("\n=== Test 9: stepInto stays in user code over STL calls ===");
		await client.send({
			cmd: "start",
			metaData: STL_STEP_META,
			code: STL_STEP_CODE,
			testCase: "[3,1,2]",
			breakpoints: [4],
		});
		const t9 = performance.now();
		const stepStart = await client.recvWithTimeout(180000, "Test 9 initial stop");
		console.log(`  stop1 (${(performance.now() - t9).toFixed(0)} ms):`, JSON.stringify(stepStart));
		assert.equal(stepStart.event, "stopped");
		assert.equal(stepStart.line, 5);
		const stepLog = [];
		const sourceLine = text => STL_STEP_CODE.split("\n").findIndex(line => line.includes(text)) + 1;
		for (let guard = 0; guard < 30; guard++) {
			await client.send({ cmd: "stepInto" });
			const ev = await client.recvWithTimeout(300000, `stepInto #${guard + 1} response`);
			assert.equal(ev.event, "stopped", `stepInto failed: ${JSON.stringify(ev)}`);
			assert.ok(
				ev.line >= 3 && ev.line <= 10,
				`stepped out of user code: line ${ev.line} (fn ${ev.function}) after ${JSON.stringify(stepLog)}`
			);
			assert.equal(ev.function, "stlUser", `entered non-user frame ${ev.function}`);
			stepLog.push(ev.line);
			if (ev.line === sourceLine("return out;")) break;
		}
		console.log("  step sequence:", stepLog.join(" -> "));
		assert.ok(stepLog.includes(sourceLine("out.push_back")), `push_back line not visited: ${stepLog.join(",")}`);
		assert.ok(stepLog.includes(sourceLine("sort(")), `sort line not visited: ${stepLog.join(",")}`);

		// finish: continue -> exited with sorted doubled values
		await client.send({ cmd: "continue" });
		const stlExit = await client.recv();
		console.log("  exited:", JSON.stringify(stlExit));
		assert.equal(stlExit.event, "exited");
		assert.deepEqual(stlExit.returnValue, [2, 4, 6]);
		assert.equal(stlExit.error, null);

		// ---------------------------------------------------------------
		// Test 8: `quit` while an infinite loop runs ends the daemon
		// cleanly (exit 0) instead of hanging forever.
		// ---------------------------------------------------------------
		console.log("\n=== Test 8: quit-while-running ends the daemon ===");
		const t8 = performance.now();
		await client.send({
			cmd: "start",
			metaData: LOOP_META,
			code: LOOP_CODE,
			testCase: "",
			breakpoints: [],
		});
		await new Promise((r) => setTimeout(r, 2000)); // let it spin
		await client.send({ cmd: "quit" });
		await client.close();
		const exitStatus = await proc.ended;
		const stderr = await stderrPromise;
		if (stderr.trim()) console.log("[daemon stderr]:", stderr.trim());
		console.log(`  daemon ended after quit-during-run (${(performance.now() - t8).toFixed(0)} ms):`, JSON.stringify(exitStatus));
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
