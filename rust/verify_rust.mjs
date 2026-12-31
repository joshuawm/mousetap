// SPDX-License-Identifier: Apache-2.0
// Verification of the Rust resident GDB daemon (gdb_daemon.py --lang rust)
// inside unkernel, speaking the Unified JSON Debug Protocol — the Rust
// counterpart of cpp-clang/verify_unified.mjs.
//
// Boots assets/lang-rust.erofs (WASI rustc + gdb + rust-gdb printers),
// starts the daemon, then runs: twoSum (BP + locals + eval + step + continue
// -> [0,1]), invertTree (TreeNode locals -> [4,7,2,9,6,3,1]), reverseList,
// compile error with user line, borrow-checker error, panic with user line,
// start-while-running and quit-while-running.
//
// Run: node rust/verify_rust.mjs   (from /data/lc-debug; needs the unkernel
// SDK at /data/unkernel and assets/lang-rust.erofs).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { sdk, kernel } from "../scripts/sdk.mjs";
const { prepareWasiModule, createKernel, openDisk, serveWasiPrograms, nodeFs } = sdk;

import { validateDVal, validateLocals } from "../src/protocol/dval.js";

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
			),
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

const TWO_SUM_CODE = `impl Solution {
    pub fn two_sum(nums: Vec<i32>, target: i32) -> Vec<i32> {
        let mut map: HashMap<i32, i32> = HashMap::new();
        for (i, &num) in nums.iter().enumerate() {
            let complement = target - num;
            if let Some(&j) = map.get(&complement) {
                return vec![j, i as i32];
            }
            map.insert(num, i as i32);
        }
        vec![]
    }
}
`;

const INVERT_TREE_META = {
	name: "invertTree",
	params: [{ name: "root", type: "TreeNode" }],
	return: { type: "TreeNode" },
};

const INVERT_TREE_CODE = `impl Solution {
    pub fn invert_tree(root: Option<Rc<RefCell<TreeNode>>>) -> Option<Rc<RefCell<TreeNode>>> {
        match root {
            None => None,
            Some(rc) => {
                let left = rc.borrow().left.clone();
                let right = rc.borrow().right.clone();
                {
                    let mut n = rc.borrow_mut();
                    n.left = Self::invert_tree(right.clone());
                    n.right = Self::invert_tree(left.clone());
                }
                Some(rc)
            }
        }
    }
}
`;

const REVERSE_LIST_META = {
	name: "reverseList",
	params: [{ name: "head", type: "ListNode" }],
	return: { type: "ListNode" },
};

const REVERSE_LIST_CODE = `impl Solution {
    pub fn reverse_list(head: Option<Box<ListNode>>) -> Option<Box<ListNode>> {
        let mut prev: Option<Box<ListNode>> = None;
        let mut curr = head;
        while let Some(mut node) = curr {
            let next = node.next.take();
            node.next = prev.take();
            prev = Some(node);
            curr = next;
        }
        prev
    }
}
`;

const BROKEN_META = {
	name: "badSum",
	params: [
		{ name: "nums", type: "integer[]" },
		{ name: "target", type: "integer" },
	],
	return: { type: "integer[]" },
};

// Type error on user line 3 (E0308).
const BROKEN_CODE = `impl Solution {
    pub fn bad_sum(nums: Vec<i32>, target: i32) -> Vec<i32> {
        let x: i32 = "oops";
        vec![]
    }
}
`;

const BORROW_META = {
	name: "badBorrow",
	params: [],
	return: { type: "integer" },
};

// Borrow-checker error (E0502) on user line 5.
const BORROW_CODE = `impl Solution {
    pub fn bad_borrow() -> i32 {
        let mut s = String::from("hi");
        let r1 = &s;
        let r2 = &mut s;
        (r1.len() + r2.len()) as i32
    }
}
`;

const PANIC_META = {
	name: "panicIndex",
	params: [{ name: "nums", type: "integer[]" }],
	return: { type: "integer[]" },
};

// Index out of bounds panic on user line 3.
const PANIC_CODE = `impl Solution {
    pub fn panic_index(nums: Vec<i32>) -> Vec<i32> {
        let x = nums[10];
        vec![x]
    }
}
`;

const LOOP_META = { name: "spin", params: [], return: { type: "void" } };

const LOOP_CODE = `impl Solution {
    pub fn spin() -> () {
        let mut i: u64 = 0;
        loop {
            i += 1;
        }
    }
}
`;

async function main() {
	const t0 = performance.now();
	const erofsPath = process.env.LANG_RUST_EROFS || path.resolve(__dirname, "../assets/lang-rust.erofs");
	// The image bundles the daemon scripts; LC_VERIFY_LIVE=1 overlays the
	// working-tree copies (cpp-clang/gdb_daemon.py, rust/harness_rust.py,
	// rust/rust_inspect.py) so the newest daemon can be verified before a
	// rebuild — same scheme as cpp-clang/verify_unified.mjs.
	const useLiveScripts = process.env.LC_VERIFY_LIVE === "1";
	const CPP_DIR = path.resolve(__dirname, "..", "cpp-clang");
	const LIVE_WORK = "/tmp/lc-rust-verify-work";
	fs.mkdirSync(LIVE_WORK, { recursive: true });
	const mounts = {
		"/mnt/live-rust": { fs: nodeFs(__dirname), readOnly: true },
		"/mnt/live-cpp": { fs: nodeFs(CPP_DIR), readOnly: true },
		"/work": { fs: nodeFs(LIVE_WORK), readOnly: false },
	};
	const ASSETS = path.resolve(__dirname, "../assets");
	const rustcDr = path.join(ASSETS, "rustc.wasm.dr");
	const llvmDr = path.join(ASSETS, "llvm.wasm.dr");
	const [hostRustc, hostLlvm] = await Promise.all([
		fs.existsSync(rustcDr) ? prepareWasiModule(zlib.inflateRawSync(fs.readFileSync(rustcDr))) : null,
		fs.existsSync(llvmDr) ? prepareWasiModule(zlib.inflateRawSync(fs.readFileSync(llvmDr))) : null,
	]);
	const distro = await openDisk(erofsPath, { readOnly: true });
	const vm = await createKernel({ kernel, distro, mounts });
	const wasi = serveWasiPrograms(vm.vsock, {
		hostModules: { llvm: hostLlvm, rustc: hostRustc },
	});
	const stderrPromise = { text: "" };

	try {
		const uname = await vm.exec("uname", ["-a"]);
		console.log(`[boot] ${uname.stdout.trim()} (${(performance.now() - t0).toFixed(0)} ms)`);

		if (useLiveScripts) {
			// Overlay the working-tree scripts onto the image copies so the
			// newest daemon can be verified before rebuilding lang-rust.erofs.
			const inj = await vm.exec(
				"sh",
				["-c", "mkdir -p /opt/lc-debug && cp /mnt/live-cpp/gdb_daemon.py /mnt/live-rust/harness_rust.py /mnt/live-rust/rust_inspect.py /opt/lc-debug/ && chmod 755 /opt/lc-debug/gdb_daemon.py && chmod 644 /opt/lc-debug/harness_rust.py /opt/lc-debug/rust_inspect.py && echo INJECT-OK"],
				{ user: "root" }
			);
			if (!inj.stdout.includes("INJECT-OK")) {
				throw new Error(`live script injection failed: ${inj.stdout} ${inj.stderr}`);
			}
			// The daemon imports harness_rust/rust_inspect from ../rust relative
			// to cpp-clang, and the image daemon is at /opt/lc-debug; the injected
			// copies land next to it, which the daemon's fallback path covers.
			console.log("[verify] injected live rust scripts over image copies");
		}


		// Start resident GDB daemon in Rust mode.
		const tCold = performance.now();
		const proc = await vm.spawn(
			"python3",
			["-u", "/opt/lc-debug/gdb_daemon.py", "--lang", "rust"],
			{ pty: false, env: { LC_CPP_TIME_LIMIT: "15" } }
		);
		const stderrP = drainStream(proc.stderr);
		const client = new JsonLineClient(proc);

		const readyEv = await client.recv();
		console.log(`[daemon] ready in ${(performance.now() - tCold).toFixed(0)} ms:`, JSON.stringify(readyEv));
		assert.equal(readyEv.event, "ready");

		// ---------------------------------------------------------------
		// Test 1: twoSum — compile (WASI rustc), breakpoint, locals, eval,
		// stepOver, continue -> exited [0,1]
		// ---------------------------------------------------------------
		console.log("\n=== Test 1: twoSum (WASI rustc compile + GDB session) ===");
		const t1 = performance.now();
		await client.send({
			cmd: "start",
			metaData: TWO_SUM_META,
			code: TWO_SUM_CODE,
			testCase: "[2,7,11,15]\n9",
			breakpoints: [8],
		});

		const tsStop1 = await client.recvWithTimeout(600000, "twoSum first stop");
		console.log(`  stop1 (compile+load+run: ${(performance.now() - t1).toFixed(0)} ms):`, JSON.stringify(tsStop1).slice(0, 300));
		assert.equal(tsStop1.event, "stopped", JSON.stringify(tsStop1).slice(0, 400));
		assert.equal(tsStop1.line, 9);
		assert.equal(tsStop1.function, "two_sum");
		assert.deepEqual(validateLocals(tsStop1.locals), []);
		assert.deepEqual(tsStop1.locals.nums.items.map((x) => x.v), ["2", "7", "11", "15"]);
		assert.equal(tsStop1.locals.map.k, "map");
		assert.equal(tsStop1.locals.map.len, 0);
		assert.equal(tsStop1.locals.i.v, "0");
		assert.equal(tsStop1.locals.target.v, "9");

		await client.send({ cmd: "eval", expr: "target - num" });
		const tsEval = await client.recv();
		console.log("  eval 'target - num':", JSON.stringify(tsEval));
		assert.equal(tsEval.event, "evalResult");
		assert.deepEqual(validateDVal(tsEval.result), []);
		assert.equal(tsEval.result.v, "7");

		const tStep = performance.now();
		await client.send({ cmd: "stepOver" });
		const tsStep = await client.recvWithTimeout(300000, "twoSum stepOver");
		console.log(`  stepOver (${(performance.now() - tStep).toFixed(0)} ms):`, JSON.stringify(tsStep).slice(0, 260));
		assert.equal(tsStep.event, "stopped");
		// rustc 1.83 (image) attributes the loop-head stop to the `for` line
		// (4) or its body (5) depending on the line table; both are the next
		// stop after the insert, on the next iteration (i == 1).
		assert.ok(tsStep.line === 4 || tsStep.line === 5, `stepOver line ${tsStep.line}`);
		// At the `for` head (line 4, rustc 1.83 line table) the loop variable
		// may not be in scope yet; the advanced `map` proves the iteration.
		if (tsStep.locals.i !== undefined) {
			assert.equal(tsStep.locals.i.v, "1");
		}
		assert.deepEqual(tsStep.locals.map.entries, [[{ k: "int", v: "2" }, { k: "int", v: "0" }]]);

		// i=1 finds the answer and returns: run to exit.
		await client.send({ cmd: "continue" });
		const tsExit = await client.recvWithTimeout(300000, "twoSum exit");
		console.log("  exited:", JSON.stringify(tsExit).slice(0, 260));
		assert.equal(tsExit.event, "exited");
		assert.deepEqual(tsExit.returnValue, [0, 1]);
		assert.equal(tsExit.error, null);

		const words = Array.from({ length: 65 }, (_, i) => "猫-" + i);
		await client.send({
			cmd: "start",
			metaData: { name: "count", params: [{ name: "x", type: "string[]" }], return: { type: "integer" } },
			code: `impl Solution {
    pub fn count(x: Vec<String>) -> i32 {
        let borrowed: Vec<&str> = x.iter().map(|w| w.as_str()).collect();
        let fixed = [7_i32; 65];
        let slice = &x[..];
        return x.len() as i32;
    }
}`,
			testCase: JSON.stringify(words),
			breakpoints: [6],
		});
		const collections = await client.recvWithTimeout(120000, "borrowed strings");
		assert.equal(collections.event, "stopped", collections.error);
		assert.deepEqual(validateLocals(collections.locals), []);
		for (const name of ["x", "borrowed", "slice", "fixed"]) {
			const value = collections.locals[name];
			const expected = name === "fixed" ? words.map(() => "7") : words;
			assert.equal(value.len, words.length);
			assert.deepEqual(value.items.map(item => item.v), expected.slice(0, 32));
			assert.ok(value.ref > 0);
			await client.send({ cmd: "expand", ref: value.ref, start: 64, count: 32, reqId: 12 });
			const page = await client.recvWithTimeout(30000, name + " last page");
			assert.equal(page.event, "expandResult");
			assert.deepEqual(page.value.items.map(item => item.v), expected.slice(64));
		}
		await client.send({ cmd: "continue" });
		assert.equal((await client.recv()).returnValue, words.length);

		// ---------------------------------------------------------------
		// Test 2: invertTree — TreeNode locals as UI JSON + eval + exit
		// ---------------------------------------------------------------
		console.log("\n=== Test 2: invertTree (TreeNode locals) ===");
		const t2 = performance.now();
		await client.send({
			cmd: "start",
			metaData: INVERT_TREE_META,
			code: INVERT_TREE_CODE,
			testCase: "[4,2,7,1,3,6,9]",
			breakpoints: [7],
		});

		const invStop1 = await client.recvWithTimeout(600000, "invertTree first stop");
		console.log(`  stop1 (warm compile+reload+run: ${(performance.now() - t2).toFixed(0)} ms):`, JSON.stringify(invStop1).slice(0, 300));
		assert.equal(invStop1.event, "stopped");
		// Line tables differ between host rustc and the image's 1.83: the
		// BP may resolve a line or two into the match arm.  Any stop inside
		// the user function counts; the root shape below is the real check.
		assert.ok(invStop1.line >= 4 && invStop1.line <= 9, `stop line ${invStop1.line}`);
		assert.equal(invStop1.function, "invert_tree");
		assert.deepEqual(validateLocals(invStop1.locals), []);
		assert.equal(invStop1.locals.root.k, "tree");
		assert.equal(invStop1.locals.root.val.v, "4");
		assert.deepEqual(invStop1.locals.root.nodes.map((x) => x?.v), ["4", "2", "7", "1", "3", "6", "9"]);

		await client.send({ cmd: "eval", expr: "rc" });
		const invEval = await client.recv();
		console.log("  eval 'rc':", JSON.stringify(invEval).slice(0, 200));
		assert.equal(invEval.event, "evalResult");
		assert.deepEqual(validateDVal(invEval.result), []);
		assert.equal(invEval.result?.k, "tree");
		assert.equal(invEval.result.val.v, "4");

		// Continue through the recursion to the exit.
		let invExit;
		for (let guard = 0; guard < 40; guard++) {
			await client.send({ cmd: "continue" });
			const ev = await client.recvWithTimeout(300000, `invertTree continue #${guard}`);
			if (ev.event === "exited") {
				invExit = ev;
				break;
			}
			assert.equal(ev.event, "stopped", JSON.stringify(ev).slice(0, 200));
		}
		console.log("  exited:", JSON.stringify(invExit).slice(0, 200));
		assert.ok(invExit, "invertTree did not exit");
		assert.deepEqual(invExit.returnValue, [4, 7, 2, 9, 6, 3, 1]);
		assert.equal(invExit.error, null);

		// ---------------------------------------------------------------
		// Test 3: reverseList (ListNode locals)
		// ---------------------------------------------------------------
		console.log("\n=== Test 3: reverseList (ListNode locals) ===");
		await client.send({
			cmd: "start",
			metaData: REVERSE_LIST_META,
			code: REVERSE_LIST_CODE,
			testCase: "[1,2,3,4,5]",
			breakpoints: [5],
		});
		const revStop = await client.recvWithTimeout(600000, "reverseList first stop");
		console.log("  stop1:", JSON.stringify(revStop).slice(0, 260));
		assert.equal(revStop.event, "stopped");
		assert.ok(revStop.line >= 3 && revStop.line <= 7, `stop line ${revStop.line}`);
		assert.equal(revStop.function, "reverse_list");
		assert.deepEqual(validateLocals(revStop.locals), []);
		assert.equal(revStop.locals.head.k, "list");
		assert.equal(revStop.locals.head.val.v, "1");
		assert.deepEqual(revStop.locals.head.nodes.map((x) => x.v), ["1", "2", "3", "4", "5"]);
		let revExit;
		for (let guard = 0; guard < 40; guard++) {
			await client.send({ cmd: "continue" });
			const ev = await client.recvWithTimeout(300000, `reverseList continue #${guard}`);
			if (ev.event === "exited") {
				revExit = ev;
				break;
			}
			assert.equal(ev.event, "stopped");
		}
		console.log("  exited:", JSON.stringify(revExit).slice(0, 200));
		assert.deepEqual(revExit.returnValue, [5, 4, 3, 2, 1]);
		assert.equal(revExit.error, null);

		// ---------------------------------------------------------------
		// Test 4: compile error reported with USER-relative line
		// ---------------------------------------------------------------
		console.log("\n=== Test 4: compile error line remapping ===");
		await client.send({
			cmd: "start",
			metaData: BROKEN_META,
			code: BROKEN_CODE,
			testCase: "[1,2]\n3",
			breakpoints: [],
		});
		const badEv = await client.recvWithTimeout(600000, "compile error");
		console.log("  compile error:", JSON.stringify(badEv).slice(0, 500));
		assert.equal(badEv.event, "exited");
		assert.ok(badEv.error && badEv.error.startsWith("CompileError"), badEv.error);
		assert.equal(badEv.line, 3, `expected user line 3, got ${badEv.line}`);
		assert.ok(!/sol_\w+\.rs/.test(badEv.error), `internal file name leaked: ${badEv.error}`);
		assert.ok(!/-->\s*sol\.rs:\d\d/.test(badEv.error), "harness-absolute line leaked");

		// ---------------------------------------------------------------
		// Test 5: borrow-checker error is a compile error with user line
		// ---------------------------------------------------------------
		console.log("\n=== Test 5: borrow-checker error ===");
		await client.send({
			cmd: "start",
			metaData: BORROW_META,
			code: BORROW_CODE,
			testCase: "",
			breakpoints: [],
		});
		const borrowEv = await client.recvWithTimeout(600000, "borrow error");
		console.log("  borrow error:", JSON.stringify(borrowEv).slice(0, 500));
		assert.equal(borrowEv.event, "exited");
		assert.ok(borrowEv.error && borrowEv.error.startsWith("CompileError"), borrowEv.error);
		assert.ok(/E0502/.test(borrowEv.error), `expected E0502 in: ${borrowEv.error}`);
		assert.equal(borrowEv.line, 5, `expected user line 5, got ${borrowEv.line}`);

		// ---------------------------------------------------------------
		// Test 6: panic reports the user line
		// ---------------------------------------------------------------
		console.log("\n=== Test 6: panic (index out of bounds) ===");
		await client.send({
			cmd: "start",
			metaData: PANIC_META,
			code: PANIC_CODE,
			testCase: "[1,2,3]",
			breakpoints: [],
		});
		const panicEv = await client.recvWithTimeout(600000, "panic exit");
		console.log("  panic:", JSON.stringify(panicEv).slice(0, 400));
		assert.equal(panicEv.event, "exited");
		assert.ok(/panicked/.test(panicEv.error || ""), `expected panic message: ${panicEv.error}`);
		assert.ok(/index out of bounds/.test(panicEv.error || ""), panicEv.error);
		assert.equal(panicEv.line, 3, `expected user line 3, got ${panicEv.line}`);

		// ---------------------------------------------------------------
		// Test 7: start while an infinite loop is running interrupts it
		// ---------------------------------------------------------------
		console.log("\n=== Test 7: start-while-running interrupts and restarts ===");
		await client.send({
			cmd: "start",
			metaData: LOOP_META,
			code: LOOP_CODE,
			testCase: "",
			breakpoints: [],
		});
		await new Promise((r) => setTimeout(r, 3000)); // let it spin
		await client.send({
			cmd: "start",
			metaData: TWO_SUM_META,
			code: TWO_SUM_CODE,
			testCase: "[2,7,11,15]\n9",
			breakpoints: [],
		});
		const restartEv = await client.recvWithTimeout(600000, "restart exit");
		console.log("  restart:", JSON.stringify(restartEv).slice(0, 260));
		assert.equal(restartEv.event, "exited", `expected exited, got ${JSON.stringify(restartEv).slice(0, 300)}`);
		assert.deepEqual(restartEv.returnValue, [0, 1]);
		assert.equal(restartEv.error, null);

		// ---------------------------------------------------------------
		// Test 8: quit while an infinite loop runs ends the daemon cleanly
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
		await new Promise((r) => setTimeout(r, 3000)); // let it spin
		await client.send({ cmd: "quit" });
		await client.close();
		const exitStatus = await proc.ended;
		const stderr = await stderrP;
		if (stderr.trim()) console.log("[daemon stderr]:", stderr.trim().slice(0, 1000));
		console.log(`  daemon ended after quit-during-run (${(performance.now() - t8).toFixed(0)} ms):`, JSON.stringify(exitStatus));
		assert.equal(exitStatus.type, "exit", `unexpected daemon end: ${JSON.stringify(exitStatus)}`);
		assert.equal(exitStatus.code, 0, `gdb_daemon exited with ${exitStatus.code}`);

		console.log(`\nALL UNIFIED RUST PROTOCOL CHECKS PASSED! (total ${(performance.now() - t0).toFixed(0)} ms)`);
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
